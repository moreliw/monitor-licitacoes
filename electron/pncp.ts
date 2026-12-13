import type {
  AwardConnector, AwardResult, ListPage, ListQuery, NormalizedDocument, NormalizedItem, NormalizedProcurement, ProcessEvent, ProcurementRef, RegisterMinutes, SourceConnector,
} from './connector.ts';
import { HttpClient, HttpError, NotFoundError, SchemaError } from './http.ts';
import { parseInstant } from './time.ts';

export const PNCP_HOST = 'https://pncp.gov.br';
export const CONSULTA = `${PNCP_HOST}/api/consulta/v1`;
export const PNCP_API = `${PNCP_HOST}/api/pncp/v1`;

export const MODALIDADES_PADRAO: Record<number, string> = {
  4: 'Concorrência - Eletrônica', 5: 'Concorrência - Presencial', 6: 'Pregão - Eletrônico',
  7: 'Pregão - Presencial', 8: 'Dispensa', 9: 'Inexigibilidade',
};

/** Remove apenas separadores de apresentação; mantém letras e zeros à esquerda. */
export function normalizeCnpj(v: unknown): string | null {
  if (typeof v !== 'string' && typeof v !== 'number') return null;
  const s = String(v).toUpperCase().replace(/[.\/\-\s]/g, '');
  return /^[0-9A-Z]{12}[0-9]{2}$/.test(s) ? s : null;
}

export function toCents(v: unknown): number | null {
  if (v === null || v === undefined || v === '') return null;
  const n = typeof v === 'number' ? v : Number(String(v).replace(',', '.'));
  return Number.isFinite(n) ? Math.round(n * 100) : null;
}

export function safeHttpsUrl(v: unknown): string | null {
  if (typeof v !== 'string' || !v.trim()) return null;
  try {
    const u = new URL(v.trim());
    if (u.protocol !== 'https:' || u.username || u.password) return null;
    return u.toString();
  } catch { return null; }
}

export function pncpEditalUrl(ref: ProcurementRef): string {
  return `${PNCP_HOST}/app/editais/${ref.cnpj}/${ref.ano}/${ref.sequencial}`;
}

export function buildControlId(ref: ProcurementRef): string {
  return `${ref.cnpj}-1-${String(ref.sequencial).padStart(6, '0')}/${ref.ano}`;
}

const str = (v: unknown): string | null => (v === null || v === undefined || v === '' ? null : String(v));
const num = (v: unknown): number | null => (v === null || v === undefined || v === '' || Number.isNaN(Number(v)) ? null : Number(v));

function dateOnly(v: unknown): string | null {
  const date = typeof v === 'string' ? v.slice(0, 10) : '';
  return parseInstant(`${date}T12:00:00`) ? date : null;
}

function sequence(v: unknown, route: string): number {
  const value = Number(v);
  if (!Number.isSafeInteger(value) || value < 1) throw new SchemaError('Sequencial ausente ou inválido', route);
  return value;
}

function publicList(body: any, route: string): any[] {
  if (body === null) return [];
  if (Array.isArray(body)) return body;
  if (Array.isArray(body?.data)) return body.data;
  throw new SchemaError('Resposta esperada em formato de lista', route);
}

function normalizeAward(r: any, item: number): AwardResult {
  const status = num(r?.situacaoCompraItemResultadoId);
  const reserve = num(r?.reservaRemanescente?.codigo ?? r?.reservaRemanescenteId);
  const order = num(r?.ordemClassificacaoSrp);
  const outcome = status === 2 || r?.dataCancelamento ? 'cancelado'
    : status !== 1 ? 'outro'
    : reserve === 2 ? 'remanescente' : reserve === 3 || (order ?? 0) > 1 ? 'reserva' : 'homologado';
  return {
    item, sequence: sequence(r?.sequencialResultado, 'resultados'), outcome,
    supplier: str(r?.nomeRazaoSocialFornecedor),
    companyId: r?.tipoPessoa === 'PJ' ? normalizeCnpj(r.niFornecedor) : null,
    supplierSize: str(r?.porteFornecedorNome), status: str(r?.situacaoCompraItemResultadoNome),
    date: dateOnly(r?.dataResultado), cancellation: str(r?.motivoCancelamento), quantity: str(r?.quantidadeHomologada),
    unitValue: num(r?.valorUnitarioHomologado), totalCents: toCents(r?.valorTotalHomologado), discount: num(r?.percentualDesconto),
  };
}

