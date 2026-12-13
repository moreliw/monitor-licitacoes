import { CancelledError, HttpClient, HttpError, type RequestOptions } from './http.ts';
import { procurementDocumentStage, type SessionBid, type SessionMessage } from './dispute.ts';
import { sniffFileType } from './pncp.ts';

const PCP = 'Portal de Compras Públicas';
const PCP_WEB = 'www.portaldecompraspublicas.com.br';
const PCP_FILES = 'arquivos.portaldecompraspublicas.com.br';
const LICITANET_REPORTS = 'dv7rs78smtpx8.cloudfront.net';
const HTML_LIMIT = 4 * 1024 * 1024;

export interface OriginFile { title: string; url: string }
export interface OriginSession {
  portal: string;
  url: string;
  state: 'consultado' | 'pendente' | 'sem_relatorio' | 'indisponivel';
  reportKey: string | null;
  files: OriginFile[];
  messages: SessionMessage[];
  bids: SessionBid[];
}

const pcpHost = (host: string) => host === PCP_WEB || host === 'portaldecompraspublicas.com.br';
const licitanetHost = (host: string) => host === 'licitanet.com.br' || host === 'www.licitanet.com.br' || host === 'portal.licitanet.com.br';
function https(value: unknown, base?: string): URL | null {
  if (typeof value !== 'string') return null;
  try {
    const url = new URL(value, base);
    return url.protocol === 'https:' && !url.username && !url.password && !url.port ? url : null;
  } catch { return null; }
}

function pcpFile(value: unknown): string | null {
  const url = https(value);
  return url?.hostname === PCP_FILES && /^\/v1\/download\/[a-f0-9]{64}$/i.test(url.pathname) && !url.search ? url.href : null;
}

function licitanetReport(value: unknown): string | null {
  const url = https(value);
  return url?.hostname === LICITANET_REPORTS && /^\/reports\/pregao\/\d+\/completo_relatorio_ata_final_completo_\d+\.html$/i.test(url.pathname) ? url.href : null;
}

