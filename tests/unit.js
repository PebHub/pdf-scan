// Checks of the app's parts, run in a browser by tests/unit.html. Results go to the page and,
// when the test server is listening, to /report.

import { Filter, defaultLevels, levelsTable, histogram, applyTable, orderCorners } from '../js/levels.js';
import { guessTitle } from '../js/title.js';
import { makePdf, pdfImages, jpegInfo } from '../js/pdf.js';
import { Store, MemoryBackend } from '../js/store.js';
import { loadCv, detect, cutOut, prepare, applyFilter } from '../js/images.js';
import { readTitle } from '../js/ocr.js';
import { DriveIndex, DriveSync, DriveClient, DriveAuth, ROOT_NAME, SCOPE } from '../js/drive.js';

const results = [];
async function test(name, fn) {
  const started = performance.now();
  try {
    await fn();
    results.push({ name, ok: true, ms: Math.round(performance.now() - started) });
  } catch (e) {
    results.push({ name, ok: false, error: String(e?.stack || e) });
  }
}
const same = (actual, expected, what = '') => {
  if (JSON.stringify(actual) !== JSON.stringify(expected)) {
    throw new Error(`${what} expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
  }
};
const yes = (condition, what) => {
  if (!condition) throw new Error(what);
};

// --- Levels (as LevelsTest.kt) ---

await test('levels: neutral changes nothing', () => {
  const t = levelsTable({ black: 0, white: 255, gamma: 1 });
  for (let i = 0; i < 256; i++) same(t[i], i, `at ${i}`);
});
await test('levels: clips below Dark and above Light', () => {
  const t = levelsTable({ black: 40, white: 205, gamma: 1 });
  same([t[0], t[40], t[205], t[255], t[123]], [0, 0, 255, 255, 128]);
});
await test('levels: gamma brightens or darkens the middle', () => {
  yes(levelsTable({ black: 0, white: 255, gamma: 2 })[128] > 170, 'brighter');
  yes(levelsTable({ black: 0, white: 255, gamma: 0.5 })[128] < 70, 'darker');
});
await test('levels: survives Dark above Light', () => {
  const t = levelsTable({ black: 200, white: 100, gamma: 1 });
  same([t[150], t[250]], [0, 255]);
});
await test('levels: counts brightness', () => {
  const c = histogram(new Uint8ClampedArray([0, 0, 0, 255, 255, 255, 255, 255, 255, 255, 255, 255, 128, 128, 128, 255]));
  same([c[0], c[255], c[128]], [1, 2, 1]);
});
await test('levels: applies a table to each channel and keeps alpha', () => {
  const table = new Uint8ClampedArray(256).map((_, i) => 255 - i);
  const out = new Uint8ClampedArray(4);
  applyTable(new Uint8ClampedArray([0x10, 0x20, 0x30, 0x80]), table, out);
  same([...out], [0xef, 0xdf, 0xcf, 0x80]);
});
await test('corners: ordered from top-left, clockwise', () => {
  const expected = [10, 10, 90, 12, 95, 80, 5, 85];
  same(orderCorners([95, 80, 10, 10, 5, 85, 90, 12]), expected);
  same(orderCorners(expected), expected);
});

// --- Titles (as TitleGuessTest.kt) ---

const line = (text, left, top, height) => ({ text, left, top, right: left + Math.trunc((text.length * height) / 2), bottom: top + height });
const form = [
  line('Versicherungsnummer', 180, 120, 16),
  line('Bescheinigung für Zwecke', 180, 300, 26),
  line('der gesetzlichen Rentenversicherung', 181, 334, 27),
  line('über Zeiten des Schulbesuchs, Fachschulbesuchs,', 180, 368, 26),
  line('V0510', 1230, 340, 60),
  line('- auszustellen durch Schule, Fachschule -', 182, 460, 20),
  line('Bei Zeiten des Schulbesuchs dem Träger der Krankenversicherung', 180, 520, 21),
  line('Angaben zur Person', 250, 750, 22),
];
await test('title: takes the title, not the code', () =>
  same(guessTitle(form, 2480), 'Bescheinigung für Zwecke der gesetzlichen Rentenversicherung'));
await test('title: stops before the limit', () => same(guessTitle(form, 2480, 40), 'Bescheinigung für Zwecke'));
await test('title: shortens a long line at a word', () =>
  same(guessTitle([line('Rechnung über die Lieferung von Büromaterial im Dezember 2026', 100, 100, 30)], 2000, 30), 'Rechnung über die Lieferung'));
await test('title: ignores the lower half and codes', () => {
  same(guessTitle([line('Unterschrift', 100, 1500, 40), line('4711', 100, 100, 80)], 2000), null);
  same(guessTitle([], 2000), null);
});
await test('title: drops dangling words', () => {
  same(guessTitle([line('Bei Fachschulbesuch, Fachhochschulbesuch oder', 100, 100, 30)], 2000), 'Bei Fachschulbesuch, Fachhochschulbesuch');
  same(guessTitle([line('Terms and conditions of the', 100, 100, 30)], 2000), 'Terms and conditions');
});
await test('title: joins heading lines of one size, whatever their letters', () => {
  // Tesseract's box for "Mietvertrag für" includes the tail of the g; its size doesn't.
  const lines = [
    { text: 'Mietvertrag für', left: 94, top: 133, right: 539, bottom: 194, size: 61 },
    { text: 'Wohnräume', left: 90, top: 214, right: 456, bottom: 261, size: 59.7 },
    { text: 'Zwischen dem Vermieter und dem Mieter wird folgender Vertrag geschlossen.', left: 90, top: 361, right: 982, bottom: 385, size: 24 },
  ];
  same(guessTitle(lines, 1414), 'Mietvertrag für Wohnräume');
});
await test('title: drops trailing punctuation', () => same(guessTitle([line('Mietvertrag:', 100, 100, 40)], 2000), 'Mietvertrag'));

// --- PDF ---

async function jpegOf(width, height, color) {
  const c = document.createElement('canvas');
  c.width = width;
  c.height = height;
  const ctx = c.getContext('2d');
  ctx.fillStyle = color;
  ctx.fillRect(0, 0, width, height);
  const blob = await new Promise((r) => c.toBlob(r, 'image/jpeg', 0.8));
  return new Uint8Array(await blob.arrayBuffer());
}

await test('pdf: valid structure, pages in order, readable again', async () => {
  const a = await jpegOf(300, 400, '#fff');
  const b = await jpegOf(500, 200, '#888');
  same(jpegInfo(a), { width: 300, height: 400, components: 3 });
  const pdf = new Uint8Array(await makePdf([a, b]).arrayBuffer());
  const text = new TextDecoder('windows-1252').decode(pdf);
  yes(text.startsWith('%PDF-1.4\n'), 'header');
  yes(text.endsWith('%%EOF\n'), 'end');
  const startxref = Number(text.match(/startxref\n(\d+)\n%%EOF\n$/)[1]);
  yes(text.startsWith('xref\n', startxref), 'startxref points at the table');
  const offsets = [...text.slice(startxref).matchAll(/^(\d{10}) 00000 n $/gm)].map((m) => Number(m[1]));
  same(offsets.length, 8, 'objects: catalog, page tree, 3 per page');
  offsets.forEach((o, i) => yes(text.startsWith(`${i + 1} 0 obj\n`, o), `object ${i + 1} at its offset`));
  yes(text.includes('/MediaBox [0 0 631.50 842.00]'), 'portrait page as tall as A4');
  yes(text.includes('/MediaBox [0 0 842.00 336.80]'), 'landscape page as wide as A4');
  const images = pdfImages(pdf);
  same(images.length, 2, 'images');
  same([...new Uint8Array(await images[1].arrayBuffer())].slice(0, 50), [...b].slice(0, 50), 'second page');
  same(images[1].size, b.length, 'second page size');
});

// --- Store (as the store checks in DriveSyncTest.kt) ---

await test('store: names, folders, moves and deletes', async () => {
  const store = await Store.open(new MemoryBackend());
  const pdf = new Blob(['%PDF'], { type: 'application/pdf' });
  const first = await store.save('', pdf, new Date(2026, 11, 22, 9, 5, 7));
  same(first, 'Scan 2026-12-22 09.05.07.pdf');
  same(await store.save('', pdf, new Date(2026, 11, 22, 9, 5, 7)), 'Scan 2026-12-22 09.05.07 (2).pdf');
  same(await store.createFolder('', 'Bills'), 'Bills');
  same(await store.createFolder('', 'Bills'), null, 'taken');
  same(await store.createFolder('', '..'), null, 'dots');
  same(await store.createFolder('Bills', '2026'), 'Bills/2026');
  same(await store.createFolder('Nowhere', 'x'), null, 'missing parent');

  const rent = await store.rename(first, ' Rent: May ');
  same(rent, 'Rent_ May.pdf', 'cleaned');
  same(store.freeName('', 'Rent_ May'), 'Rent_ May 2');
  same(store.freeName('', 'Rent_ May', 'Rent_ May.pdf'), 'Rent_ May', 'own name is free');
  same(await store.rename('Scan 2026-12-22 09.05.07 (2).pdf', 'Rent_ May'), null, 'taken');

  same(await store.move(rent, 'Bills/2026'), 'Bills/2026/Rent_ May.pdf');
  const other = await store.rename('Scan 2026-12-22 09.05.07 (2).pdf', 'Rent_ May');
  same(await store.move(other, 'Bills/2026'), 'Bills/2026/Rent_ May 2.pdf', 'numbered');
  same(await store.move('Bills', 'Bills/2026'), null, 'into itself');

  same(await store.rename('Bills', 'Paid'), 'Paid');
  same(store.list('Paid/2026').map((i) => i.path).sort(), ['Paid/2026/Rent_ May 2.pdf', 'Paid/2026/Rent_ May.pdf'], 'moved along');
  same(store.list('').map((i) => i.path), ['Paid'], 'top level');
  yes((await store.blob('Paid/2026/Rent_ May.pdf')) !== null, 'contents moved along');

  await store.createFolder('', 'Archive');
  same(store.list('').map((i) => i.path), ['Archive', 'Paid'], 'folders by name');
  same(await store.delete('Paid'), true);
  same([...store.items.keys()], ['Archive'], 'deleted with contents');
});

// --- Google Drive ---

class MapStorage {
  constructor() { this.m = new Map(); }
  getItem(k) { return this.m.has(k) ? this.m.get(k) : null; }
  setItem(k, v) { this.m.set(k, String(v)); }
  removeItem(k) { this.m.delete(k); }
}

/** Drive in memory. [loseNext] creates the item but fails as if the answer got lost. */
class FakeDrive {
  constructor() { this.files = new Map(); this.n = 0; this.uploads = 0; this.loseNext = false; this.hook = null; }
  async newId() { return `id${++this.n}`; }
  async get(id) { const f = this.files.get(id); return f ? { name: f.name, parent: f.parent, trashed: f.trashed } : null; }
  async create(id, name, parent, blob) {
    if (this.files.has(id)) return false;
    if (blob) this.uploads++;
    this.files.set(id, { name, parent, trashed: false, folder: !blob, size: blob?.size ?? 0 });
    await this.hook?.(name);
    if (this.loseNext) { this.loseNext = false; throw new Error('lost'); }
    return true;
  }
  async update(id, name, oldParent, newParent) {
    const f = this.files.get(id); if (!f) return false;
    f.name = name; if (oldParent !== newParent) f.parent = newParent; return true;
  }
  async trash(id) { const f = this.files.get(id); if (f) f.trashed = true; }
  /** Live paths below the top folder, like the store's. */
  tree() {
    const root = [...this.files].find(([, f]) => f.parent === null && !f.trashed)?.[0];
    const pathOf = (id) => { const f = this.files.get(id); if (f.trashed) return null; if (id === root) return ''; if (!f.parent) return null; const p = pathOf(f.parent); return p === null ? null : (p ? `${p}/${f.name}` : f.name); };
    return [...this.files.keys()].map(pathOf).filter((p) => p).sort();
  }
}

async function syncSetup() {
  const storage = new MapStorage();
  const store = await Store.open(new MemoryBackend());
  store.index = new DriveIndex(storage);
  const drive = new FakeDrive();
  const sync = () => new DriveSync(store, store.index, drive).run();
  const pdf = (text = 'x') => new Blob([`%PDF ${text}`], { type: 'application/pdf' });
  return { storage, store, drive, sync, pdf };
}
const localTree = (store) => store.walk().map((i) => i.path).sort();

await test('drive: mirrors the tree once, even after a restart', async () => {
  const { storage, store, drive, sync, pdf } = await syncSetup();
  await store.createFolder('', 'Bills');
  const doc = await store.save('Bills', pdf());
  await sync();
  same(drive.tree(), localTree(store));
  same(drive.files.get(store.index.entry('').id).name, ROOT_NAME);
  same(drive.uploads, 1);
  // A new start reads the index back.
  store.index = new DriveIndex(storage);
  await sync();
  same(drive.uploads, 1, 'not again');
  same(new DriveSync(store, store.index, drive).pending(), 0);
  yes(doc.startsWith('Bills/'), 'saved in folder');
});

await test('drive: rename and move do not upload again', async () => {
  const { store, drive, sync, pdf } = await syncSetup();
  await store.createFolder('', 'A'); await store.createFolder('', 'B');
  const doc = await store.save('A', pdf());
  await sync();
  const renamed = await store.rename(doc, 'Rent');
  await store.move(renamed, 'B');
  await store.rename('A', 'Old');
  same(new DriveSync(store, store.index, drive).pending(), 2, 'pending');
  await sync();
  same(drive.tree(), ['B', 'B/Rent.pdf', 'Old']);
  same(drive.uploads, 1);
});

await test('drive: a deleted folder is trashed, with documents moved into it before syncing', async () => {
  const { store, drive, sync, pdf } = await syncSetup();
  await store.createFolder('', 'Keep'); await store.createFolder('', 'Gone');
  const doc = await store.save('Keep', pdf());
  await sync();
  await store.move(doc, 'Gone');
  await store.delete('Gone');
  await sync();
  same(drive.tree(), ['Keep']);
  same(store.index.trash.size, 0, 'trash done');
});

await test('drive: a name reused after deleting is a new document', async () => {
  const { store, drive, sync, pdf } = await syncSetup();
  const a = await store.rename(await store.save('', pdf('a')), 'Doc');
  await sync();
  await store.delete(a);
  await store.rename(await store.save('', pdf('bb')), 'Doc');
  await sync();
  same(drive.tree(), ['Doc.pdf']);
  same(drive.uploads, 2);
  same([...drive.files.values()].filter((f) => f.name === 'Doc.pdf' && !f.trashed)[0].size, 7, 'new contents');
});

await test('drive: a lost answer makes no duplicate, even if renamed meanwhile', async () => {
  const { store, drive, sync, pdf } = await syncSetup();
  const doc = await store.save('', pdf());
  await sync();
  await store.save('', pdf(), new Date(2020, 0, 1));
  drive.loseNext = true;
  let failed = false;
  try { await sync(); } catch { failed = true; }
  yes(failed, 'first run fails');
  await store.rename('Scan 2020-01-01 00.00.00.pdf', 'Later');
  await sync();
  same(drive.tree(), [doc, 'Later.pdf'].sort());
  same(drive.uploads, 2);
});

await test('drive: changes made during an upload are applied by the next run', async () => {
  const { store, drive, sync, pdf } = await syncSetup();
  await store.createFolder('', 'F');
  const doc = await store.save('', pdf());
  let moved = null;
  drive.hook = async (name) => { if (name.endsWith('.pdf') && !moved) moved = await store.move(doc, 'F'); };
  await sync();
  drive.hook = null;
  await sync();
  same(drive.tree(), ['F', 'F/' + doc]);
  same(drive.uploads, 1);
});

await test('drive: a folder trashed in Drive is made again', async () => {
  const { store, drive, sync, pdf } = await syncSetup();
  await store.createFolder('', 'F');
  await store.save('F', pdf());
  await sync();
  drive.files.get(store.index.entry('F').id).trashed = true;
  await sync();
  same(drive.tree(), localTree(store));
});

await test('drive: the client sends the right requests', async () => {
  const calls = [];
  const fake = async (url, init) => {
    calls.push({ url, method: init.method, auth: init.headers.Authorization, type: init.headers['Content-Type'], body: init.body });
    const reply = (status, json) => new Response(json ? JSON.stringify(json) : '', { status });
    if (url.includes('generateIds')) return reply(200, { ids: ['N1'] });
    if (url.includes('/upload/')) return calls.filter((c) => c.url.includes('/upload/')).length > 1 ? reply(409, { error: { message: 'exists' } }) : reply(200, { id: 'N1' });
    if (url.includes('/F404')) return reply(404, { error: { message: 'gone' } });
    if (url.includes('/F500')) return reply(503, { error: { message: 'busy', errors: [{ reason: 'backendError' }] } });
    if (init.method === 'GET') return reply(200, { name: 'n', parents: ['P'], trashed: false });
    return reply(200, { id: 'x' });
  };
  const c = new DriveClient('TOKEN', fake);
  same(await c.newId(), 'N1');
  same(calls[0].auth, 'Bearer TOKEN');
  same(await c.create('N1', 'Doc.pdf', 'P', new Blob(['%PDF-1'])), true, 'upload');
  const up = calls[1];
  yes(up.url.includes('uploadType=multipart') && up.type.startsWith('multipart/related; boundary='), 'multipart');
  const text = await up.body.text();
  yes(text.includes('"id":"N1"') && text.includes('"parents":["P"]') && text.includes('application/pdf') && text.includes('%PDF-1'), 'body');
  same(await c.create('N1', 'Doc.pdf', 'P', new Blob(['%PDF-1'])), false, '409 = exists');
  same(await c.create('D1', 'Folder', null, null), true, 'folder');
  same(JSON.parse(calls[3].body).mimeType, 'application/vnd.google-apps.folder');
  same(await c.get('F404'), null);
  same(await c.get('X'), { name: 'n', parent: 'P', trashed: false });
  same(await c.update('X', 'New', 'P', 'Q'), true);
  yes(calls.at(-1).url.includes('addParents=Q') && calls.at(-1).url.includes('removeParents=P'), 'move');
  same(await c.update('F404', 'New', 'P', 'P'), false);
  let err = null;
  try { await c.get('F500'); } catch (e) { err = e; }
  yes(err && err.status === 503 && err.isTemporary, 'temporary error');
  const offline = new DriveClient('T', async () => { throw new TypeError('Failed to fetch'); });
  err = null;
  try { await offline.newId(); } catch (e) { err = e; }
  yes(err && err.status === 0 && err.isTemporary, 'offline');
});

await test('drive: sign-in checks Google’s answer', async () => {
  const storage = new MapStorage();
  let went = null;
  const auth = new DriveAuth({ clientId: 'CID', storage, redirectUri: 'https://x.test/app/', navigate: (u) => { went = new URL(u); } });
  same(auth.takeRedirect(''), null, 'nothing');
  auth.signIn();
  same(went.origin + went.pathname, 'https://accounts.google.com/o/oauth2/v2/auth');
  same(went.searchParams.get('client_id'), 'CID');
  same(went.searchParams.get('redirect_uri'), 'https://x.test/app/');
  same(went.searchParams.get('response_type'), 'token');
  same(went.searchParams.get('scope'), SCOPE);
  same(went.searchParams.get('prompt'), null);
  const state = went.searchParams.get('state');
  same(auth.takeRedirect(`#state=wrong&access_token=A&scope=${encodeURIComponent(SCOPE)}`).error, 'state', 'forged');
  auth.signIn();
  const s2 = went.searchParams.get('state');
  yes(s2 !== state && s2.length === 32, 'new state');
  const now = 1_000_000;
  same(auth.takeRedirect(`#state=${s2}&access_token=A&expires_in=3599&scope=${encodeURIComponent(SCOPE)}`, now), { ok: true, silent: false, error: null });
  same(auth.token(now), 'A');
  same(auth.token(now + 3_600_000), null, 'runs out');
  yes(auth.connected, 'connected');
  auth.signIn(true);
  same(went.searchParams.get('prompt'), 'none');
  same(auth.takeRedirect(`#state=${went.searchParams.get('state')}&error=interaction_required`), { ok: false, silent: true, error: 'interaction_required' });
});

// --- Image processing ---

/** A photo of a page on a dark, slightly uneven table, with known corners. */
function photoOfPage(width, height, corners, { title = null, light = true } = {}) {
  const c = document.createElement('canvas');
  c.width = width;
  c.height = height;
  const ctx = c.getContext('2d');
  const table = ctx.createLinearGradient(0, 0, width, height);
  table.addColorStop(0, '#3a3330');
  table.addColorStop(1, '#241f1c');
  ctx.fillStyle = table;
  ctx.fillRect(0, 0, width, height);
  // The page, as an affine-mapped sheet: good enough for the test, as the corners are known.
  const [x0, y0, x1, y1, x2, y2, x3, y3] = corners;
  ctx.beginPath();
  ctx.moveTo(x0, y0);
  ctx.lineTo(x1, y1);
  ctx.lineTo(x2, y2);
  ctx.lineTo(x3, y3);
  ctx.closePath();
  const paper = ctx.createLinearGradient(x0, y0, x2, y2);
  paper.addColorStop(0, light ? '#f4f2ee' : '#d8d5d0');
  paper.addColorStop(1, light ? '#cfccc6' : '#9a9690'); // a shadow across the page
  ctx.fillStyle = paper;
  ctx.fill();
  ctx.save();
  ctx.clip();
  ctx.setTransform((x1 - x0) / 1000, (y1 - y0) / 1000, (x3 - x0) / 1414, (y3 - y0) / 1414, x0, y0);
  ctx.fillStyle = '#1b1b1b';
  if (title) {
    ctx.font = 'bold 54px Arial';
    title.forEach((t, i) => ctx.fillText(t, 90, 170 + i * 66));
  }
  ctx.font = '22px Arial';
  for (let i = 0; i < 26; i++) ctx.fillText('Lorem ipsum dolor sit amet, consectetur adipiscing elit sed do.', 90, 380 + i * 38);
  ctx.restore();
  return c;
}

const imageDataOf = (canvas) => canvas.getContext('2d').getImageData(0, 0, canvas.width, canvas.height);
const truth = [210, 90, 1010, 130, 960, 1180, 170, 1130];

await test('opencv: loads', async () => {
  await loadCv();
});

await test('opencv: finds the page within a few pixels', () => {
  const found = detect(imageDataOf(photoOfPage(1200, 1300, truth)));
  yes(found, 'no page found');
  const error = Math.max(...found.map((v, i) => Math.abs(v - truth[i])));
  yes(error < 8, `corners off by ${error.toFixed(1)} px: ${found.map((v) => v.toFixed(0))}`);
});

let page = null;
await test('opencv: cuts out a straight page and removes the table at its edges', () => {
  // Corners a little outside the page, as a hurried outline would be.
  const generous = [200, 80, 1022, 120, 972, 1192, 158, 1142];
  page = cutOut(imageDataOf(photoOfPage(1200, 1300, truth)), generous);
  yes(page.width > 780 && page.width < 880 && page.height > 1020 && page.height < 1120, `size ${page.width}×${page.height}`);
  const gray = applyFilter(page, Filter.GRAY);
  // No dark pixels left in the outer 2% on any side.
  const band = Math.round(page.width * 0.02);
  let dark = 0;
  let total = 0;
  for (let y = 0; y < page.height; y++) {
    for (let x = 0; x < page.width; x++) {
      if (x < band || y < band || x >= page.width - band || y >= page.height - band) {
        total++;
        if (gray.data[(y * page.width + x) * 4] < 100) dark++;
      }
    }
  }
  yes(dark / total < 0.002, `${(100 * dark / total).toFixed(2)}% dark pixels along the edges`);
});

await test('filters: grey evens out the shadow, black & white is clean', () => {
  const gray = applyFilter(page, Filter.GRAY);
  const bw = applyFilter(page, Filter.BW);
  const at = (img, fx, fy) => img.data[(Math.round(fy * img.height) * img.width + Math.round(fx * img.width)) * 4];
  // Paper in the light and in the shadowed corner, away from the text.
  yes(at(gray, 0.95, 0.05) > 235 && at(gray, 0.95, 0.97) > 235, `grey paper ${at(gray, 0.95, 0.05)} / ${at(gray, 0.95, 0.97)}`);
  let middle = 0;
  for (let i = 0; i < bw.data.length; i += 4) if (bw.data[i] > 10 && bw.data[i] < 245) middle++;
  yes(middle / (bw.data.length / 4) < 0.03, `${(100 * middle / (bw.data.length / 4)).toFixed(1)}% grey pixels in black & white`);
  let white = 0;
  for (let i = 0; i < bw.data.length; i += 4) if (bw.data[i] >= 245) white++;
  yes(white / (bw.data.length / 4) > 0.85, 'mostly white paper');
});

await test('filters: the live preview matches the saved page', () => {
  for (const [filter, levels] of [[Filter.GRAY, { black: 60, white: 190, gamma: 1.4 }], [Filter.COLOR, { black: 20, white: 230, gamma: 0.8 }]]) {
    const saved = applyFilter(page, filter, levels);
    const ready = prepare(page, filter);
    const live = new Uint8ClampedArray(ready.data.length);
    applyTable(ready.data, levelsTable(levels), live);
    let differ = 0;
    for (let i = 0; i < live.length; i++) if (live[i] !== saved.data[i]) differ++;
    same(differ, 0, `${filter}: differing values`);
  }
  same(defaultLevels(Filter.GRAY), { black: 40, white: 205, gamma: 1 });
});

// --- Text recognition ---

await test('ocr: reads the title of a scanned page', async () => {
  const photo = photoOfPage(1400, 1500, [100, 60, 1300, 60, 1300, 1450, 100, 1450], {
    title: ['Bescheinigung für Zwecke der', 'gesetzlichen Rentenversicherung'],
  });
  const straight = cutOut(imageDataOf(photo), [100, 60, 1300, 60, 1300, 1450, 100, 1450]);
  const c = document.createElement('canvas');
  c.width = straight.width;
  c.height = straight.height;
  c.getContext('2d').putImageData(straight, 0, 0);
  const title = await readTitle(c, 120000);
  same(title, 'Bescheinigung für Zwecke der gesetzlichen Rentenversicherung');
});

// --- Report ---

const failed = results.filter((r) => !r.ok);
document.title = failed.length ? `FAIL ${failed.length}` : `PASS ${results.length}`;
document.getElementById('out').textContent = results
  .map((r) => (r.ok ? `ok    ${r.name} (${r.ms} ms)` : `FAIL  ${r.name}\n      ${r.error}`))
  .join('\n');
fetch('/report', { method: 'POST', body: JSON.stringify({ suite: 'unit', results }) }).catch(() => {});