function sigiloso(r: any): boolean | null {
  const code = num(r.orcamentoSigilosoCodigo);
  const desc = String(r.orcamentoSigilosoDescricao ?? '').toLowerCase();
  if (code === 2 || (desc.includes('sigilo') && !desc.includes('sem sigilo'))) return true;
  if (code === 1 || desc.includes('sem sigilo')) return false;
  return null;
}

/** Normaliza um registro de contratação. Lança SchemaError se faltarem campos de identidade. */
export function normalizeProcurement(r: any, route: string): NormalizedProcurement {
  if (!r || typeof r !== 'object') throw new SchemaError('Registro não é objeto', route);
  const cnpj = normalizeCnpj(r.orgaoEntidade?.cnpj);
  const ano = num(r.anoCompra);
  const sequencial = num(r.sequencialCompra);
  if (!cnpj) throw new SchemaError(`orgaoEntidade.cnpj ausente ou inválido (${JSON.stringify(r.orgaoEntidade?.cnpj)})`, route);
  if (ano === null || sequencial === null) throw new SchemaError('anoCompra/sequencialCompra ausentes', route);
  const ref = { cnpj, ano, sequencial };
  const controlId = str(r.numeroControlePNCP) ?? buildControlId(ref);
  const ab = parseInstant(r.dataAberturaProposta);
  const enc = parseInstant(r.dataEncerramentoProposta);
  const upd = parseInstant(r.dataAtualizacaoGlobal ?? r.dataAtualizacao);
  const u = r.unidadeOrgao ?? {};
  return {
    ...ref,
    controlId,
    source: 'pncp',
    numeroCompra: str(r.numeroCompra),
    processo: str(r.processo),
    orgaoNome: str(r.orgaoEntidade?.razaoSocial),
    poder: str(r.orgaoEntidade?.poderId),
    esfera: str(r.orgaoEntidade?.esferaId),
    unidadeNome: str(u.nomeUnidade),
    codigoUnidade: str(u.codigoUnidade),
    uf: str(u.ufSigla),
    municipio: str(u.municipioNome),
    codigoIbge: str(u.codigoIbge),
    orgaoSubrogado: r.orgaoSubRogado ? JSON.stringify(r.orgaoSubRogado) : null,
    unidadeSubrogada: r.unidadeSubRogada ? JSON.stringify(r.unidadeSubRogada) : null,
    modalidadeId: num(r.modalidadeId),
    modalidadeNome: str(r.modalidadeNome),
    objeto: str(r.objetoCompra),
    infoComplementar: str(r.informacaoComplementar),
    situacaoId: num(r.situacaoCompraId),
    situacaoNome: str(r.situacaoCompraNome),
    valorEstimadoCents: sigiloso(r) ? null : toCents(r.valorTotalEstimado),
    valorHomologadoCents: toCents(r.valorTotalHomologado),
    orcamentoSigiloso: sigiloso(r),
    dataPublicacao: parseInstant(r.dataPublicacaoPncp)?.utc ?? null,
    aberturaRaw: ab?.raw ?? null,
    aberturaUtc: ab?.utc ?? null,
    encerramentoRaw: enc?.raw ?? null,
    encerramentoUtc: enc?.utc ?? null,
    prazoOrigem: enc?.origin ?? ab?.origin ?? null,
    linkPncp: pncpEditalUrl(ref),
    linkOrigem: safeHttpsUrl(r.linkSistemaOrigem),
    linkProcesso: safeHttpsUrl(r.linkProcessoEletronico),
    sourceUpdatedUtc: upd?.utc ?? null,
    raw: r,
  };
}

