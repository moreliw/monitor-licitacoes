/**
 * Processo filho isolado para extração de texto de PDFs paginados.
 * Roda fora do processo principal: uma falha nativa do leitor de PDF encerra só este processo.
 * Nunca executa conteúdo do documento: apenas lê texto. Recebe bytes, devolve páginas.
 */
import * as path from 'node:path';
import { createCanvas } from '@napi-rs/canvas';
import { createWorker, OEM, PSM, type Worker } from 'tesseract.js';

interface Job { bytes: Uint8Array; maxPages: number; ocrPages?: number[] }

type OcrWord = { text: string; confidence: number; bbox: { x0: number; y0: number; x1: number; y1: number } };

function layoutText(words: OcrWord[]): string {
  const lines: { y: number; height: number; words: OcrWord[] }[] = [];
  for (const word of words.filter((w) => w.text.trim()).sort((a, b) => a.bbox.y0 - b.bbox.y0)) {
    const height = word.bbox.y1 - word.bbox.y0;
    const y = (word.bbox.y0 + word.bbox.y1) / 2;
    const line = lines.slice(-4).find((l) => Math.abs(l.y - y) <= Math.max(4, Math.min(height, l.height) * .5));
    if (line) line.words.push(word);
    else lines.push({ y, height, words: [word] });
  }
  return lines.map((line) => line.words.sort((a, b) => a.bbox.x0 - b.bbox.x0).map((w) => w.text).join(' ')).join('\n');
}

async function run(job: Job) {
  const spec = 'pdfjs-dist/legacy/build/pdf.mjs';
  const pdfjs: any = await import(spec);
  const task = pdfjs.getDocument({
    data: new Uint8Array(job.bytes),
    useSystemFonts: false,
    isEvalSupported: false,
    disableFontFace: true,
    verbosity: 0,
  });
  const doc = await task.promise;
  const total: number = doc.numPages;
  const limit = Math.min(total, job.maxPages);
  const pages: { page: number; text: string }[] = [];
  let recognizer: Worker | undefined;
  try {
    if (job.ocrPages) {
      const langPath = path.join(path.dirname(require.resolve('@tesseract.js-data/por')), '4.0.0_best_int');
      recognizer = await createWorker('por', OEM.LSTM_ONLY, { langPath, cacheMethod: 'none', gzip: true });
      await recognizer.setParameters({ tessedit_pageseg_mode: PSM.AUTO });
    }
    for (const i of job.ocrPages ?? Array.from({ length: limit }, (_, index) => index + 1)) {
      if (!Number.isInteger(i) || i < 1 || i > total) continue;
      const page = await doc.getPage(i);
      let text: string;
      if (recognizer) {
        const base = page.getViewport({ scale: 1 });
        const viewport = page.getViewport({ scale: Math.min(2.8, 2300 / base.width, 3000 / base.height) });
        const canvas = createCanvas(Math.ceil(viewport.width), Math.ceil(viewport.height));
        const canvasContext = canvas.getContext('2d');
        await page.render({ canvas, canvasContext, viewport }).promise;
        const { data } = await recognizer.recognize(canvas.toBuffer('image/png'), {}, { text: true, blocks: true });
        const words = data.blocks?.flatMap((b) => b.paragraphs.flatMap((p) => p.lines.flatMap((l) => l.words))) ?? [];
        text = words.length ? layoutText(words) : data.text;
      } else {
        const content = await page.getTextContent();
        text = content.items.map((it: any) => ('str' in it ? it.str + (it.hasEOL ? '\n' : ' ') : '')).join('').replace(/[ \t]+/g, ' ');
      }
      pages.push({ page: i, text: text.trim() });
      page.cleanup();
    }
  } finally {
    await recognizer?.terminate();
    await doc.destroy();
  }
  return { pages, totalPages: total, truncated: !job.ocrPages && total > limit };
}

process.once('message', (job: Job) => {
  run(job)
    .then((r) => process.send!({ ok: true, ...r }, () => process.exit(0)))
    .catch((e) => process.send!({ ok: false, error: e instanceof Error ? e.message : String(e) }, () => process.exit(0)));
});
