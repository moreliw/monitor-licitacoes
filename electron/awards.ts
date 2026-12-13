import type { AwardResult, ProcessEvent, RegisterMinutes } from './connector.ts';
import type { Row } from './db.ts';
import type { Store } from './store.ts';
import { getOpportunity } from './query.ts';
import { procurementDocumentStage, readSessionReport, readableTitle, type SessionBid, type SessionMessage } from './dispute.ts';
import { originProvider } from './origin.ts';

export const HISTORY_TERMS = [
  'processo legislativo software', 'sistema processo legislativo', 'sistema gestao legislativa',
  'tramitacao legislativa', 'sapl',
];

export const ARCHIVE_SCOPE = `p.source='pncp' AND p.modalidade_id IN (4,5,6,7,8,9)
  AND (legislative_workflow(p.objeto,NULL)=1 OR EXISTS (
    SELECT 1 FROM items item WHERE item.procurement_id=p.id AND legislative_workflow(p.objeto,item.descricao)=1
  ))`;

export const ARCHIVE_CANDIDATE = `(${ARCHIVE_SCOPE}) AND (
  (p.encerramento_utc <= ? AND (p.abertura_utc IS NULL OR p.abertura_utc <= p.encerramento_utc))
  OR p.derived_state IN ('Revogada','Anulada')
  OR (p.derived_state NOT IN ('Abertura futura','Recebendo propostas') AND (p.valor_homologado_cents > 0 OR a.procurement_id IS NOT NULL))
  OR (p.encerramento_utc IS NULL AND p.modalidade_id IN (8,9))
)`;

const archiveFrom = 'FROM procurements p LEFT JOIN agil_fit f ON f.procurement_id=p.id LEFT JOIN award_history a ON a.procurement_id=p.id';
const nonAwarded = /cancelad|fracassad|desert|anulad|revogad|excluid/;
const normalized = (x: unknown) => String(x ?? '').normalize('NFD').replace(/\p{M}/gu, '').toLowerCase();

export type AwardStatus = 'homologada' | 'parcial' | 'aguardando' | 'sem_vencedor' | 'invalida';
export interface AwardFilter {
  text?: string;
  uf?: string;
  year?: number;
  modality?: number;
  status?: 'confirmadas' | 'todas' | AwardStatus;
  sort?: 'recentes' | 'maior' | 'menor';
  page?: number;
}

export function isArchivedPurchase(store: Store, id: number, now = store.now()): boolean {
  return !!store.db.get<Row>(`SELECT p.id ${archiveFrom} WHERE p.id=? AND ${ARCHIVE_CANDIDATE}`, id, now);
}

export function saveAwardResults(store: Store, id: number, fetchedAt: string, sourceUpdated: string | null, results: AwardResult[]): void {
  store.db.run(`INSERT INTO award_history (procurement_id,fetched_at,source_updated_at,results) VALUES (?,?,?,?)
    ON CONFLICT(procurement_id) DO UPDATE SET fetched_at=excluded.fetched_at, source_updated_at=excluded.source_updated_at,
    results=excluded.results`, id, fetchedAt, sourceUpdated, JSON.stringify(results));
}

function awardSummary(p: Row, results: AwardResult[], items: Row[]) {
  const invalid = ['Revogada', 'Anulada', 'Suspensa'].includes(p.derived_state);
  const failedItems = items.filter((it) => nonAwarded.test(normalized(it.situacao)));
  const failed = new Set(failedItems.map((it) => it.numero_item));
  const primary = results.filter((r) => r.outcome === 'homologado' && !failed.has(r.item));
  const occupied = new Set(primary.map((r) => r.item));
  const unresolved = items.some((it) => !occupied.has(it.numero_item) && !failed.has(it.numero_item) && !normalized(it.situacao).includes('homologad'));
  const onlyFailures = items.length > 0 && failedItems.length === items.length;
  const homologatedItems = items.some((it) => !failed.has(it.numero_item) && normalized(it.situacao).includes('homologad'));
  const cancelledResults = results.some((r) => r.outcome === 'cancelado');
  const published = p.valor_homologado_cents > 0 ? Number(p.valor_homologado_cents) : null;
  const confirmed = !invalid && !onlyFailures && (primary.length > 0 || ((published !== null || homologatedItems) && !cancelledResults));
  const status: AwardStatus = invalid ? 'invalida' : confirmed ? unresolved ? 'parcial' : 'homologada' : onlyFailures ? 'sem_vencedor' : 'aguardando';
  const identifiable = invalid ? [] : primary.filter((r) => r.supplier || r.companyId);
  const suppliers = [...new Map(identifiable.map((r) => [r.companyId ?? normalized(r.supplier), { name: r.supplier, companyId: r.companyId }])).values()];
  // O total da compra e o subtotal dos itens publicados têm bases diferentes. O subtotal só usa resultados vigentes.
  const itemsTotal = primary.length && primary.every((r) => r.totalCents !== null)
    ? primary.reduce((sum, r) => sum + (r.totalCents ?? 0), 0) : null;
  const totalCents = confirmed ? published ?? (p.valor_homologado_cents === 0 && itemsTotal === 0 && !unresolved ? 0 : null) : null;
  const date = primary.map((r) => r.date).filter((d): d is string => d !== null).sort().at(-1) ?? null;
  return {
    status, totalCents, itemsTotal, date, suppliers,
    difference: status === 'homologada' && totalCents !== null && p.orcamento_sigiloso !== 1 && p.valor_estimado_cents > 0
      ? (p.valor_estimado_cents - totalCents) * 100 / p.valor_estimado_cents : null,
  };
}

