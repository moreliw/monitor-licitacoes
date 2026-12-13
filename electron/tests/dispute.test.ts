import { test } from 'node:test';
import assert from 'node:assert/strict';
import { listAwards } from '../awards.ts';
import { procurementDocumentStage, readSessionReport } from '../dispute.ts';
import { normalizeProcurement } from '../pncp.ts';
import { fakeFetch, makeEngine, makeStore, rec } from './helpers.ts';

test('a aba exige fluxo legislativo no objeto ou item e exclui plenário avulso, audiovisual e portal', () => {
  const env = makeStore();
  env.settings.set({ guardarForaDoPerfil: true });
  const entries = [
    'Licença de software SaaS para gestão do processo legislativo, com votação eletrônica.',
    'Sistema de votação eletrônica e locação de equipamentos audiovisuais para plenário.',
    'Serviço de radiodifusão e transmissão das sessões legislativas, com apoio ao processo legislativo.',
    'Licenciamento e manutenção de portal institucional e transparência da Câmara Municipal.',
    'Licenciamento, suporte e hospedagem do SAPL da Câmara Municipal.',
    'Locação de sistema integrado para a Câmara Municipal.',
  ];
  const ids = entries.map((objeto, index) => env.store.upsertProcurement(normalizeProcurement(rec({
    sequencialCompra: index + 1, objeto, abertura: '2026-11-10T08:00:00', encerramento: '2026-11-11T09:00:00',
    raw: { valorTotalHomologado: 1000 },
  }), 'teste'), { silent: true, level: 0, route: 'lista' }).id);
  env.db.run('INSERT INTO items (procurement_id, numero_item, descricao, fetched_at) VALUES (?,?,?,?)', ids[5], 1, 'Tramitação legislativa de proposições', env.clock.now().toISOString());
  assert.deepEqual(listAwards(env.store, {}, env.clock.now()).rows.map((row) => row['id']).sort((a, b) => a - b), [ids[0], ids[4], ids[5]]);
  env.db.close();
});

test('ata com lances em páginas consecutivas preserva proposta, cancelamento e mensagens distintas', () => {
  const report = readSessionReport([
    { page: 2, text: `Lances Enviados
0001 - LOCAÇÃO DE SOFTWARE
Data Valor CNPJ Situação
15/04/2025 - 10:36:28 3.450,00 (proposta) 24.092.271/0001-82 - EMPRESA B
SOFTWARE LTDA
Válido` },
    { page: 3, text: `Documento gerado eletronicamente no Portal de Compras Públicas em 05/05/2025 às 10:20:32.
16/04/2025 - 10:45:01 3.340,00 24.092.271/0001-82 - EMPRESA B SOFTWARE LTDA
Cancelado
Arquivos Enviados pelos Fornecedores
Chat
Data Apelido Frase
16/04/2025 - 15:00:02 Sistema O item foi encerrado.` },
  ]);
  assert.equal(procurementDocumentStage('AtaTotal443124assinado'), 'Sessão e disputa');
  assert.deepEqual(report.bids.map((b) => [b.kind, b.amount, b.status, b.page]), [['proposta', '3.450,00', 'Válido', 2], ['lance', '3.340,00', 'Cancelado', 3]]);
  assert.equal(report.bids[0].supplier, 'EMPRESA B SOFTWARE LTDA');
  assert.equal(report.messages[0].author, 'Sistema');
  assert.equal(report.messages[0].occurredAt, '2025-04-16T15:00:02');
});

test('Compras.gov.br mantém precisão, desconto percentual, referência e horário do lance', () => {
  const report = readSessionReport([{ page: 4, text: `Item 3
Lances do item
Valor CNPJ/CPF Data/Hora
R$ 4.585,0000 05.454.389/0001-69 30/10/2023 10:00:01:343
10,5000% 05.454.389/0001-69 30/10/2023 10:10:01:106
Eventos do item
R$ 4.585,0000 05.454.389/0001-69 30/10/2023 10:00:01:343` }]);
  assert.deepEqual(report.bids.map((b) => [b.item, b.unit, b.amount]), [[3, 'BRL', '4.585,0000'], [3, '%', '10,5000']]);
  assert.equal(report.bids[0].occurredAt, '2023-10-30T10:00:01.343');
});

test('histórico público do PNCP preserva o documento e a justificativa da retificação', async () => {
  const env = makeStore();
  const { connector } = makeEngine(env, fakeFetch({ '/historico': () => ({ status: 200, body: [{
    logManutencaoDataInclusao: '2026-04-06T11:07:37', tipoLogManutencaoNome: 'Retificação', categoriaLogManutencaoNome: 'Resultado de Item',
    itemNumero: 2, itemResultadoSequencial: 1, documentoSequencial: 7, documentoTitulo: 'Ata.pdf', justificativa: 'Alteração do item.',
  }] }) }));
  const [event] = await connector.fetchProcessHistory({ cnpj: '27215946000121', ano: 2026, sequencial: 2 });
  assert.equal(event.date, '2026-04-06T14:07:37.000Z');
  assert.equal(event.reason, 'Alteração do item.');
  assert.equal(event.document, 7);
  assert.equal(event.item, 2);
  env.db.close();
});
