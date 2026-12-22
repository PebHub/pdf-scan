// Reads a page's title on the device with Tesseract.js, in German and English. The first use
// downloads about 8 MB (the recogniser and both languages); after that it works offline.

import { guessTitle } from './title.js';

const vendor = (path) => new URL(`../vendor/tesseract/${path}`, import.meta.url).href;

let workerPromise = null;

function loadScript(src) {
  return new Promise((resolve, reject) => {
    if (window.Tesseract) return resolve();
    const script = document.createElement('script');
    script.src = src;
    script.onload = () => resolve();
    script.onerror = () => reject(new Error('Text recognition could not be loaded'));
    document.head.appendChild(script);
  });
}

function worker() {
  workerPromise ??= (async () => {
    await loadScript(vendor('tesseract.min.js'));
    return window.Tesseract.createWorker(['deu', 'eng'], 1, {
      workerPath: vendor('worker.min.js'),
      corePath: vendor('core'),
      langPath: vendor('lang'),
      gzip: true,
      workerBlobURL: false,
    });
  })().catch((e) => {
    workerPromise = null; // try again next time
    throw e;
  });
  return workerPromise;
}

/** Starts loading the recogniser early, so the title is ready sooner. Errors are left for later. */
export function warmUp() {
  worker().catch(() => {});
}

/** The text lines of a canvas, as {text, left, top, right, bottom}. */
export async function readLines(canvas) {
  const w = await worker();
  const { data } = await w.recognize(canvas, {}, { blocks: true, text: false });
  const lines = [];
  for (const block of data.blocks || []) {
    for (const paragraph of block.paragraphs || []) {
      for (const line of paragraph.lines || []) {
        const { x0, y0, x1, y1 } = line.bbox;
        lines.push({
          text: line.text.replace(/\s+/g, ' ').trim(), left: x0, top: y0, right: x1, bottom: y1,
          size: line.rowAttributes?.rowHeight, // without the tails of g, p and y
        });
      }
    }
  }
  return lines;
}

/** The title of the page on [canvas], or null if none was found in time. */
export async function readTitle(canvas, timeoutMs = 90000) {
  let timer;
  const timeout = new Promise((resolve) => {
    timer = setTimeout(() => resolve(null), timeoutMs);
  });
  try {
    return await Promise.race([readLines(canvas).then((lines) => guessTitle(lines, canvas.height)), timeout]);
  } catch (e) {
    console.warn('Could not read a title', e);
    return null;
  } finally {
    clearTimeout(timer);
  }
}
