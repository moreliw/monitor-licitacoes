import { test } from 'node:test';
import assert from 'node:assert/strict';
import { OriginPortal, originProvider, readLicitanetReport, readPcpPage } from '../origin.ts';
import { HttpClient } from '../http.ts';
import { requirementsOverview } from '../requirements.ts';
import { normalizeProcurement } from '../pncp.ts';
import { makeStore, rec } from './helpers.ts';

test('ata pública do PCP é pedida pelo identificador publicado e o mesmo protocolo é reaproveitado', async () => {
  const body = { documentosProcesso: [
    { codigoLicitacao: 123, nome: 'Ata Final', tipoDownLoad: 2, parametros: 'Total,123' },
    { codigoLicitacao: 123, nome: 'Ata de sessão', url: 'https://outro.example/arquivo.pdf' },
    { codigoLicitacao: 999, nome: 'Ata Final', tipoDownLoad: 2, parametros: 'Total,999' },
  ], codigoChatVersao: 1, initialData: { mensagens: [{ apelido: 'Sistema', dataHoraFrase: '2026-05-12T15:03:09', frase: 'A disputa foi encerrada.' }] } };
  const html = `<script>self.__next_f.push([1,${JSON.stringify('40:' + JSON.stringify(body) + '\n')}])</script>`;
  assert.equal(readPcpPage(html, 123).messages.length, 1);
  assert.equal(readPcpPage(html, 123).files.length, 0);
  assert.equal(readPcpPage(html, 10).report, false);
  assert.equal(originProvider('https://portaldecompraspublicas.com.br.invalid/processos/aba-123'), null);
  assert.equal(originProvider('https://bnccompras.com/Process/ProcessView'), null);
  const url = 'https://www.portaldecompraspublicas.com.br/processos/RS/Camara-1/DE-1-2026-123';
  let calls = 0;
  const connector = new OriginPortal(new HttpClient({ fetchImpl: async () => new Response(html), minIntervalMs: 0 }), async (_input, init) => {
    const request = JSON.parse(String(init?.body));
    assert.equal(request.parametros, 'Total,123');
    assert.equal(request.reprocessar, false);
    assert.equal(request.codigoGeradorArquivo, calls ? 42 : 0);
    return new Response(JSON.stringify(calls++ ? { url: `https://arquivos.portaldecompraspublicas.com.br/v1/download/${'a'.repeat(64)}` }
      : { codigoGeradorArquivo: 42, codigoSituacao: 1, erro: null }));
  });
  const queued = await connector.collect(url, null);
  assert.equal(queued.reportKey, '42');
  const ready = await connector.collect(url, queued.reportKey);
  assert.equal(ready.state, 'consultado');
  assert.equal(ready.files.length, 1);
});

test('relatório público da Licitanet preserva cancelamento e separa chat de lances', () => {
  const report = readLicitanetReport(`<table><tr><th colspan="5">Lances do Lote 1</th></tr>
    <tr><td>Empresa A</td><td>09.038.871/0001-79</td><td>R$ 19.446,1234</td><td>12/05/2026 10:01:30</td><td>cancelado</td></tr></table>
    <table><tr><th colspan="3">Mensagens do Lote 1</th></tr><tr><td>Sistema</td><td>12/05/2026 10:10:00</td><td>Lote encerrado.</td></tr></table>`);
  assert.equal(report.bids[0].amount, '19.446,1234');
  assert.equal(report.bids[0].status, 'cancelado');
  assert.equal(report.bids[0].item, 1);
  assert.equal(report.messages[0].text, 'Lote encerrado.');
});

test('o levantamento deduplica temas no edital e exclui termos que só aparecem na ata da disputa', () => {
  const { db, store } = makeStore();
  const id = store.upsertProcurement(normalizeProcurement(rec({ objeto: 'Licenciamento de software para gestão do processo legislativo com protocolo eletrônico.' }), 'teste'),
    { silent: true, level: 0, route: 'lista' }).id;
  store.saveDocuments(id, [1, 2].map((sequencial) => ({ sequencial, titulo: sequencial === 1 ? 'Termo de Referência' : 'Ata Final', tipoId: null,
    tipoNome: null, url: null, dataPublicacao: null, ativo: true })));
  const tr = db.get<{ id: number }>('SELECT id FROM documents WHERE sequencial=1')!.id;
  const ata = db.get<{ id: number }>('SELECT id FROM documents WHERE sequencial=2')!.id;
  db.run('INSERT INTO doc_pages(document_id,page,text,ocr) VALUES (?,?,?,1),(?,?,?,0)', tr, 1,
    'Protocolo eletrônico, protocolo eletrônico e protocolo eletrônico para recebimento de proposições.', ata, 1,
    'Direito de resposta sobre prova de conceito. Motivo da inabilitação foi a prova de conceito.');
  const report = requirementsOverview(store, { detailed: true });
  assert.equal(report.sample, 1);
  assert.equal(report.read, 1);
  assert.equal(report.demand.find((t) => t.id === 'protocolo')?.count, 1);
  assert.equal(report.demand.find((t) => t.id === 'poc'), undefined);
  db.close();
});
