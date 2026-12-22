// Finding, straightening and cleaning up pages with OpenCV.js. Same steps and settings as the
// Android app's DocumentDetector.kt. Every cv.Mat is deleted when done: OpenCV.js memory is not
// collected by the browser.

import { Filter, defaultLevels, isNeutral, levelsTable, applyTable, orderCorners, pageShape } from './levels.js';

let cv = null;
let loading = null;

/** Loads OpenCV.js once. About 10 MB; the service worker keeps it for offline use. */
export function loadCv(url = new URL('../vendor/opencv.js', import.meta.url).href) {
  if (cv) return Promise.resolve();
  loading ??= new Promise((resolve, reject) => {
    const script = document.createElement('script');
    script.src = url;
    script.async = true;
    script.onerror = () => {
      loading = null;
      reject(new Error('Image processing could not be loaded'));
    };
    script.onload = () => {
      // OpenCV.js's module is "thenable", so it must never be handed to resolve() itself.
      const done = (module) => {
        cv = module;
        resolve();
      };
      const module = window.cv;
      if (module?.Mat) done(module);
      else if (typeof module?.then === 'function') module.then(done);
      else module.onRuntimeInitialized = () => done(module);
    };
    document.head.appendChild(script);
  });
  return loading;
}

export const cvLoaded = () => cv !== null;

/** How far in from each edge background may reach, as a share of the page. */
const EDGE_BAND = 0.04;

/** Lines with more dark pixels than this, from the edge inwards, are background. */
const DARK_LINE = 0.05;

/** Calls [work] and deletes every Mat it registered with [keep], whatever happens. */
function withMats(work) {
  const mats = [];
  const keep = (mat) => {
    mats.push(mat);
    return mat;
  };
  try {
    return work(keep);
  } finally {
    mats.forEach((m) => !m.isDeleted() && m.delete());
  }
}

/**
 * Finds the largest four-sided shape, such as a sheet of paper, in an ImageData.
 * Returns its corners in the image's pixels, ordered as [orderCorners] does, or null.
 */
export function detect(imageData) {
  return withMats((keep) => {
    const rgba = keep(cv.matFromImageData(imageData));
    const gray = keep(new cv.Mat());
    cv.cvtColor(rgba, gray, cv.COLOR_RGBA2GRAY);
    const scale = 400 / Math.max(gray.cols, gray.rows);
    const small = keep(new cv.Mat());
    const edges = keep(new cv.Mat());
    const bright = keep(new cv.Mat());
    const kernel = keep(cv.getStructuringElement(cv.MORPH_RECT, new cv.Size(3, 3)));
    cv.resize(gray, small, new cv.Size(0, 0), scale, scale, cv.INTER_AREA);
    cv.GaussianBlur(small, small, new cv.Size(5, 5), 0);
    // Two views of the picture: outlines, and light against dark. The larger find wins.
    cv.Canny(small, edges, 40, 120);
    cv.dilate(edges, edges, kernel);
    cv.threshold(small, bright, 0, 255, cv.THRESH_BINARY + cv.THRESH_OTSU);
    const minArea = small.rows * small.cols * 0.15;
    const found = [largestQuad(edges, minArea), largestQuad(bright, minArea)].filter(Boolean);
    if (!found.length) return null;
    const best = found.reduce((a, b) => (b.area > a.area ? b : a));
    return orderCorners(best.points.map((v) => v / scale));
  });
}

function largestQuad(binary, minArea) {
  return withMats((keep) => {
    const contours = keep(new cv.MatVector());
    const hierarchy = keep(new cv.Mat());
    cv.findContours(binary, contours, hierarchy, cv.RETR_LIST, cv.CHAIN_APPROX_SIMPLE);
    let best = null;
    for (let i = 0; i < contours.size(); i++) {
      const contour = contours.get(i);
      const approx = new cv.Mat();
      cv.approxPolyDP(contour, approx, 0.02 * cv.arcLength(contour, true), true);
      if (approx.rows === 4) {
        const area = Math.abs(cv.contourArea(approx));
        if (area > minArea && area > (best?.area ?? 0) && cv.isContourConvex(approx)) {
          best = { points: Array.from(approx.data32S), area };
        }
      }
      approx.delete();
      contour.delete();
    }
    return best;
  });
}

/**
 * Cuts the area inside [corners] (in the image's pixels) out of an ImageData, makes it
 * rectangular and removes background left along its edges. Returns an ImageData.
 */
export function cutOut(imageData, corners, maxLongSide = 2480) {
  return withMats((keep) => {
    const source = keep(cv.matFromImageData(imageData));
    const straight = keep(straighten(source, corners, maxLongSide));
    const clean = keep(cleanEdges(straight));
    return toImageData(clean);
  });
}

