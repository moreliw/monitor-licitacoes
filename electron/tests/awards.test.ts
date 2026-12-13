import { test } from 'node:test';
import assert from 'node:assert/strict';
import { getAward, getMinutesFile, listAwards, saveAwardResults } from '../awards.ts';
import { normalizeProcurement } from '../pncp.ts';
import { fakeFetch, makeEngine, makeStore, rec } from './helpers.ts';

test('histórico distingue prazo encerrado, resultado parcial, reservas e cancelamentos', async () => {
  const env = makeStore();
  const { db, store, clock } = env;
  const create = (seq: number, over: Record<string, unknown> = {}) => store.upsertProcurement(normalizeProcurement(rec({
    sequencialCompra: seq, abertura: '2026-11-05T09:00:00', encerramento: '2026-11-10T09:00:00', ...over,
  }), 'teste'), { silent: true, level: 1, route: 'detalhe' }).id;
  const closed = create(1);
  const signed = create(2, { raw: { valorTotalHomologado: 18_000 } });
  create(3, { raw: { valorTotalHomologado: 10_000 }, situacaoCompraId: 2 });
  create(4, { raw: { valorTotalHomologado: 0 } });
  create(5, { encerramento: '2026-11-20T09:00:00' });
  const { connector } = makeEngine(env, fakeFetch({
    '/itens/1/resultados': () => ({ status: 200, body: [
      { sequencialResultado: 1, nomeRazaoSocialFornecedor: 'Solução Ágil', tipoPessoa: 'PJ', niFornecedor: '01512008000108', situacaoCompraItemResultadoId: 1, valorTotalHomologado: 18000, dataResultado: '2026-11-12' },
      { sequencialResultado: 2, nomeRazaoSocialFornecedor: 'Empresa Reserva', situacaoCompraItemResultadoId: 1, reservaRemanescente: { codigo: 3 }, valorTotalHomologado: 18100 },
      { sequencialResultado: 3, nomeRazaoSocialFornecedor: 'Empresa Cancelada', situacaoCompraItemResultadoId: 2, valorTotalHomologado: 1100 },
    ] }),
  }));
  const results = await connector.fetchResults({ cnpj: '01512008000108', ano: 2026, sequencial: 2 }, 1);
  saveAwardResults(store, signed, clock.now().toISOString(), null, results);
  db.run('INSERT INTO items (procurement_id,numero_item,situacao,fetched_at) VALUES (?,?,?,?),(?,?,?,?)',
    signed, 1, 'Homologado', clock.now().toISOString(), signed, 2, 'Em andamento', clock.now().toISOString());
  const archive = listAwards(store, {}, clock.now());
  assert.equal(archive.total, 1);
  assert.equal(archive.rows[0].status, 'parcial');
  assert.equal(archive.rows[0].itemsTotal, 1_800_000);
  assert.equal(archive.rows[0].date, '2026-11-12');
  assert.equal(archive.suppliers, 1);
  assert.equal(archive.median, 1_800_000);
  assert.equal(listAwards(store, { text: 'solucao agil' }, clock.now()).total, 1);
  assert.equal(listAwards(store, { text: 'empresa reserva' }, clock.now()).total, 0);
  assert.equal(listAwards(store, { status: 'todas' }, clock.now()).total, 4);
  assert.equal(getAward(store, closed)?.status, 'aguardando');
  db.close();
});

test('arquivos de atas usam o sequencial da ata e funcionam com o envelope paginado do PNCP', async () => {
  const env = makeStore();
  const n = normalizeProcurement(rec(), 'teste');
  const id = env.store.upsertProcurement(n, { silent: true, level: 1, route: 'detalhe' }).id;
  const { connector } = makeEngine(env, fakeFetch({
    '/atas/3/arquivos': () => ({ status: 200, body: [{ sequencialDocumento: 9, URL: 'https://pncp.gov.br/pncp-api/outro', titulo: 'Ata assinada' }] }),
    '/atas': () => ({ status: 200, body: { totalPaginas: 1, data: [{ sequencialAta: 3, numeroAtaRegistroPreco: '02/26', dataAssinatura: '2026-10-18' }] } }),
  }));
  const minutes = await connector.fetchRegisterMinutes(n);
  saveAwardResults(env.store, id, env.clock.now().toISOString(), n.sourceUpdatedUtc, []);
  env.db.run('UPDATE award_history SET minutes=? WHERE procurement_id=?', JSON.stringify(minutes), id);
  assert.equal(minutes[0].signed, '2026-10-18');
  assert.match(getMinutesFile(env.store, id, 3, 9) ?? '', /\/compras\/2026\/1\/atas\/3\/arquivos\/9$/);
  assert.equal(getMinutesFile(env.store, id, 1, 9), null);
  env.db.close();
});