export function normalizeItem(r: any): NormalizedItem {
  const n = num(r?.numeroItem);
  if (n === null) throw new SchemaError('numeroItem ausente', 'itens');
  const sig = r.orcamentoSiloso ?? r.orcamentoSigiloso;
  return {
    numeroItem: n,
    descricao: str(r.descricao),
    materialOuServico: str(r.materialOuServicoNome ?? r.materialOuServico),
    quantidade: r.quantidade === null || r.quantidade === undefined ? null : String(r.quantidade),
    unidadeMedida: str(r.unidadeMedida),
    valorUnitario: r.valorUnitarioEstimado === null || r.valorUnitarioEstimado === undefined ? null : String(r.valorUnitarioEstimado),
    valorTotalCents: sig === true ? null : toCents(r.valorTotal),
    sigiloso: typeof sig === 'boolean' ? sig : null,
    situacao: str(r.situacaoCompraItemNome),
    categoria: str(r.itemCategoriaNome),
    criterioJulgamento: str(r.criterioJulgamentoNome),
    infoComplementar: str(r.informacaoComplementar),
  };
}

export function normalizeDocument(r: any): NormalizedDocument {
  const seq = num(r?.sequencialDocumento);
  if (seq === null) throw new SchemaError('sequencialDocumento ausente', 'arquivos');
  return {
    sequencial: seq,
    titulo: str(r.titulo),
    tipoId: num(r.tipoDocumentoId),
    tipoNome: str(r.tipoDocumentoNome),
    url: safeHttpsUrl(r.url ?? r.uri),
    dataPublicacao: parseInstant(r.dataPublicacaoPncp)?.utc ?? null,
    ativo: r.statusAtivo !== false,
  };
}

const ALLOWED_DOC_HOSTS = (h: string) => h === 'pncp.gov.br' || h.endsWith('.pncp.gov.br');

export function safeFileName(name: string | null | undefined, fallback: string): string {
  const base = (name ?? '').replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_').replace(/^\.+/, '').slice(0, 120).trim();
  return base || fallback;
}

export class PncpConnector implements SourceConnector, AwardConnector {
  readonly id = 'pncp';
  readonly label = 'PNCP — Portal Nacional de Contratações Públicas';
  constructor(private http: HttpClient) {}

  coverage(modalidades: number[], ufs: string[]): string {
    const mods = modalidades.map((m) => `${m} ${MODALIDADES_PADRAO[m] ?? ''}`.trim()).join(', ');
    return `${ufs.length ? 'UFs: ' + ufs.join(', ') : 'Nacional (todas as UFs)'} · modalidades: ${mods}`;
  }

  async listWindow(q: ListQuery, signal?: AbortSignal): Promise<ListPage> {
    const p = new URLSearchParams();
    if (q.route !== 'proposta') p.set('dataInicial', q.dataInicial ?? q.dataFinal);
    p.set('dataFinal', q.dataFinal);
    if (q.modalidade !== undefined) p.set('codigoModalidadeContratacao', String(q.modalidade));
    if (q.uf) p.set('uf', q.uf);
    p.set('pagina', String(q.pagina));
    p.set('tamanhoPagina', String(Math.min(50, Math.max(10, q.tamanhoPagina))));
    const route = `/contratacoes/${q.route}`;
    const res = await this.http.getJson<any>(`${CONSULTA}${route}?${p}`, signal);
    if (res.status === 204 || res.body === null) {
      return { records: [], rejected: [], totalRegistros: 0, totalPaginas: 0, numeroPagina: q.pagina, empty: true };
    }
    const b = res.body;
    if (typeof b !== 'object' || !Array.isArray(b.data)) {
      throw new SchemaError(`Envelope inesperado em ${route}: faltam "data" (array). Chaves: ${Object.keys(b ?? {}).join(',')}`, route);
    }
    const records: NormalizedProcurement[] = [];
    const rejected: { index: number; reason: string }[] = [];
    b.data.forEach((r: unknown, i: number) => {
      try { records.push(normalizeProcurement(r, route)); }
      catch (e) { rejected.push({ index: i, reason: e instanceof Error ? e.message : String(e) }); }
    });
    if (b.data.length > 0 && records.length === 0) {
      throw new SchemaError(`Nenhum registro válido em ${route}: ${rejected[0]?.reason}`, route);
    }
    return {
      records, rejected,
      totalRegistros: num(b.totalRegistros) ?? b.data.length,
      totalPaginas: num(b.totalPaginas) ?? 1,
      numeroPagina: num(b.numeroPagina) ?? q.pagina,
      empty: Boolean(b.empty) || b.data.length === 0,
    };
  }

