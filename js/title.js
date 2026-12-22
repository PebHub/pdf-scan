// Picks a document's title from recognised text lines. Same rules as the Android app's TitleGuess.kt.

const letters = (text) => (text.match(/\p{L}/gu) || []).length;

/** Words a title doesn't end with; seen there, the title was cut short. */
const DANGLING = new Set([
  'und', 'oder', 'sowie', 'der', 'die', 'das', 'des', 'dem', 'den', 'ein', 'eine', 'einer', 'eines', 'einem',
  'für', 'von', 'vom', 'zu', 'zum', 'zur', 'mit', 'im', 'in', 'an', 'am', 'auf', 'über', 'bei', 'nach', 'aus',
  'and', 'or', 'of', 'the', 'for', 'to', 'on', 'at', 'with', 'a', 'an', 'by', 'from',
]);

const TRAILING = ',;:-–./&';

const trimTrailing = (s) => {
  let end = s.length;
  while (end > 0 && TRAILING.includes(s[end - 1])) end--;
  return s.slice(0, end);
};
const beforeLast = (s, ch) => (s.lastIndexOf(ch) < 0 ? s : s.slice(0, s.lastIndexOf(ch)));
const afterLast = (s, ch) => (s.lastIndexOf(ch) < 0 ? s : s.slice(s.lastIndexOf(ch) + 1));
const half = (n) => Math.trunc(n / 2);

/**
 * [lines] are {text, left, top, right, bottom} in pixels, and optionally {size}: the line's text
 * height without the tails of letters such as g and p, which otherwise make a line look larger.
 * Picks the largest words in the top half
 * of the page, together with the lines right below them in the same size. Codes such as "V0510"
 * have too few letters to win. Returns null when nothing looks like a title.
 */
export function guessTitle(lines, pageHeight, maxLength = 60) {
  const height = (l) => l.bottom - l.top;
  const size = (l) => l.size ?? height(l);
  let best = null;
  let bestScore = -Infinity;
  for (const l of lines) {
    if (l.top < half(pageHeight) && height(l) > 0 && letters(l.text) >= 4) {
      const score = size(l) * Math.min(1, letters(l.text) / 10);
      if (score > bestScore) {
        best = l;
        bestScore = score;
      }
    }
  }
  if (!best) return null;
  const bh = size(best);

  // Lines of one heading: without a gap, in the same size, and starting in the same place.
  const sameHeading = (l) => Math.abs(size(l) - bh) <= Math.trunc(bh / 5) && Math.abs(l.left - best.left) <= bh * 2;

  // The largest line may sit in the middle of a heading, so go up to where the heading starts.
  let first = best;
  for (;;) {
    let above = null;
    for (const l of lines) {
      if (sameHeading(l) && l.top < first.top - half(height(first)) && first.top - l.bottom < bh) {
        if (!above || l.top > above.top) above = l;
      }
    }
    if (!above) break;
    first = above;
  }

  let title = first.text.trim();
  let last = first;
  for (;;) {
    let next = null;
    for (const l of lines) {
      if (sameHeading(l) && l.top > last.top + half(height(last)) && l.top - last.bottom < bh) {
        if (!next || l.top < next.top) next = l;
      }
    }
    if (!next) break;
    const text = next.text.trim();
    if (title.length + 1 + text.length > maxLength) break;
    title += ' ' + text;
    last = next;
  }

  let result = title;
  if (result.length > maxLength) result = beforeLast(result.slice(0, maxLength), ' ');
  result = trimTrailing(result.trim()).trim();
  while (result.includes(' ') && DANGLING.has(afterLast(result, ' ').toLowerCase())) {
    result = trimTrailing(beforeLast(result, ' ').trimEnd()).trimEnd();
  }
  return letters(result) >= 4 ? result : null;
}
