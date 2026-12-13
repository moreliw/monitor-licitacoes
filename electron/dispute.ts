import { normalizeText } from './classify.ts';
import { normalizeCnpj } from './pncp.ts';

export function readableTitle(title: string): string {
  try { return decodeURIComponent(title).replace(/\+/g, ' '); } catch { return title; }
}

export function procurementDocumentStage(title: string): string {
  const text = normalizeText(readableTitle(title));
  if (/\batatotal(?=\d|\b)|\b(?:ata total|ata final|ata (?:da |de )?(?:sessao|abertura|realizacao|disputa|julgamento|pregao)|ata\b.{0,35}\b(?:sessao|julgamento)|(?:log|mapa|relatorio|historico) (?:de |da |do )?(?:lances|disputa|julgamento|sessao)|termo de julgamento|propostas e lances)\b/.test(text)) return 'Sessão e disputa';
  if (/\b(?:habilitac|diligencia|prova de conceito|parecer|recurso|contrarrazo)/.test(text)) return 'Habilitação, recursos e diligências';
  if (/\b(?:adjudic|homolog|resultado do certame)/.test(text)) return 'Adjudicação e homologação';
  if (/\b(?:ata de registro|contrato|empenho|aditivo)\b/.test(text)) return 'Atas de registro e contratos';
  if (/\b(?:edital|aviso|termo de refer|projeto basico|estudo tecnico|etp|impugnac|retificac|esclarecimento)/.test(text)) return 'Edital e preparação';
  return 'Outros documentos';
}

type Page = { page: number; text: string };
export interface SessionBid {
  item: number | null;
  itemLabel: string | null;
  kind: 'proposta' | 'lance' | 'negociacao';
  amount: string;
  unit: 'BRL' | '%';
  supplier: string | null;
  companyId: string | null;
  status: string | null;
  occurredAt: string;
  page: number;
}

export interface SessionMessage { occurredAt: string; author: string | null; text: string; page: number }

const date = '(\\d{2})/(\\d{2})/(\\d{4})';
const time = '(\\d{2}:\\d{2}:\\d{2})(?::(\\d{1,3}))?';
const timestamp = `${date}\\s*(?:[-–]|às)?\\s*${time}`;
const amount = '(\\d{1,3}(?:\\.\\d{3})+(?:,\\d{1,4})?|\\d+(?:,\\d{1,4})?)';
const identifier = '([0-9A-Z]{2}\\.[0-9A-Z]{3}\\.[0-9A-Z]{3}/[0-9A-Z]{4}-\\d{2}|\\d{3}\\.\\d{3}\\.\\d{3}-\\d{2}|[0-9A-Z]{12}\\d{2}|\\d{11}|\\*{3}\\.[0-9.]+-\\*{2}|-)';
const portalEntry = new RegExp(`^${timestamp}\\s+(?:R\\$\\s*)?${amount}\\s*(%)?\\s*(?:\\(([^)]+)\\)\\s*)?${identifier}\\s*-\\s*(.*)$`, 'i');
const govtEntry = new RegExp(`^(?:R\\$\\s*)?${amount}\\s*(%)?\\s+${identifier}\\s+${timestamp}\\s*$`, 'i');
const licitanetEntry = new RegExp(`^(.+?)\\s+${identifier}\\s+(?:R\\$\\s*)?${amount}\\s*(%)?\\s+${timestamp}(?:\\s+(.*))?$`, 'i');
const datedMessage = new RegExp(`^${timestamp}\\s+(.+)$`, 'i');
const statusMarker = /(?:^|\s)(Válido|Valido|Cancelado|Inválido|Invalido|Desclassificado|Inabilitado|Excluído|Excluido)(?=\s|$)/i;
const nextSection = /^(?:arquivos (?:enviados|anexados)|documentos (?:dos fornecedores|enviados|anexados)|classificacao(?: final)?|validade das propostas|participantes|termo de (?:adjudicacao|homologacao)|eventos do (?:item|lote)|intencoes de recurso|propostas(?: enviadas| iniciais)?|declara[cç][oõ]es obrigatorias)\b/;

const dateKey = ([day, month, year, hhmmss, milliseconds]: string[]): string => `${year}-${month}-${day}T${hhmmss}${milliseconds ? '.' + milliseconds.padEnd(3, '0') : ''}`;
const bidType = (raw: string): SessionBid['kind'] => /proposta/.test(normalizeText(raw)) ? 'proposta' : /negoci/.test(normalizeText(raw)) ? 'negociacao' : 'lance';