function straighten(source, c, maxLongSide) {
  const side = (a, b) => Math.hypot(c[a * 2] - c[b * 2], c[a * 2 + 1] - c[b * 2 + 1]);
  const [w, h] = pageShape(Math.max(side(0, 1), side(3, 2)), Math.max(side(0, 3), side(1, 2)));
  const scale = Math.min(1, maxLongSide / Math.max(w, h));
  const width = Math.max(1, Math.round(w * scale));
  const height = Math.max(1, Math.round(h * scale));
  return withMats((keep) => {
    const from = keep(cv.matFromArray(4, 1, cv.CV_32FC2, c));
    const to = keep(cv.matFromArray(4, 1, cv.CV_32FC2, [0, 0, width - 1, 0, width - 1, height - 1, 0, height - 1]));
    const transform = keep(cv.getPerspectiveTransform(from, to));
    const output = new cv.Mat();
    cv.warpPerspective(source, output, transform, new cv.Size(width, height), cv.INTER_LINEAR, cv.BORDER_CONSTANT, new cv.Scalar());
    return output;
  });
}

/**
 * Removes dark background along the edges, which a slightly generous outline leaves behind.
 * First cuts off lines that are dark from the edge inwards, then paints over dark shapes that
 * touch the edge and stay near it: background does, printed content never reaches the edge.
 * Returns a new RGBA Mat.
 */
function cleanEdges(rgba) {
  return withMats((keep) => {
    const dark = keep(new cv.Mat());
    cv.cvtColor(rgba, dark, cv.COLOR_RGBA2GRAY);
    flattenPaper(dark);
    cv.threshold(dark, dark, 127, 255, cv.THRESH_BINARY_INV);

    const h = dark.rows;
    const w = dark.cols;
    const bandY = Math.trunc(h * EDGE_BAND);
    const bandX = Math.trunc(w * EDGE_BAND);
    const d = dark.data;
    const rowShare = new Float32Array(h);
    const columnShare = new Float32Array(w);
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        if (d[y * w + x]) {
          rowShare[y]++;
          columnShare[x]++;
        }
      }
    }
    for (let y = 0; y < h; y++) rowShare[y] /= w;
    for (let x = 0; x < w; x++) columnShare[x] /= h;
    const cut = (share, limit) => {
      let n = 0;
      while (n < limit && share(n) > DARK_LINE) n++;
      return n === 0 ? 0 : n + 2; // and the blurred border between background and paper
    };
    const top = cut((i) => rowShare[i], bandY);
    const bottom = cut((i) => rowShare[h - 1 - i], bandY);
    const left = cut((i) => columnShare[i], bandX);
    const right = cut((i) => columnShare[w - 1 - i], bandX);
    const innerW = w - left - right;
    const innerH = h - top - bottom;
    if (innerW < Math.trunc(w / 2) || innerH < Math.trunc(h / 2)) return rgba.clone(); // something is off; leave it

    const rect = new cv.Rect(left, top, innerW, innerH);
    const imageView = keep(rgba.roi(rect));
    const maskView = keep(dark.roi(rect));
    const image = imageView.clone(); // returned, so not kept
    const mask = keep(maskView.clone());
    const cw = image.cols;
    const ch = image.rows;

    if (typeof cv.connectedComponentsWithStats !== 'function') return image;
    const labels = keep(new cv.Mat());
    const stats = keep(new cv.Mat());
    const centroids = keep(new cv.Mat());
    const count = cv.connectedComponentsWithStats(mask, labels, stats, centroids, 8, cv.CV_32S);
    const s = stats.data32S; // per shape: left, top, width, height, area
    const chosen = new Uint8Array(count);
    let any = false;
    for (let i = 1; i < count; i++) {
      const x = s[i * 5];
      const y = s[i * 5 + 1];
      const sw = s[i * 5 + 2];
      const sh = s[i * 5 + 3];
      const touchesEdge = x === 0 || y === 0 || x + sw === cw || y + sh === ch;
      const nearEdge = x + sw <= bandX || x >= cw - bandX || y + sh <= bandY || y >= ch - bandY;
      if (touchesEdge && nearEdge) {
        chosen[i] = 1;
        any = true;
      }
    }
    if (!any) return image;

    const paint = keep(cv.Mat.zeros(ch, cw, cv.CV_8UC1));
    const p = paint.data;
    const l = labels.data32S;
    for (let i = 0; i < p.length; i++) if (chosen[l[i]]) p[i] = 255;
    // Slightly grown, to take the soft border around each shape too.
    const grow = keep(cv.getStructuringElement(cv.MORPH_RECT, new cv.Size(5, 5)));
    cv.dilate(paint, paint, grow);

    // The paper's colour: the average where the mask says paper.
    const m = mask.data;
    const px = image.data;
    const sum = [0, 0, 0, 0];
    let paperPixels = 0;
    for (let i = 0; i < m.length; i++) {
      if (!m[i]) {
        for (let c = 0; c < 4; c++) sum[c] += px[i * 4 + c];
        paperPixels++;
      }
    }
    if (!paperPixels) return image;
    const paper = sum.map((v) => Math.round(v / paperPixels));
    const painted = paint.data;
    for (let i = 0; i < painted.length; i++) {
      if (painted[i]) for (let c = 0; c < 4; c++) px[i * 4 + c] = paper[c];
    }
    return image;
  });
}