export function listAwards(store: Store, filter: AwardFilter = {}, now = new Date()) {
  const db = store.db;
  const records = db.all<Row>(`SELECT p.id, p.control_id, p.ano, p.numero_compra, p.orgao_nome, p.municipio, p.uf, p.objeto,
    p.modalidade_nome, p.modalidade_id, p.valor_estimado_cents, p.valor_homologado_cents, p.orcamento_sigiloso, p.derived_state,
    p.data_publicacao, p.encerramento_utc, f.aderencia, f.temas, a.fetched_at, a.results
    ${archiveFrom} WHERE ${ARCHIVE_CANDIDATE}`, now.toISOString());
  const itemsById = new Map<number, Row[]>();
  for (const item of db.all<Row>(`SELECT i.procurement_id,i.numero_item,i.situacao ${archiveFrom}
    JOIN items i ON i.procurement_id=p.id WHERE ${ARCHIVE_CANDIDATE}`, now.toISOString())) {
    if (!itemsById.has(item.procurement_id)) itemsById.set(item.procurement_id, []);
    itemsById.get(item.procurement_id)!.push(item);
  }
  const terms = normalized(filter.text).trim().split(/\s+/).filter(Boolean);
  const rows = records.map(({ results, temas, ...p }): Row & ReturnType<typeof awardSummary> & { themes: string[] } => {
    const summary = awardSummary(p, results ? JSON.parse(results) : [], itemsById.get(p.id) ?? []);
    return { ...p, ...summary, themes: (temas ? JSON.parse(temas) as Row[] : []).map((t) => String(t.label)) };
  }).filter((r) => r.status !== 'aguardando' || r['derived_state'] === 'Prazo encerrado');
  const date = (r: typeof rows[number]) => r.date ?? r['encerramento_utc']?.slice(0, 10) ?? r['data_publicacao']?.slice(0, 10) ?? '';
  const confirmed = (r: typeof rows[number]) => r.status === 'homologada' || r.status === 'parcial';
  const years = [...new Set(rows.map((r) => Number(r['ano'])).filter(Boolean))].sort((a, b) => b - a);
  const filtered = rows.filter((r) => {
    const status = filter.status ?? 'confirmadas';
    if (status !== 'todas' && (status === 'confirmadas' ? !confirmed(r) : status !== r.status)) return false;
    if ((filter.uf && r['uf'] !== filter.uf) || (filter.year && r['ano'] !== filter.year) || (filter.modality && r['modalidade_id'] !== filter.modality)) return false;
    if (!terms.length) return true;
    const haystack = normalized([r['orgao_nome'], r['municipio'], r['objeto'], r['control_id'], r['numero_compra'], ...r.themes,
      ...r.suppliers.flatMap((s) => [s.name, s.companyId])].join(' '));
    return terms.every((term) => haystack.includes(term));
  });
  const confirmedRows = filtered.filter(confirmed);
  const values = confirmedRows.flatMap((r) => r.totalCents === null ? [] : [r.totalCents]).sort((a, b) => a - b);
  const middle = Math.floor(values.length / 2);
  const median = values.length ? values.length % 2 ? values[middle] : Math.round((values[middle - 1] + values[middle]) / 2) : null;
  const byRecent = (a: typeof rows[number], b: typeof rows[number]) => date(b).localeCompare(date(a)) || b['id'] - a['id'];
  filtered.sort((a, b) => {
    if (filter.sort && filter.sort !== 'recentes') {
      if (a.totalCents === null || b.totalCents === null) return Number(a.totalCents === null) - Number(b.totalCents === null) || byRecent(a, b);
      return (filter.sort === 'maior' ? b.totalCents - a.totalCents : a.totalCents - b.totalCents) || byRecent(a, b);
    }
    return byRecent(a, b);
  });
  const pageSize = 20;
  const page = Math.min(filter.page ?? 1, Math.max(1, Math.ceil(filtered.length / pageSize)));
  const jobs = db.get<Row>(`SELECT SUM(status IN ('pendente','executando','erro')) AS pending, SUM(status IN ('erro','erro_permanente')) AS errors
    FROM sync_jobs WHERE kind IN ('award-search','award','origin','ocr')`)!;
  return {
    rows: filtered.slice((page - 1) * pageSize, page * pageSize), page, pageSize, total: filtered.length, years,
    confirmed: confirmedRows.length, median, reportedValues: values.length,
    totalCents: values.length ? values.reduce((sum, value) => sum + value, 0) : null,
    suppliers: new Set(confirmedRows.flatMap((r) => r.suppliers.map((s) => s.companyId ?? normalized(s.name)))).size,
    jobs,
  };
}

