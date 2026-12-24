// Shows PDFs made by other programs, with Mozilla's PDF.js. It is loaded the first time one is opened.

const vendor = (path) => new URL(`../vendor/pdfjs/${path}`, import.meta.url).href;

const MIN_WIDTH = 1400; // pixels across a page, so that zooming in stays readable
const MAX_AREA = 5_000_000; // pixels in a page; iPhones have little memory for canvases

let loading = null;
function library() {
  loading ??= import('../vendor/pdfjs/pdf.min.mjs').then((pdfjs) => {
    pdfjs.GlobalWorkerOptions.workerSrc = vendor('pdf.worker.min.mjs');
    return pdfjs;
  }).catch((e) => {
    loading = null; // try again next time
    throw e;
  });
  return loading;
}

/**
 * Opens a PDF. [askPassword] is called for a locked one, with true after a wrong password; it
 * returns the password, or null to give up. Then the result is null.
 */
export async function openPdf(bytes, askPassword) {
  const pdfjs = await library();
  const task = pdfjs.getDocument({
    data: bytes,
    cMapUrl: vendor('cmaps/'),
    cMapPacked: true,
    standardFontDataUrl: vendor('standard_fonts/'),
    wasmUrl: vendor('wasm/'),
    iccUrl: vendor('iccs/'),
  });
  let gaveUp;
  const cancelled = new Promise((resolve) => (gaveUp = () => resolve(null)));
  task.onPassword = async (answer, reason) => {
    const password = await askPassword(reason === pdfjs.PasswordResponses.INCORRECT_PASSWORD);
    if (password === null) gaveUp();
    else answer(password);
  };
  try {
    const pdf = await Promise.race([task.promise, cancelled]);
    if (!pdf) task.destroy().catch(() => {});
    return pdf;
  } catch (e) {
    task.destroy().catch(() => {});
    throw e;
  }
}

/** Gives a canvas's memory back at once; iPhones otherwise hold on to it. */
function freeCanvas(canvas) {
  canvas.width = 0;
  canvas.height = 0;
}

/** Draws page [number] (from 1) for a space [cssWidth] wide. Returns {promise of a canvas, cancel}. */
export function drawPage(pdf, number, cssWidth) {
  let task = null;
  let stopped = false;
  const promise = (async () => {
    const page = await pdf.getPage(number);
    if (stopped) return null;
    const size = page.getViewport({ scale: 1 });
    const width = Math.max(cssWidth * (window.devicePixelRatio || 1), MIN_WIDTH);
    const scale = Math.min(width / size.width, Math.sqrt(MAX_AREA / (size.width * size.height)));
    const viewport = page.getViewport({ scale });
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.floor(viewport.width));
    canvas.height = Math.max(1, Math.floor(viewport.height));
    task = page.render({ canvas, viewport });
    try {
      await task.promise;
    } catch (e) {
      freeCanvas(canvas);
      if (stopped) return null;
      throw e;
    } finally {
      page.cleanup();
    }
    if (!stopped) return canvas;
    freeCanvas(canvas);
    return null;
  })();
  return {
    promise,
    cancel() {
      stopped = true;
      task?.cancel();
    },
  };
}

/**
 * Puts the pages of [pdf] into the scrolling [container]. Only pages near the visible part are
 * drawn. Returns a function that stops and frees everything.
 */
export async function showPages(pdf, container) {
  const first = (await pdf.getPage(1)).getViewport({ scale: 1 });
  const pages = [];
  for (let number = 1; number <= pdf.numPages; number++) {
    const el = document.createElement('div');
    el.className = 'pdf-page';
    el.setAttribute('role', 'img');
    el.setAttribute('aria-label', `Page ${number}`);
    el.style.aspectRatio = `${first.width} / ${first.height}`; // until the page itself is drawn
    pages.push({ number, el, drawing: null });
  }
  const clear = (page) => {
    page.drawing?.cancel();
    page.drawing = null;
    const canvas = page.el.querySelector('canvas');
    if (canvas) freeCanvas(canvas);
    page.el.replaceChildren();
  };
  const draw = async (page) => {
    const drawing = drawPage(pdf, page.number, page.el.clientWidth);
    page.drawing = drawing;
    try {
      const canvas = await drawing.promise;
      if (!canvas) return;
      if (page.drawing !== drawing) return freeCanvas(canvas);
      page.el.style.aspectRatio = `${canvas.width} / ${canvas.height}`;
      page.el.replaceChildren(canvas);
    } catch (e) {
      if (page.drawing !== drawing) return;
      console.error(`Page ${page.number} could not be drawn`, e);
      page.el.textContent = 'This page can’t be shown.';
    }
  };
  const byElement = new Map(pages.map((page) => [page.el, page]));
  const observer = new IntersectionObserver((entries) => {
    for (const { target, isIntersecting } of entries) {
      const page = byElement.get(target);
      if (!isIntersecting) clear(page);
      else if (!page.drawing) draw(page);
    }
  }, { root: container, rootMargin: '100% 0px' });
  container.replaceChildren(...pages.map((page) => page.el));
  pages.forEach((page) => observer.observe(page.el));
  return () => {
    observer.disconnect();
    pages.forEach(clear);
    pdf.loadingTask.destroy().catch(() => {});
  };
}