  async fetchDetail(ref: ProcurementRef, signal?: AbortSignal): Promise<NormalizedProcurement> {
    const url = `${CONSULTA}/orgaos/${ref.cnpj}/compras/${ref.ano}/${ref.sequencial}`;
    const res = await this.http.getJson<any>(url, signal);
    if (!res.body) throw new SchemaError('Detalhe vazio', url);
    return normalizeProcurement(res.body, `detalhe`);
  }

  async fetchItems(ref: ProcurementRef, signal?: AbortSignal): Promise<NormalizedItem[]> {
    const size = 50;
    const out: NormalizedItem[] = [];
    for (let page = 1; page <= 40; page++) {
      const url = `${PNCP_API}/orgaos/${ref.cnpj}/compras/${ref.ano}/${ref.sequencial}/itens?pagina=${page}&tamanhoPagina=${size}`;
      const res = await this.http.getJson<any>(url, signal);
      const arr = res.body === null ? [] : Array.isArray(res.body) ? res.body : Array.isArray(res.body?.data) ? res.body.data : null;
      if (arr === null) throw new SchemaError('Resposta de itens não é lista', url);
      for (const r of arr) out.push(normalizeItem(r));
      if (arr.length < size) break;
    }
    return out;
  }

  async fetchDocuments(ref: ProcurementRef, signal?: AbortSignal, opts?: { interactive?: boolean }): Promise<NormalizedDocument[]> {
    const url = `${PNCP_API}/orgaos/${ref.cnpj}/compras/${ref.ano}/${ref.sequencial}/arquivos`;
    const res = await this.http.getJson<any>(url, signal, opts);
    const arr = res.body === null ? [] : Array.isArray(res.body) ? res.body : Array.isArray(res.body?.data) ? res.body.data : null;
    if (arr === null) throw new SchemaError('Resposta de arquivos não é lista', url);
    return arr.map(normalizeDocument);
  }

  async searchClosed(term: string, page: number, signal?: AbortSignal) {
    const size = 50;
    const params = new URLSearchParams({ q: term, tipos_documento: 'edital', ordenacao: '-data', pagina: String(page), tam_pagina: String(size), status: 'encerradas' });
    const route = '/api/search/';
    const { body } = await this.http.getJson<any>(`${PNCP_HOST}${route}?${params}`, signal);
    if (!Array.isArray(body?.items) || !Number.isSafeInteger(body.total)) throw new SchemaError('Busca do PNCP sem lista ou total', route);
    const records: NormalizedProcurement[] = [];
    for (const row of body.items) {
      if (!normalizeCnpj(row?.orgao_cnpj) || !(Number(row?.ano) > 0) || !(Number(row?.numero_sequencial) > 0)) continue;
      records.push(normalizeProcurement({
      anoCompra: row.ano, sequencialCompra: row.numero_sequencial, numeroControlePNCP: row.numero_controle_pncp,
      numeroCompra: row.numero, processo: row.processo, objetoCompra: row.description, informacaoComplementar: row.informacao_complementar,
      modalidadeId: row.modalidade_licitacao_id, modalidadeNome: row.modalidade_licitacao_nome,
      modoDisputaNome: row.modo_disputa_nome, tipoInstrumentoConvocatorioNome: row.tipo_nome, srp: row.srp, usuarioNome: row.usuario_nome,
      amparoLegal: { nome: Array.isArray(row.amparo_legal_nome) ? row.amparo_legal_nome.join(' · ') : row.amparo_legal_nome },
      situacaoCompraId: row.situacao_id, situacaoCompraNome: row.situacao_nome,
      valorTotalEstimado: row.valor_total_estimado, valorTotalHomologado: row.valor_total_homologado,
      orcamentoSigilosoCodigo: row.indicador_orcamento_sigiloso === true ? 2 : row.indicador_orcamento_sigiloso === false ? 1 : null,
      dataPublicacaoPncp: row.data_publicacao_pncp, dataAtualizacaoGlobal: row.data_atualizacao_pncp,
      dataAberturaProposta: row.data_inicio_recebimento_propostas || row.data_inicio_vigencia,
      dataEncerramentoProposta: row.data_fim_recebimento_propostas || row.data_fim_vigencia,
      linkSistemaOrigem: row.link_sistema_origem, linkProcessoEletronico: row.link_processo_eletronico,
      orgaoEntidade: { cnpj: row.orgao_cnpj, razaoSocial: row.orgao_nome, esferaId: row.esfera_id, poderId: row.poder_id },
      unidadeOrgao: { nomeUnidade: row.unidade_nome, codigoUnidade: row.unidade_codigo, ufSigla: row.uf, municipioNome: row.municipio_nome, codigoIbge: row.codigo_ibge },
      }, route));
    }
    if (body.items.length && !records.length) throw new SchemaError('Busca do PNCP sem contratações identificáveis', route);
    if (page * size >= 10_000 && page * size < body.total) throw new SchemaError('Busca atingiu o limite de resultados do PNCP', route);
    return { records, hasMore: records.length > 0 && page * size < body.total };
  }