/** Lê tabelas identificáveis. Preserva o documento mesmo quando o texto de alguma página é ilegível. */
export function readSessionReport(pages: Page[]): { bids: SessionBid[]; messages: SessionMessage[] } {
  const bids: SessionBid[] = [];
  const messages: SessionMessage[] = [];
  let section: 'portal' | 'gov' | 'licitanet' | 'chat' | null = null;
  let item: number | null = null;
  let itemLabel: string | null = null;
  let activeBid: SessionBid | null = null;
  let activeMessage: SessionMessage | null = null;

  function finishBid() {
    if (!activeBid) return;
    const text = activeBid.supplier ?? '';
    const marker = statusMarker.exec(text);
    if (marker) {
      activeBid.supplier = text.slice(0, marker.index).trim() || null;
      activeBid.status = text.slice(marker.index).trim();
    }
    bids.push(activeBid);
    activeBid = null;
  }

  for (const { page, text } of pages) {
    for (const line of text.split(/\r?\n/).map((s) => s.trim()).filter(Boolean)) {
      const key = normalizeText(line);
      if (/^(?:a autenticidade do documento|documento gerado eletronicamente|codigo verificador|pagina \d|https?:|compras gov br o site)/.test(key)) continue;
      const itemHeading = /^(?:(?:item|lote|grupo)\s+)(\d+)\b/.exec(key);
      if (itemHeading) {
        item = Number(itemHeading[1]);
        itemLabel = line;
      }
      const portalItem = section === 'portal' ? /^0*([1-9]\d*)\s*[-–]\s+(.+)$/.exec(line) : null;
      if (portalItem) { finishBid(); item = Number(portalItem[1]); itemLabel = line; continue; }

      if (/^lances enviados\b/.test(key)) { finishBid(); section = 'portal'; item = null; itemLabel = null; continue; }
      const licitanet = /^lances do lote (\d+)\b/.exec(key);
      if (licitanet) { finishBid(); section = 'licitanet'; item = Number(licitanet[1]); itemLabel = `Lote ${item}`; continue; }
      if (/^lances do item(?: \d+)?$/.test(key)) {
        finishBid(); section = 'gov';
        const n = /\d+/.exec(key)?.[0];
        if (n) { item = Number(n); itemLabel = `Item ${item}`; }
        continue;
      }
      if (/^(?:chat|troca de mensagens|mensagens da sessao)$/.test(key)) { finishBid(); activeMessage = null; section = 'chat'; continue; }
      if (nextSection.test(key) || itemHeading) { finishBid(); activeMessage = null; section = null; continue; }
      if (/^(?:data valor cnpj|valor(?: do lance)? cnpj|data apelido frase|fornecedor cnpj valor lance|registros? de lances|relacao de lances)/.test(key)) continue;

      if (section === 'portal') {
        const m = portalEntry.exec(line);
        if (m) {
          finishBid();
          activeBid = { item, itemLabel, kind: bidType(m[8] ?? ''), amount: m[6], unit: m[7] ? '%' : 'BRL',
            supplier: m[10], companyId: normalizeCnpj(m[9]), status: null, occurredAt: dateKey(m.slice(1, 6)), page };
        } else if (activeBid) activeBid.supplier = `${activeBid.supplier} ${line}`.trim();
      } else if (section === 'gov') {
        const m = govtEntry.exec(line);
        if (m) bids.push({ item, itemLabel, kind: 'lance', amount: m[1], unit: m[2] ? '%' : 'BRL', supplier: null,
          companyId: normalizeCnpj(m[3]), status: null, occurredAt: dateKey(m.slice(4, 9)), page });
      } else if (section === 'licitanet') {
        const m = licitanetEntry.exec(line);
        if (m) bids.push({ item, itemLabel, kind: bidType(m[10] ?? ''), amount: m[3], unit: m[4] ? '%' : 'BRL', supplier: m[1],
          companyId: normalizeCnpj(m[2]), status: m[10]?.trim() || null, occurredAt: dateKey(m.slice(5, 10)), page });
      } else if (section === 'chat') {
        const m = datedMessage.exec(line);
        if (m) {
          const parts = /^(Sistema|Pregoeir[ao]|Operador(?: de Compra Direta)?|Agente de Contratação|Fornecedor(?: \d+)?)\b\s*(.*)$/i.exec(m[6]);
          activeMessage = { occurredAt: dateKey(m.slice(1, 6)), author: parts?.[1] ?? null, text: parts?.[2] ?? m[6], page };
          messages.push(activeMessage);
        } else if (activeMessage) activeMessage.text += ` ${line}`;
      }
    }
  }
  finishBid();
  return { bids, messages };
}