export function getAward(store: Store, id: number) {
  if (!isArchivedPurchase(store, id)) return null;
  const p = getOpportunity(store, id);
  if (!p) return null;
  const snapshot = store.db.get<Row>('SELECT * FROM award_history WHERE procurement_id=?', id);
  const results: AwardResult[] = snapshot ? JSON.parse(snapshot.results) : [];
  const minutes: RegisterMinutes[] = snapshot ? JSON.parse(snapshot.minutes) : [];
  const resultsByItem: Record<number, AwardResult[]> = {};
  for (const result of results) (resultsByItem[result.item] ??= []).push(result);
  const activeDocuments = (p.documents as Row[]).filter((doc) => doc.ativo).map((doc): Row => ({
    ...doc, displayTitle: readableTitle(String(doc.titulo || doc.tipo_nome || 'Documento')),
    stage: procurementDocumentStage(`${doc.titulo ?? ''} ${doc.tipo_nome ?? ''}`),
  }));
  const documentsByStage = Object.entries(activeDocuments.reduce<Record<string, Row[]>>((groups, doc) => {
    (groups[doc.stage] ??= []).push(doc);
    return groups;
  }, {})).map(([label, files]) => ({ label, files }));
  const sessionDocuments = activeDocuments.filter((doc) => doc.stage === 'Sessão e disputa')
    .sort((a, b) => String(b.data_publicacao ?? '').localeCompare(String(a.data_publicacao ?? '')) || b.sequencial - a.sequencial);
  const storedOrigin = store.db.get<Row>('SELECT portal,url,state,fetched_at,messages,bids FROM dispute_origins WHERE procurement_id=?', id);
  const originJob = store.db.get<{ status: string }>("SELECT status FROM sync_jobs WHERE partition_key=? AND kind='origin'", `origin:pncp:${id}`);
  const portal = originProvider(p.detail.link_origem) ?? storedOrigin?.portal ?? null;
  const origin = portal ? { portal, state: storedOrigin?.state ?? null, fetchedAt: storedOrigin?.fetched_at ?? null, job: originJob?.status ?? null } : null;
  const bidRows = new Map<string, SessionBid & { documentId: number | null; source: string; ocr: boolean }>();
  const messages = new Map<string, SessionMessage & { documentId: number | null; source: string }>();
  const ocrPages: { documentId: number; title: string; page: number; text: string }[] = [];
  const bidKey = (bid: SessionBid) => JSON.stringify([bid.item, bid.kind, bid.companyId ?? normalized(bid.supplier), bid.occurredAt, bid.amount, bid.unit]);
  const messageKey = (message: SessionMessage) => JSON.stringify([message.occurredAt, normalized(message.author), normalized(message.text).trim().replace(/\s+/g, ' ')]);
  if (storedOrigin) {
    for (const bid of JSON.parse(storedOrigin.bids) as SessionBid[]) bidRows.set(bidKey(bid), { ...bid, documentId: null, source: storedOrigin.portal, ocr: false });
    for (const message of JSON.parse(storedOrigin.messages) as SessionMessage[]) messages.set(messageKey(message), { ...message, documentId: null, source: storedOrigin.portal });
  }
  for (const doc of sessionDocuments) {
    const pages = store.db.all<{ page: number; text: string; ocr: number }>('SELECT page,text,ocr FROM doc_pages WHERE document_id=? ORDER BY page', doc.id);
    const scanned = new Set(pages.filter((p) => p.ocr === 1).map((p) => p.page));
    const source = doc.external_source ?? 'PNCP';
    for (const p of pages) if (p.ocr && p.text.trim()) ocrPages.push({ documentId: doc.id, title: doc.displayTitle, page: p.page, text: p.text });
    const session = readSessionReport(pages);
    for (const bid of session.bids) {
      const key = bidKey(bid);
      const ocr = scanned.has(bid.page);
      const known = bidRows.get(key);
      if (!known || (known.ocr && !ocr)) bidRows.set(key, { ...bid, documentId: doc.id, source, ocr });
    }
    for (const message of session.messages) {
      const key = messageKey(message);
      if (!messages.has(key)) messages.set(key, { ...message, documentId: doc.id, source });
    }
  }
  for (const p of store.db.all<Row>(`SELECT d.id, d.titulo, dp.page, dp.text FROM doc_pages dp JOIN documents d ON d.id=dp.document_id
    WHERE d.procurement_id=? AND d.ativo=1 AND d.priority<>95 AND dp.ocr=1 AND length(trim(dp.text))>0 ORDER BY d.id,dp.page`, id)) {
    ocrPages.push({ documentId: p.id, title: readableTitle(p.titulo ?? 'Documento'), page: p.page, text: p.text });
  }
  const history = store.db.get<Row>('SELECT history, fetched_at FROM award_process WHERE procurement_id=?', id);
  const historyEvents: (ProcessEvent & { localDocumentId: number | null })[] = history
    ? (JSON.parse(history.history) as ProcessEvent[]).map((event) => ({ ...event,
      documentTitle: event.documentTitle ? readableTitle(event.documentTitle) : null,
      localDocumentId: activeDocuments.find((doc) => doc.sequencial === event.document)?.id ?? null,
    })) : [];
  historyEvents.sort((a, b) => (b.date ?? '').localeCompare(a.date ?? ''));
  const source = store.db.get<{ payload: string }>(`SELECT payload FROM source_records WHERE procurement_id=?
    ORDER BY source_updated_utc DESC, (route='detalhe') DESC LIMIT 1`, id);
  const procurement = source ? JSON.parse(source.payload) : {};
  const process = {
    disputeMode: procurement.modoDisputaNome ?? null, instrument: procurement.tipoInstrumentoConvocatorioNome ?? null,
    legalBasis: procurement.amparoLegal?.nome ?? null, legalDescription: procurement.amparoLegal?.descricao ?? null,
    registerPrices: typeof procurement.srp === 'boolean' ? procurement.srp : null, publisher: procurement.usuarioNome ?? null,
    updatedAt: p.detail.source_updated_utc,
  };
  const job = store.db.get<Row>("SELECT status, last_error FROM sync_jobs WHERE kind='award' AND partition_key=?", `award:pncp:${id}`);
  return { ...p, ...awardSummary(p.detail, results, p.items), resultsByItem, minutes, activeDocuments, documentsByStage,
    fetchedAt: snapshot?.fetched_at ?? null, minutesFetchedAt: snapshot?.minutes_fetched_at ?? null, job: job ?? null,
    process, historyEvents, historyFetchedAt: history?.fetched_at ?? null, sessionDocuments, origin, ocrPages,
    bids: [...bidRows.values()].sort((a, b) => a.occurredAt.localeCompare(b.occurredAt)),
    sessionMessages: [...messages.values()].sort((a, b) => a.occurredAt.localeCompare(b.occurredAt)),
  };
}

export function getMinutesFile(store: Store, id: number, sequence: number, documentId: number): string | null {
  const row = store.db.get<{ minutes: string }>('SELECT minutes FROM award_history WHERE procurement_id=?', id);
  if (!row) return null;
  const minutes: RegisterMinutes[] = JSON.parse(row.minutes);
  return minutes.find((m) => m.sequence === sequence)?.files.find((f) => f.sequencial === documentId && f.ativo)?.url ?? null;
}