/** Divides out the paper's own brightness, so it becomes evenly white despite shadows and uneven light. */
function flattenPaper(gray) {
  withMats((keep) => {
    const small = keep(new cv.Mat());
    const paper = keep(new cv.Mat());
    cv.resize(
      gray, small,
      new cv.Size(Math.max(Math.trunc(gray.cols / 4), 1), Math.max(Math.trunc(gray.rows / 4), 1)),
      0, 0, cv.INTER_AREA,
    );
    // The brightest value nearby is the paper between the letters, so this wipes out the text.
    const k = Math.max(Math.trunc(Math.min(small.cols, small.rows) / 25), 3) | 1;
    const kernel = keep(cv.getStructuringElement(cv.MORPH_RECT, new cv.Size(k, k)));
    cv.dilate(small, paper, kernel);
    cv.medianBlur(paper, paper, k);
    cv.resize(paper, paper, new cv.Size(gray.cols, gray.rows), 0, 0, cv.INTER_LINEAR);
    const g = gray.data;
    const b = paper.data;
    for (let i = 0; i < g.length; i++) g[i] = b[i] === 0 ? 0 : Math.min(255, Math.round((g[i] * 255) / b[i]));
  });
}

/** The brightness of an ImageData with the paper evened out, as a grey Mat. */
function flattenedGray(imageData, keep) {
  const rgba = keep(cv.matFromImageData(imageData));
  const gray = keep(new cv.Mat());
  cv.cvtColor(rgba, gray, cv.COLOR_RGBA2GRAY);
  flattenPaper(gray);
  return gray;
}

function grayToImageData(gray, table = null) {
  const g = gray.data;
  const out = new Uint8ClampedArray(g.length * 4);
  for (let i = 0; i < g.length; i++) {
    const v = table ? table[g[i]] : g[i];
    out[i * 4] = v;
    out[i * 4 + 1] = v;
    out[i * 4 + 2] = v;
    out[i * 4 + 3] = 255;
  }
  return new ImageData(out, gray.cols, gray.rows);
}

function toImageData(rgba) {
  return new ImageData(new Uint8ClampedArray(rgba.data), rgba.cols, rgba.rows);
}

/**
 * The page as [applyFilter] makes it, but before the tone sliders apply, so they can be tried on
 * it quickly: Colour unchanged, Grey with the paper evened out, Black & white final.
 */
export function prepare(imageData, filter) {
  if (filter === Filter.COLOR) return imageData;
  if (filter === Filter.BW) return applyFilter(imageData, filter);
  return withMats((keep) => grayToImageData(flattenedGray(imageData, keep)));
}

/** [levels] apply to Colour and Grey; Black & white sets its own from each page. */
export function applyFilter(imageData, filter, levels = defaultLevels(filter)) {
  if (filter === Filter.COLOR) {
    if (isNeutral(levels)) return imageData;
    // The same curve for red, green and blue keeps the colours' balance.
    const out = new ImageData(imageData.width, imageData.height);
    applyTable(imageData.data, levelsTable(levels), out.data);
    return out;
  }
  return withMats((keep) => {
    const gray = flattenedGray(imageData, keep);
    if (filter === Filter.BW) {
      // The split between ink and paper, from this page's own brightness. Faint marks showing
      // through from the back fall on the paper side. A narrow soft edge instead of a hard cut
      // keeps letters smooth.
      const unused = keep(new cv.Mat());
      const split = cv.threshold(gray, unused, 0, 255, cv.THRESH_BINARY + cv.THRESH_OTSU);
      return grayToImageData(gray, levelsTable({ black: Math.trunc(split - 20), white: Math.trunc(split + 30), gamma: 1 }));
    }
    return grayToImageData(gray, levelsTable(levels));
  });
}
