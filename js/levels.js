// Tone settings and the filters they belong to. Same maths as the Android app's Levels.kt.

export const Filter = Object.freeze({ COLOR: 'color', GRAY: 'gray', BW: 'bw' });

export const FILTERS = [
  [Filter.COLOR, 'Colour'],
  [Filter.GRAY, 'Grey'],
  [Filter.BW, 'Black & white'],
];

/** Where each filter's sliders start. Grey's values suit paper evened out by the filter. */
export function defaultLevels(filter) {
  return filter === Filter.GRAY ? { black: 40, white: 205, gamma: 0.4 } : { black: 0, white: 255, gamma: 1 };
}

export const isNeutral = (l) => l.black === 0 && l.white === 255 && l.gamma === 1;

export const sameLevels = (a, b) => a.black === b.black && a.white === b.white && a.gamma === b.gamma;

/**
 * Output brightness for each input brightness: [black] and below becomes black, [white] and
 * above becomes white, and gamma bends the tones in between (above 1 brighter, below 1 darker).
 */
export function levelsTable(l) {
  const table = new Uint8ClampedArray(256);
  const span = Math.max(l.white - l.black, 1);
  for (let i = 0; i < 256; i++) {
    const share = Math.min(1, Math.max(0, (i - l.black) / span));
    table[i] = Math.round(Math.pow(share, 1 / l.gamma) * 255);
  }
  return table;
}

/** How many pixels have each brightness, 0 to 255, from RGBA bytes. */
export function histogram(rgba) {
  const counts = new Uint32Array(256);
  for (let i = 0; i < rgba.length; i += 4) {
    // Perceived brightness: green counts most, blue least.
    counts[(rgba[i] * 77 + rgba[i + 1] * 150 + rgba[i + 2] * 29) >> 8]++;
  }
  return counts;
}

/** Writes RGBA [src] through [table] into [out], the same curve for red, green and blue. */
export function applyTable(src, table, out) {
  for (let i = 0; i < src.length; i += 4) {
    out[i] = table[src[i]];
    out[i + 1] = table[src[i + 1]];
    out[i + 2] = table[src[i + 2]];
    out[i + 3] = src[i + 3];
  }
}

/**
 * Orders four corners [x0, y0, x1, y1, ...] as top-left, top-right, bottom-right, bottom-left,
 * in image coordinates where y grows downwards.
 */
export function orderCorners(c) {
  if (c.length !== 8) throw new Error('Four corners needed');
  const cx = (c[0] + c[2] + c[4] + c[6]) / 4;
  const cy = (c[1] + c[3] + c[5] + c[7]) / 4;
  // By angle around the centre, which with y downwards runs clockwise from the left.
  const byAngle = [0, 1, 2, 3].sort(
    (a, b) => Math.atan2(c[a * 2 + 1] - cy, c[a * 2] - cx) - Math.atan2(c[b * 2 + 1] - cy, c[b * 2] - cx),
  );
  let first = 0;
  for (let i = 1; i < 4; i++) {
    const p = byAngle[i];
    const q = byAngle[first];
    if (c[p * 2] + c[p * 2 + 1] < c[q * 2] + c[q * 2 + 1]) first = i;
  }
  const out = [];
  for (let i = 0; i < 4; i++) {
    const p = byAngle[(first + i) % 4];
    out.push(c[p * 2], c[p * 2 + 1]);
  }
  return out;
}

/** Long side over short side of DIN A4 (and every other A size). */
export const A4_RATIO = Math.SQRT2;

/**
 * The size to straighten a page of measured size [w] × [h] to. The outline seen at an angle
 * never gives the exact shape, so a page within 10% of A4's shape is taken to be A4: its long
 * side stays, the short side follows A4. Other shapes, such as receipts, keep their measure.
 */
export function pageShape(w, h) {
  const long = Math.max(w, h);
  const short = Math.min(w, h);
  const off = short > 0 ? long / short / A4_RATIO : 0;
  if (!(off >= 1 / 1.1 && off <= 1.1)) return [w, h];
  return w >= h ? [long, long / A4_RATIO] : [long / A4_RATIO, long];
}
