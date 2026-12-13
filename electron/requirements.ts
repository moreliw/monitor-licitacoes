import { AGIL_TEMAS, agilFit } from './agil.ts';
import { ARCHIVE_SCOPE } from './awards.ts';
import type { Row, SqlValue } from './db.ts';
import type { Store } from './store.ts';

export interface RequirementFilter { year?: number; uf?: string; detailed?: boolean }

const sections = [
  { title: 'Fluxo legislativo', kinds: ['nucleo'] },
  { title: 'Implantação e operação', kinds: ['operacao'] },
  { title: 'Plenário e módulos complementares', kinds: ['plenario', 'complemento'] },
];
const mandatoryTerms = new Set(['gestao_leg', 'proposicoes', 'tramitacao', 'protocolo', 'comissoes', 'emendas_prop', 'executivo', 'prazos']);

export function requirementsOverview(store: Store, filter: RequirementFilter = {}) {
  const db = store.db;
  const selection = `${ARCHIVE_SCOPE} AND p.derived_state NOT IN ('Revogada','Anulada','Suspensa')`;
  const planned = db.all<{ ano: number }>(`SELECT DISTINCT p.ano FROM procurements p WHERE ${selection} AND p.ano IS NOT NULL ORDER BY p.ano DESC`);
  const clauses = [selection];
  const params: SqlValue[] = [];
  if (filter.year) { clauses.push('p.ano=?'); params.push(filter.year); }
  if (filter.uf) { clauses.push('p.uf=?'); params.push(filter.uf); }
  const where = clauses.join(' AND ');
  const records = db.all<Row>(`SELECT p.id,p.control_id,p.ano,p.orgao_nome,p.objeto,p.info_complementar,p.data_publicacao,
    p.valor_homologado_cents,p.derived_state FROM procurements p WHERE ${where} ORDER BY p.data_publicacao DESC`, ...params);
  const items = new Map<number, string[]>();
  for (const item of db.all<Row>(`SELECT i.procurement_id,i.descricao,i.info_complementar FROM items i JOIN procurements p ON p.id=i.procurement_id WHERE ${where}`, ...params)) {
    if (!items.has(item.procurement_id)) items.set(item.procurement_id, []);
    items.get(item.procurement_id)!.push([item.descricao, item.info_complementar].filter(Boolean).join(' '));
  }
  const specs = new Map<number, { parts: string[]; chars: number }>();
  for (const page of db.all<Row>(`SELECT d.procurement_id,dp.text FROM doc_pages dp JOIN documents d ON d.id=dp.document_id
    JOIN procurements p ON p.id=d.procurement_id WHERE ${where} AND d.ativo=1 AND d.external_source IS NULL
      AND d.priority IN (90,100) AND length(trim(dp.text))>=40 ORDER BY d.priority ASC,d.sequencial,dp.page`, ...params)) {
    if (!specs.has(page.procurement_id)) specs.set(page.procurement_id, { parts: [], chars: 0 });
    const entry = specs.get(page.procurement_id)!;
    const remaining = 260_000 - entry.chars;
    if (remaining <= 0) continue;
    const text = String(page.text).slice(0, remaining);
    entry.parts.push(text);
    entry.chars += text.length;
  }

  const counts = new Map<string, { all: number; explicit: number; examples: { id: number; orgao: string; control: string; state: string }[] }>();
  const sample = filter.detailed ? records.filter((r) => specs.has(r.id)) : records;
  for (const p of sample) {
    const result = agilFit({ objeto: p.objeto, info: p.info_complementar, items: items.get(p.id), docs: specs.get(p.id)?.parts });
    for (const theme of result.temas) {
      if (!counts.has(theme.id)) counts.set(theme.id, { all: 0, explicit: 0, examples: [] });
      const c = counts.get(theme.id)!;
      c.all += 1;
      if (theme.noObjeto) c.explicit += 1;
      if (c.examples.length < 3) c.examples.push({ id: p.id, orgao: p.orgao_nome ?? p.control_id, control: p.control_id, state: p.derived_state });
    }
  }
  const demand = AGIL_TEMAS.map((theme) => {
    const count = counts.get(theme.id);
    return { id: theme.id, label: theme.label, domain: theme.natureza, delivery: theme.entrega, status: theme.situacao,
      count: count?.all ?? 0, explicit: count?.explicit ?? 0, examples: count?.examples ?? [],
      share: sample.length ? (count?.all ?? 0) * 100 / sample.length : 0 };
  }).filter((theme) => theme.count > 0).sort((a, b) => b.count - a.count || b.explicit - a.explicit || a.label.localeCompare(b.label, 'pt-BR'));
  const priority = (row: typeof demand[number]) => row.share * (mandatoryTerms.has(row.id) ? 1.2 : 1);
  const investment = demand.filter((row) => (row.status === 'parcial' || row.status === 'falta') && row.domain !== 'fora')
    .sort((a, b) => priority(b) - priority(a) || b.explicit - a.explicit).slice(0, 8);
  return {
    years: planned.map((r) => r.ano), eligible: records.length, sample: sample.length, read: records.filter((r) => specs.has(r.id)).length,
    mean: sample.length ? demand.filter((row) => row.domain !== 'fora').reduce((sum, row) => sum + row.count, 0) / sample.length : 0,
    demand, investment,
    ideal: sections.map((s) => ({ title: s.title, themes: demand.filter((d) => s.kinds.includes(d.domain)).slice(0, 5) })),
    partners: demand.filter((r) => r.domain === 'fora').slice(0, 4),
  };
}