  async fetchResults(ref: ProcurementRef, item: number, signal?: AbortSignal): Promise<AwardResult[]> {
    const url = `${PNCP_API}/orgaos/${ref.cnpj}/compras/${ref.ano}/${ref.sequencial}/itens/${item}/resultados`;
    try {
      const { body } = await this.http.getJson<any>(url, signal);
      return publicList(body?.listaResultados ?? body, url).map((r) => normalizeAward(r, item));
    } catch (error) {
      if (error instanceof NotFoundError) return [];
      throw error;
    }
  }

  async fetchRegisterMinutes(ref: ProcurementRef, signal?: AbortSignal): Promise<RegisterMinutes[]> {
    const base = `${PNCP_API}/orgaos/${ref.cnpj}/compras/${ref.ano}/${ref.sequencial}/atas`;
    const minutes: RegisterMinutes[] = [];
    for (let page = 1; ; page++) {
      const { body } = await this.http.getJson<any>(`${base}?pagina=${page}&tamanhoPagina=50`, signal);
      for (const row of publicList(body, base)) {
        const seq = sequence(row.sequencialAta, base);
        const url = `${base}/${seq}/arquivos`;
        const files = await this.http.getJson<any>(url, signal);
        minutes.push({
          sequence: seq, number: str(row.numeroAtaRegistroPreco), controlId: str(row.numeroControlePNCP),
          signed: dateOnly(row.dataAssinatura), published: dateOnly(row.dataPublicacaoPncp),
          validFrom: dateOnly(row.dataVigenciaInicio), validUntil: dateOnly(row.dataVigenciaFim), cancelled: row.cancelado === true,
          files: publicList(files.body, url).map((file) => {
            const doc = normalizeDocument(file);
            return { ...doc, url: `${url}/${doc.sequencial}` };
          }),
        });
      }
      if (page >= Number(body?.totalPaginas ?? 1)) return minutes;
    }
  }

  async fetchProcessHistory(ref: ProcurementRef, signal?: AbortSignal): Promise<ProcessEvent[]> {
    const base = `${PNCP_API}/orgaos/${ref.cnpj}/compras/${ref.ano}/${ref.sequencial}/historico`;
    const size = 100;
    const events: ProcessEvent[] = [];
    let previous = '';
    for (let page = 1; ; page++) {
      const { body } = await this.http.getJson<any>(`${base}?pagina=${page}&tamanhoPagina=${size}`, signal);
      const records = publicList(body, base);
      if (records.length === 0) return events;
      const key = JSON.stringify(records);
      if (key === previous) throw new SchemaError('A paginação do histórico repetiu a página anterior', base);
      previous = key;
      for (const r of records) {
        events.push({ date: parseInstant(r.logManutencaoDataInclusao)?.utc ?? null,
          action: str(r.tipoLogManutencaoNome), category: str(r.categoriaLogManutencaoNome),
          reason: str(r.justificativa), publisher: str(r.usuarioNome), item: num(r.itemNumero),
          result: num(r.itemResultadoSequencial ?? r.itemResultadoNumero), document: num(r.documentoSequencial),
          documentTitle: str(r.documentoTitulo),
        });
      }
      if (Array.isArray(body) ? records.length < size : page >= Number(body?.totalPaginas ?? page)) return events;
    }
  }