export function originProvider(raw: string | null): string | null {
  const url = https(raw);
  if (!url) return null;
  if (pcpHost(url.hostname) && /^\/processos\//i.test(url.pathname) && /-\d+\/?$/.test(url.pathname)) return PCP;
  if (licitanetHost(url.hostname) && /^\/(?:sessao\/\d+|acesso-visitante\/[A-Za-z0-9%+=_-]+)\/?$/i.test(url.pathname)) return 'Licitanet';
  if (licitanetReport(raw)) return 'Licitanet';
  return null;
}

/** Lê o JSON já entregue pela página pública. JavaScript da fonte nunca é avaliado. */
export function readPcpPage(html: string, processId: number): { files: OriginFile[]; report: boolean; messages: SessionMessage[] } {
  const flight = [...html.matchAll(/self\.__next_f\.push\(\[1,("(?:[^"\\]|\\.)*")\]\)/g)].map((match) => JSON.parse(match[1]) as string).join('');
  const files = new Map<string, OriginFile>();
  const messages = new Map<string, SessionMessage>();
  let report = false;
  for (const line of flight.split('\n')) {
    if (!line.includes('documentosProcesso') && !line.includes('dataHoraFrase')) continue;
    const json = line.replace(/^[0-9a-f]+:/i, '');
    let payload: unknown;
    try { payload = JSON.parse(json); } catch { continue; }
    const queue: unknown[] = [payload];
    while (queue.length) {
      const value = queue.pop();
      if (!value || typeof value !== 'object') continue;
      if (Array.isArray(value)) { for (const element of value) queue.push(element); continue; }
      const node = value as Record<string, any>;
      if (Array.isArray(node.documentosProcesso)) {
        for (const doc of node.documentosProcesso) {
          if (doc?.codigoLicitacao !== processId || typeof doc.nome !== 'string') continue;
          if (procurementDocumentStage(doc.nome) !== 'Sessão e disputa') continue;
          const url = pcpFile(doc.url);
          if (url) files.set(url, { title: doc.nome.slice(0, 200), url });
          if (doc.tipoDownLoad === 2 && doc.parametros === `Total,${processId}`) report = true;
        }
      }
      if (Array.isArray(node.initialData?.mensagens) && node.codigoChatVersao != null) {
        for (const m of node.initialData.mensagens) {
          if (typeof m?.frase !== 'string' || typeof m.dataHoraFrase !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}/.test(m.dataHoraFrase)) continue;
          const item = { occurredAt: m.dataHoraFrase.slice(0, 19), author: typeof m.apelido === 'string' ? m.apelido.slice(0, 120) : null, text: m.frase.trim(), page: 0 };
          messages.set(JSON.stringify(item), item);
        }
      }
      for (const [key, value] of Object.entries(node)) if (key !== 'documentosFornecedores') queue.push(value);
    }
  }
  return { files: [...files.values()], report, messages: [...messages.values()] };
}

/** Consulta pública em GET e download da ata do PCP com o mesmo pedido que a interface usa. */
export class OriginPortal {
  constructor(private http: HttpClient, private request: typeof fetch = fetch) {}

  async collect(raw: string, reportKey: string | null, signal?: AbortSignal): Promise<OriginSession> {
    const portal = originProvider(raw);
    const url = https(raw);
    if (!portal || !url) throw new Error('Portal de origem sem integração');
    const base: OriginSession = { portal, url: url.href, state: 'sem_relatorio', reportKey: null, files: [], messages: [], bids: [] };
    if (portal !== PCP) {
      const direct = licitanetReport(url.href);
      const html = await this.read(direct ?? url.href, direct ? (h) => h === LICITANET_REPORTS : licitanetHost, HTML_LIMIT, signal);
      const link = direct ?? [...html.toString('utf8').matchAll(/https:\/\/dv7rs78smtpx8\.cloudfront\.net\/reports\/pregao\/\d+\/completo_relatorio_ata_final_completo_\d+\.html/g)]
        .map((m) => licitanetReport(m[0])).find(Boolean);
      if (!link) return base;
      const report = direct ? html : await this.read(link, (h) => h === LICITANET_REPORTS, HTML_LIMIT, signal);
      return { ...base, ...readLicitanetReport(report.toString('utf8')), url: link, state: 'consultado' };
    }
    const id = Number(/-(\d+)\/?$/.exec(url.pathname)![1]);
    if (!Number.isSafeInteger(id) || id < 1) throw new Error('Identificador público do processo inválido');
    const html = await this.read(`https://${PCP_WEB}${url.pathname}`, pcpHost, HTML_LIMIT, signal);
    const page = readPcpPage(html.toString('utf8'), id);
    base.files = page.files;
    base.messages = page.messages;
    if (page.report) {
      const generator = /^\d+$/.test(reportKey ?? '') ? Number(reportKey) : 0;
      const result = await this.request(`https://${PCP_WEB}/api/processos/documentos/download`, {
        method: 'POST', redirect: 'error', signal: combineSignal(signal, 15_000),
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify({ codigoGeradorArquivo: generator, codigoTipoGerador: 2, parametros: `Total,${id}`, reprocessar: false }),
      });
      if (!result.ok) throw new HttpError(`Portal de Compras Públicas respondeu HTTP ${result.status} ao consultar a ata`, result.status, url.href, false);
      const reply = JSON.parse((await limitedBody(result, 64 * 1024)).toString('utf8'));
      const file = pcpFile(reply.url);
      if (file) base.files.unshift({ title: 'Ata Final da sessão · Portal de Compras Públicas.pdf', url: file });
      else if (!reply.erro && Number.isSafeInteger(reply.codigoGeradorArquivo) && reply.codigoGeradorArquivo > 0 && [1, 2, 3].includes(reply.codigoSituacao)) {
        return { ...base, state: 'pendente', reportKey: String(reply.codigoGeradorArquivo) };
      }
    }
    if (base.files.length) base.state = 'consultado';
    return base;
  }

  async download(url: string, maxBytes: number, signal?: AbortSignal, opts?: RequestOptions): Promise<Uint8Array> {
    if (!pcpFile(url)) throw new Error('Arquivo do portal fora das origens integradas');
    const bytes = await this.read(url, (host) => host === PCP_FILES, maxBytes, signal, opts);
    if (sniffFileType(bytes) !== 'pdf') throw new Error('O portal retornou um arquivo sem assinatura PDF');
    return bytes;
  }

  private async read(raw: string, acceptsHost: (host: string) => boolean, maxBytes: number, signal?: AbortSignal, opts?: RequestOptions): Promise<Buffer> {
    let current = raw;
    const deadline = combineSignal(signal, 30_000);
    for (let hop = 0; hop < 4; hop++) {
      if (signal?.aborted) throw new CancelledError();
      const url = https(current);
      if (!url || !acceptsHost(url.hostname)) throw new HttpError('O portal redirecionou para uma origem não integrada', 0, raw, true);
      const response = await this.http.getRaw(url.href, deadline, opts);
      if (response.status >= 300 && response.status < 400) {
        const next = https(response.headers.get('location'), url.href);
        if (!next) throw new HttpError('Redirecionamento do portal sem destino válido', response.status, raw, true);
        await response.body?.cancel();
        current = next.href;
        continue;
      }
      if (!response.ok) throw new HttpError(`Portal respondeu HTTP ${response.status}`, response.status, raw, response.status < 500 && response.status !== 429);
      return limitedBody(response, maxBytes);
    }
    throw new HttpError('A fonte excedeu o limite de redirecionamentos', 0, raw, true);
  }
}

function combineSignal(signal: AbortSignal | undefined, ms: number): AbortSignal {
  const timeout = AbortSignal.timeout(ms);
  return signal ? AbortSignal.any([signal, timeout]) : timeout;
}

async function limitedBody(response: Response, limit: number): Promise<Buffer> {
  if (Number(response.headers.get('content-length')) > limit) { await response.body?.cancel(); throw new Error('Arquivo público acima do limite de tamanho'); }
  const reader = response.body?.getReader();
  if (!reader) return Buffer.alloc(0);
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { value, done } = await reader.read();
    if (done) return Buffer.concat(chunks, size);
    size += value.byteLength;
    if (size > limit) { await reader.cancel(); throw new Error('Arquivo público acima do limite de tamanho'); }
    chunks.push(value);
  }
}

function htmlText(value: string): string {
  return value.replace(/<[^>]*>/g, ' ').replace(/&nbsp;|&#160;/gi, ' ').replace(/&amp;/gi, '&').replace(/\s+/g, ' ').trim();
}

export function readLicitanetReport(html: string): { bids: SessionBid[]; messages: SessionMessage[] } {
  const bids: SessionBid[] = [];
  const messages: SessionMessage[] = [];
  let kind: 'lances' | 'propostas' | 'mensagens' | null = null;
  let item: number | null = null;
  for (const token of html.matchAll(/<tr\b[^>]*>([\s\S]*?)<\/tr>/gi)) {
    const heading = /^\s*<th[^>]*\bcolspan=["']\d+["'][^>]*>([\s\S]*?)<\/th>\s*$/i.exec(token[1]);
    if (heading) {
      const title = htmlText(heading[1]);
      const section = /^(Lances|Propostas(?: Iniciais)?|Mensagens)\s+d[oe]\s+(?:Lote|Item)\s+(\d+)/i.exec(title);
      const label = section?.[1].toLowerCase();
      kind = label === 'lances' ? 'lances' : label === 'mensagens' ? 'mensagens' : label ? 'propostas' : null;
      item = section ? Number(section[2]) : null;
      continue;
    }
    const values = [...token[1].matchAll(/<td\b[^>]*>([\s\S]*?)<\/td>/gi)].map((m) => htmlText(m[1]));
    const i = values.findIndex((v) => /^\d{2}\/\d{2}\/\d{4}\s+\d{2}:\d{2}:\d{2}$/.test(v));
    if (i < 0) continue;
    const [day, month, year, time] = values[i].split(/[\/\s]+/);
    const occurredAt = `${year}-${month}-${day}T${time}`;
    if (kind === 'mensagens' && i === 1 && values.length >= 3) messages.push({ author: values[0], occurredAt, text: values[2], page: 0 });
    if (kind !== 'lances' && kind !== 'propostas') continue;
    const company = values.findIndex((v) => /^[\d]{2}\.[\d]{3}\.[\d]{3}\/\d{4}-\d{2}$/.test(v));
    const price = values.find((v) => /^R\$\s*[\d.]+,\d{1,4}$/.test(v));
    if (!price || company < 1) continue;
    const type = values.at(-1) ?? '';
    bids.push({ item, itemLabel: item === null ? null : `Item/lote ${item}`,
      kind: kind === 'propostas' || /proposta/i.test(type) ? 'proposta' : /negocia/i.test(type) ? 'negociacao' : 'lance',
      amount: price.replace(/^R\$\s*/, ''), unit: 'BRL', supplier: values[company - 1], companyId: values[company].replace(/\D/g, ''),
      status: /cancelad|valid|válid|classificad|desclassificad/i.test(type) ? type : null, occurredAt, page: 0 });
  }
  return { bids, messages };
}