  async fetchModalidades(signal?: AbortSignal) {
    const res = await this.http.getJson<any[]>(`${PNCP_API}/modalidades`, signal);
    if (!Array.isArray(res.body)) throw new SchemaError('Catálogo de modalidades inválido', 'modalidades');
    return res.body.map((m) => ({ id: Number(m.id), nome: String(m.nome), ativo: m.statusAtivo !== false }));
  }

  async downloadDocument(ref: ProcurementRef, doc: NormalizedDocument, opts: { maxBytes: number; timeoutMs: number; signal?: AbortSignal; interactive?: boolean }) {
    let url: string = `${PNCP_API}/orgaos/${ref.cnpj}/compras/${ref.ano}/${ref.sequencial}/arquivos/${doc.sequencial}`;
    const ctl = new AbortController();
    const onAbort = () => ctl.abort();
    opts.signal?.addEventListener('abort', onAbort, { once: true });
    const timer = setTimeout(() => ctl.abort(), opts.timeoutMs);
    try {
      for (let hop = 0; hop < 4; hop++) {
        const u = new URL(url);
        if (u.protocol !== 'https:' || !ALLOWED_DOC_HOSTS(u.hostname)) throw new HttpError(`Origem de anexo não permitida: ${u.host}`, 0, url, true);
        const res = await this.http.getRaw(url, ctl.signal, { interactive: opts.interactive });
        if (res.status >= 300 && res.status < 400) {
          const loc = res.headers.get('location');
          if (!loc) throw new HttpError('Redirecionamento sem destino', res.status, url, true);
          url = new URL(loc, url).toString();
          continue;
        }
        if (res.status === 404) throw new HttpError('Anexo não encontrado', 404, url, true);
        if (!res.ok) throw new HttpError(`HTTP ${res.status} ao baixar anexo`, res.status, url, res.status < 500 && res.status !== 429);
        const declared = Number(res.headers.get('content-length') ?? '0');
        if (declared > opts.maxBytes) throw new HttpError(`Anexo excede o limite (${declared} bytes)`, 0, url, true);
        const chunks: Uint8Array[] = [];
        let total = 0;
        const reader = res.body!.getReader();
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          total += value.byteLength;
          if (total > opts.maxBytes) { await reader.cancel(); throw new HttpError('Anexo excede o limite de bytes', 0, url, true); }
          chunks.push(value);
        }
        const bytes = new Uint8Array(total);
        let off = 0;
        for (const c of chunks) { bytes.set(c, off); off += c.byteLength; }
        const contentType = (res.headers.get('content-type') ?? 'application/octet-stream').split(';')[0].trim().toLowerCase();
        return { bytes, contentType, fileName: safeFileName(doc.titulo, `anexo-${doc.sequencial}`) };
      }
      throw new HttpError('Redirecionamentos demais', 0, url, true);
    } finally {
      clearTimeout(timer);
      opts.signal?.removeEventListener('abort', onAbort);
    }
  }
}

/** Tipo de arquivo pela assinatura (não confia apenas em extensão/cabeçalho). */
export function sniffFileType(b: Uint8Array): 'pdf' | 'zip' | 'html' | 'outro' {
  const head = Buffer.from(b.subarray(0, 8)).toString('latin1');
  if (head.startsWith('%PDF')) return 'pdf';
  if (head.startsWith('PK')) return 'zip';
  const t = Buffer.from(b.subarray(0, 64)).toString('latin1').trimStart().toLowerCase();
  if (t.startsWith('<!doctype html') || t.startsWith('<html')) return 'html';
  return 'outro';
}
