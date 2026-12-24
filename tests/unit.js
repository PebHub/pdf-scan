// Checks of the app's parts, run in a browser by tests/unit.html. Results go to the page and,
// when the test server is listening, to /report.

import { Filter, defaultLevels, levelsTable, histogram, applyTable, orderCorners, pageShape, A4_RATIO } from '../js/levels.js';
import { guessTitle } from '../js/title.js';
import { makePdf, pdfImages, jpegInfo } from '../js/pdf.js';
import { openPdf, drawPage } from '../js/viewpdf.js';
import { Store, MemoryBackend } from '../js/store.js';
import { loadCv, detect, cutOut, prepare, applyFilter } from '../js/images.js';
import { readTitle } from '../js/ocr.js';
import { SyncIndex, DropboxSync, DropboxClient, DropboxAuth, SyncIncomplete, headerJson, dropboxHash } from '../js/dropbox.js';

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

await test('version: the app and its offline copy have the same version', async () => {
  const { APP_VERSION } = await import('../js/config.js');
  const sw = await (await fetch('../sw.js', { cache: 'no-store' })).text();
  same(sw.match(/const VERSION = '([^']+)'/)?.[1], APP_VERSION);
});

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
await test('shape: nearly A4 becomes A4, other shapes stay', () => {
  const near = (a, b) => yes(Math.abs(a[0] - b[0]) < 0.01 && Math.abs(a[1] - b[1]) < 0.01, `${a} vs ${b}`);
  near(pageShape(740, 1000), [1000 / A4_RATIO, 1000]);
  near(pageShape(660, 1000), [1000 / A4_RATIO, 1000]);
  near(pageShape(2000, 1300), [2000, 2000 / A4_RATIO]);
  near(pageShape(300, 1000), [300, 1000]);
  near(pageShape(1000, 1000), [1000, 1000]);
  near(pageShape(856, 540), [856, 540]);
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

const sample = async (name) => new Uint8Array(await (await fetch(`pdfs/${name}.pdf`)).arrayBuffer());
const noPassword = () => { throw new Error('asked for a password'); };

/** Opens a PDF, draws page 1 and returns the share of its pixels that are not light. */
async function inkOf(bytes, askPassword = noPassword) {
  const pdf = await openPdf(bytes, askPassword);
  const canvas = await drawPage(pdf, 1, 400).promise;
  const px = canvas.getContext('2d').getImageData(0, 0, canvas.width, canvas.height).data;
  let ink = 0;
  for (let i = 0; i < px.length; i += 4) if (px[i] + px[i + 1] + px[i + 2] < 600) ink++;
  await pdf.loadingTask.destroy();
  return ink / (px.length / 4);
}

for (const [name, what] of [
  ['bitmap-symbol', 'a JBIG2 scan'], ['ccitt_EndOfBlock_false', 'a fax (CCITT) scan'],
  ['bug_jpx', 'a JPEG 2000 scan'], ['helloworld-bad', 'a damaged file with text'],
]) {
  await test(`other PDFs: ${what} is drawn`, async () => {
    const bytes = await sample(name);
    same(pdfImages(bytes).length, 0, 'own images');
    const ink = await inkOf(bytes);
    yes(ink > 0.0005, `page is blank (${ink})`);
  });
}

await test('other PDFs: a locked file asks again after a wrong password, and can be given up', async () => {
  const asked = [];
  await inkOf(await sample('pr6531_2'), async (wrong) => {
    asked.push(wrong);
    return wrong ? 'asdfasdf' : 'nonsense';
  });
  same(asked, [false, true]);
  same(await openPdf(await sample('pr6531_2'), async () => null), null, 'given up');
});

await test('other PDFs: a picture inside one is not taken for the page', async () => {
  const own = new Uint8Array(await makePdf([await jpegOf(300, 400, '#444')]).arrayBuffer());
  const other = new Uint8Array(own);
  other[7] = 0x35; // %PDF-1.5
  same(pdfImages(own).length, 1);
  same(pdfImages(other).length, 0);
  yes((await inkOf(other)) > 0.9, 'drawn');
});

await test('other PDFs: something that is no PDF is refused', async () => {
  let error = null;
  await openPdf(new TextEncoder().encode('hello'), noPassword).catch((e) => (error = e));
  yes(error, 'no error');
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

// --- Dropbox (the scenarios in SYNC.md; the same in DropboxSyncTest.kt) ---

class MapStorage {
  constructor() { this.m = new Map(); }
  getItem(k) { return this.m.has(k) ? this.m.get(k) : null; }
  setItem(k, v) { this.m.set(k, String(v)); }
  removeItem(k) { this.m.delete(k); }
}

/**
 * Dropbox in memory, as the sync sees it: paths ignore case, uploads make missing folders, and
 * "changes since" lists each changed item as it is now plus the places that were vacated.
 */
class FakeDropbox {
  constructor() { this.items = new Map(); this.n = 0; this.log = []; this.uploads = 0; this.downloads = 0; this.hook = null; this.loseNext = false; }
  byPath(path) { return [...this.items].find(([, it]) => it.path.toLowerCase() === path.toLowerCase())?.[0] ?? null; }
  meta(id) {
    const it = this.items.get(id);
    return { tag: it.folder ? 'folder' : 'file', id, path: it.path, lower: it.path.toLowerCase(), rev: it.rev ?? null, hash: it.hash ?? null, size: it.blob?.size ?? 0, modified: it.modified ?? 0 };
  }
  ensureFolder(path) {
    if (path === '' || this.byPath(path)) return;
    this.ensureFolder(path.slice(0, path.lastIndexOf('/')));
    const id = `id:${++this.n}`;
    this.items.set(id, { path, folder: true });
    this.log.push({ id });
  }
  async listFolder() { return { entries: [...this.items.keys()].map((id) => this.meta(id)), cursor: String(this.log.length) }; }
  async listChanges(cursor) {
    const c = Number(cursor);
    if (!(c <= this.log.length)) return null;
    const ids = new Set(), gone = new Set();
    for (const ev of this.log.slice(c)) ev.id ? ids.add(ev.id) : gone.add(ev.gone);
    const entries = [...gone].filter((g) => !this.byPath(g)).map((g) => ({ tag: 'deleted', id: null, path: g, lower: g }));
    for (const id of ids) if (this.items.has(id)) entries.push(this.meta(id));
    return { entries, cursor: String(this.log.length) };
  }
  async createFolder(path) {
    if (this.byPath(path)) return null;
    this.ensureFolder(path);
    return this.byPath(path);
  }
  async write(path, blob, id = null) {
    this.ensureFolder(path.slice(0, path.lastIndexOf('/')));
    id ??= `id:${++this.n}`;
    const it = { path, folder: false, blob, rev: `r${++this.n}`, hash: await dropboxHash(blob), modified: Date.now() };
    this.items.set(id, it);
    this.log.push({ id });
    return { id, rev: it.rev, hash: it.hash };
  }
  async upload(path, blob) {
    if (this.byPath(path)) return null;
    this.uploads++;
    const meta = await this.write(path, blob);
    await this.hook?.(path);
    if (this.loseNext) { this.loseNext = false; throw new Error('lost'); }
    return meta;
  }
  async download(id) { this.downloads++; return this.items.get(id).blob; }
  async metadata(path) { const id = this.byPath(path); return id ? { id, folder: this.items.get(id).folder } : null; }
  async move(id, to) {
    const it = this.items.get(id);
    if (!it) return 'missing';
    const there = this.byPath(to);
    if (there && there !== id) return 'conflict';
    const from = it.path;
    for (const [k, x] of this.items) {
      if (x.path === from || x.path.startsWith(from + '/')) {
        this.log.push({ gone: x.path.toLowerCase() });
        x.path = to + x.path.slice(from.length);
        this.log.push({ id: k });
      }
    }
    return 'ok';
  }
  async remove(id) {
    const it = this.items.get(id);
    if (!it) return;
    for (const [k, x] of [...this.items]) if (x.path === it.path || x.path.startsWith(it.path + '/')) this.items.delete(k);
    this.log.push({ gone: it.path.toLowerCase() });
  }
  /** As if changed on dropbox.com: a new file, or a new version of one. */
  async put(path, text) { return this.write(path, new Blob([text]), this.byPath(path)); }
  tree() { return [...this.items.values()].map((it) => it.path.slice(1)).sort(); }
  text(path) { return this.items.get(this.byPath(path)).blob.text(); }
}

const pdf = (text = 'x') => new Blob([`%PDF ${text}`], { type: 'application/pdf' });
const treeOf = (store) => store.walk().map((i) => i.path).sort();

async function device(box, { download = false, name = 'iPhone' } = {}) {
  const storage = new MapStorage();
  const store = await Store.open(new MemoryBackend());
  store.index = new SyncIndex(storage);
  const engine = () => new DropboxSync(store, store.index, box, { download, device: name, now: () => new Date(2026, 11, 23) });
  return { storage, store, engine, sync: () => engine().run() };
}

/** A device with folders Bills/2026, and documents top.pdf and Bills/2026/power.pdf. */
async function filled(box, options) {
  const d = await device(box, options);
  await d.store.createFolder('', 'Bills');
  await d.store.createFolder('Bills', '2026');
  await d.store.rename(await d.store.save('', pdf('top'), new Date(2026, 0, 1)), 'top');
  await d.store.rename(await d.store.save('Bills/2026', pdf('power'), new Date(2026, 0, 2)), 'power');
  return d;
}
const initial = ['Bills', 'Bills/2026', 'Bills/2026/power.pdf', 'top.pdf'];

await test('dropbox: uploads the tree once, even after a restart', async () => {
  const box = new FakeDropbox();
  const a = await filled(box);
  same(a.engine().pending(), 4);
  await a.sync();
  same(box.tree(), initial);
  a.store.index = new SyncIndex(a.storage);
  await a.sync();
  same(box.uploads, 2, 'not again');
  same(a.engine().pending(), 0);
});

await test('dropbox: another device gets everything; the iPhone keeps documents in Dropbox until opened', async () => {
  const box = new FakeDropbox();
  const a = await filled(box);
  await a.sync();
  const b = await device(box, { download: true, name: 'Tablet' });
  await b.sync();
  same(treeOf(b.store), initial);
  same(await (await b.store.blob('top.pdf')).text(), '%PDF top');
  const c = await device(box);
  const report = await c.sync();
  same(treeOf(c.store), initial);
  same(report.pulled, 4);
  yes(c.store.items.get('top.pdf').cloud, 'listed only');
  same(await (await c.engine().fetchNow('top.pdf')).text(), '%PDF top');
  yes(!c.store.items.get('top.pdf').cloud, 'now here');
  same(box.uploads, 2, 'nothing uploaded back');
});

await test('dropbox: renames and moves travel both ways without uploading again', async () => {
  const box = new FakeDropbox();
  const a = await filled(box);
  await a.sync();
  const b = await device(box, { download: true });
  await b.sync();
  await a.store.rename('Bills', 'Invoices');
  await a.store.move('top.pdf', 'Invoices/2026');
  await a.sync();
  await b.sync();
  same(treeOf(b.store), ['Invoices', 'Invoices/2026', 'Invoices/2026/power.pdf', 'Invoices/2026/top.pdf']);
  await b.store.rename('Invoices/2026/top.pdf', 'Top');
  await b.sync();
  await a.sync();
  same(treeOf(a.store), ['Invoices', 'Invoices/2026', 'Invoices/2026/Top.pdf', 'Invoices/2026/power.pdf'], 'case-only rename too');
  same(box.uploads, 2);
  same(box.downloads, 2);
});

await test('dropbox: changes made on dropbox.com arrive: new, renamed, new version, deleted', async () => {
  const box = new FakeDropbox();
  const a = await filled(box, { download: true });
  await a.sync();
  await box.put('/Bills/new.pdf', '%PDF new');
  await box.move(box.byPath('/top.pdf'), '/Bills/moved.pdf');
  await box.put('/Bills/2026/power.pdf', '%PDF power v2');
  await box.put('/notes.txt', 'not a PDF');
  const report = await a.sync();
  same(treeOf(a.store), ['Bills', 'Bills/2026', 'Bills/2026/power.pdf', 'Bills/moved.pdf', 'Bills/new.pdf']);
  same(await (await a.store.blob('Bills/2026/power.pdf')).text(), '%PDF power v2');
  same(report.pulled, 3);
  await box.remove(box.byPath('/Bills/new.pdf'));
  await a.sync();
  same(treeOf(a.store), ['Bills', 'Bills/2026', 'Bills/2026/power.pdf', 'Bills/moved.pdf']);
  same(box.tree().includes('notes.txt'), true, 'other files are left alone');
});

await test('dropbox: a folder spelled differently in Dropbox is the same folder here', async () => {
  const box = new FakeDropbox();
  const a = await filled(box, { download: true });
  await box.put('/bills/2026/water.pdf', '%PDF water'); // lower case, as another app might write it
  await a.sync();
  same(treeOf(a.store), ['Bills', 'Bills/2026', 'Bills/2026/power.pdf', 'Bills/2026/water.pdf', 'top.pdf']);
  same(await (await a.store.blob('Bills/2026/water.pdf')).text(), '%PDF water');
});

await test('dropbox: deleted on one device, deleted on the other', async () => {
  const box = new FakeDropbox();
  const a = await filled(box);
  await a.store.rename(await a.store.save('', pdf('more'), new Date(2026, 0, 3)), 'more');
  await a.store.rename(await a.store.save('', pdf('most'), new Date(2026, 0, 4)), 'most');
  await a.sync();
  const b = await device(box, { download: true });
  await b.sync();
  await a.store.delete('top.pdf');
  await a.sync();
  await b.sync();
  same(treeOf(b.store), ['Bills', 'Bills/2026', 'Bills/2026/power.pdf', 'more.pdf', 'most.pdf']);
});

await test('dropbox: deleted there but renamed here: kept and uploaded again', async () => {
  const box = new FakeDropbox();
  const a = await filled(box);
  await a.sync();
  await box.remove(box.byPath('/top.pdf'));
  await a.store.rename('top.pdf', 'keep');
  await a.sync();
  same(treeOf(a.store), ['Bills', 'Bills/2026', 'Bills/2026/power.pdf', 'keep.pdf']);
  same(box.tree(), treeOf(a.store));
});

await test('dropbox: many deletions wait for a decision', async () => {
  for (const deleteHere of [false, true]) {
    const box = new FakeDropbox();
    const a = await device(box, { download: true });
    await a.store.createFolder('', 'Many');
    for (let i = 0; i < 12; i++) await a.store.save('Many', pdf(String(i)), new Date(2026, 0, 1, 0, 0, i));
    await a.store.save('', pdf('alone'), new Date(2026, 0, 2));
    await a.sync();
    await box.remove(box.byPath('/Many'));
    const report = await a.sync();
    same(report.held, 13, 'held, with the folder');
    same(a.engine().held().length, 12);
    same(a.store.list('Many').length, 12, 'still here');
    await a.engine().release(deleteHere);
    await a.sync();
    same(a.store.list('Many').length, deleteHere ? 0 : 12);
    same(box.tree().length, deleteHere ? 1 : 14, deleteHere ? 'gone everywhere' : 'uploaded again');
  }
});

await test('dropbox: same name, different documents: both kept, the newer keeps the name', async () => {
  const box = new FakeDropbox();
  const a = await device(box, { download: true, name: 'Tablet' });
  const b = await device(box, { download: true, name: 'iPhone' });
  await a.store.rename(await a.store.save('', pdf('older'), new Date(2026, 0, 1)), 'Rent');
  await b.store.rename(await b.store.save('', pdf('newer'), new Date(2030, 0, 1)), 'Rent');
  await a.sync();
  const report = await b.sync();
  same(report.conflicts, ['Rent']);
  await a.sync();
  const both = ['Rent (conflict iPhone 2026-12-23).pdf', 'Rent.pdf'];
  same(treeOf(a.store), both);
  same(treeOf(b.store), both);
  same(box.tree(), both);
  same(await box.text('/Rent.pdf'), '%PDF newer');
  same(await (await a.store.blob('Rent.pdf')).text(), '%PDF newer');
});

await test('dropbox: the same document on two devices is linked, not doubled', async () => {
  const box = new FakeDropbox();
  const a = await filled(box);
  await a.sync();
  const b = await filled(box);
  const report = await b.sync();
  same(report.conflicts, []);
  same(box.tree(), initial);
  same(box.uploads, 2);
  same(b.engine().pending(), 0);
});

await test('dropbox: a lost answer makes no duplicate, even if renamed meanwhile', async () => {
  const box = new FakeDropbox();
  const a = await device(box);
  await a.store.save('', pdf(), new Date(2020, 0, 1));
  box.loseNext = true;
  let failed = false;
  try { await a.sync(); } catch { failed = true; }
  yes(failed, 'first run fails');
  await a.store.rename('Scan 2020-01-01 00.00.00.pdf', 'Later');
  await a.sync();
  same(box.tree(), ['Later.pdf']);
  same(treeOf(a.store), ['Later.pdf']);
  same(box.uploads, 1, 'not uploaded again');
});

await test('dropbox: changes made during an upload are applied by the next run', async () => {
  const box = new FakeDropbox();
  const a = await device(box);
  await a.store.createFolder('', 'F');
  const doc = await a.store.save('', pdf(), new Date(2026, 0, 2));
  const gone = await a.store.save('', pdf('x'), new Date(2020, 0, 1));
  box.hook = async (path) => {
    if (path === '/' + doc) await a.store.move(doc, 'F');
    if (path === '/' + gone) await a.store.delete(gone);
  };
  await a.sync();
  box.hook = null;
  same(a.engine().pending(), 1, 'the move');
  await a.sync();
  same(box.tree(), ['F', 'F/' + doc]);
  same(treeOf(a.store), ['F', 'F/' + doc]);
});

await test('dropbox: when Dropbox forgets the cursor, it starts afresh without doubles', async () => {
  const box = new FakeDropbox();
  const a = await filled(box);
  await a.sync();
  a.store.index.setCursor('999999');
  await a.sync();
  same(treeOf(a.store), initial);
  same(box.tree(), initial);
});

await test('dropbox: a new account gets everything; documents only in the old one leave', async () => {
  const box = new FakeDropbox();
  const a = await filled(box);
  await a.sync();
  await box.put('/elsewhere.pdf', '%PDF from another device');
  await a.sync();
  yes(a.store.items.get('elsewhere.pdf').cloud, 'listed');
  a.store.index.clear();
  await a.store.removeCloudOnly();
  const other = new FakeDropbox();
  await new DropboxSync(a.store, a.store.index, other).run();
  same(other.tree(), initial);
});

await test('dropbox: the client sends the right requests', async () => {
  const calls = [];
  let tokens = 0;
  const reply = (status, json) => new Response(JSON.stringify(json), { status, headers: { 'Content-Type': 'application/json' } });
  const fake = async (url, init) => {
    calls.push({ url, ...init });
    if (init.headers.Authorization === 'Bearer T1' && url.endsWith('list_folder')) return reply(401, { error_summary: 'expired_access_token/' });
    if (url.endsWith('list_folder')) return reply(200, { entries: [{ '.tag': 'folder', id: 'id:1', path_display: '/A', path_lower: '/a' }], has_more: true, cursor: 'C' });
    if (url.endsWith('continue') && JSON.parse(init.body).cursor === 'OLD') return reply(409, { error_summary: 'reset/..' });
    if (url.endsWith('/download')) return new Response('%PDF-data', { status: 200 });
    if (url.endsWith('continue')) return reply(200, { entries: [{ '.tag': 'file', id: 'id:2', path_display: '/A/Ä.pdf', path_lower: '/a/ä.pdf' }], has_more: false });
    if (url.endsWith('/upload')) return JSON.parse(init.headers['Dropbox-API-Arg']).mode === 'add' ? reply(409, { error_summary: 'path/conflict/file/..' }) : reply(200, { id: 'id:3' });
    if (url.endsWith('move_v2')) return reply(409, { error_summary: 'from_lookup/not_found/..' });
    if (url.endsWith('create_folder_v2')) return reply(200, { metadata: { id: 'id:4' } });
    if (url.endsWith('delete_v2')) return reply(409, { error_summary: 'path_lookup/not_found/..' });
    if (url.endsWith('get_metadata')) return reply(500, {});
    return reply(400, {});
  };
  const c = new DropboxClient(async (force) => `T${++tokens}`, fake);
  const all = await c.listFolder();
  same(all.entries.map((e) => e.id), ['id:1', 'id:2']);
  same(all.entries[1].path, '/A/Ä.pdf');
  same(all.entries[1].tag, 'file');
  same(calls[1].headers.Authorization, 'Bearer T2', 'new token after 401');
  same(JSON.parse(calls[2].body), { cursor: 'C' });
  same(await c.upload('/Ärger.pdf', new Blob(['%PDF'])), null, 'conflict');
  const up = calls.at(-1);
  same(up.headers['Dropbox-API-Arg'], '{"path":"/\\u00c4rger.pdf","mode":"add","autorename":false,"mute":true}', 'ASCII header');
  same(up.headers['Content-Type'], 'application/octet-stream');
  same(await c.move('id:9', '/B'), 'missing');
  same(await c.createFolder('/B'), 'id:4');
  await c.remove('id:9');
  let err = null;
  try { await c.metadata('/x'); } catch (e) { err = e; }
  yes(err?.isTemporary, 'server error is temporary');
  same(headerJson({ p: 'ü€' }), '{"p":"\\u00fc\\u20ac"}');
  same(await c.listChanges('OLD'), null, 'forgotten cursor');
  same(await (await c.download('id:2')).text(), '%PDF-data');
  const down = calls.at(-1);
  same(down.headers['Dropbox-API-Arg'], '{"path":"id:2"}');
  same(down.headers['Content-Type'], undefined, 'no body type');
});

await test('dropbox: sign-in with PKCE, then refresh', async () => {
  const storage = new MapStorage();
  let went = null;
  const posts = [];
  const fake = async (url, init) => {
    const form = Object.fromEntries(init.body);
    posts.push(form);
    if (form.grant_type === 'authorization_code') return new Response(JSON.stringify({ access_token: 'A1', expires_in: 14400, refresh_token: 'R' }));
    if (form.refresh_token === 'R') return new Response(JSON.stringify({ access_token: 'A2', expires_in: 14400 }));
    return new Response(JSON.stringify({ error: 'invalid_grant' }), { status: 400 });
  };
  const auth = new DropboxAuth({ appKey: 'KEY', storage, redirectUri: 'https://x.test/app/', navigate: (u) => { went = new URL(u); }, fetchFn: fake });
  same(await auth.takeRedirect(''), null, 'nothing');
  await auth.signIn();
  same(went.origin + went.pathname, 'https://www.dropbox.com/oauth2/authorize');
  same(went.searchParams.get('client_id'), 'KEY');
  same(went.searchParams.get('token_access_type'), 'offline');
  same(went.searchParams.get('code_challenge_method'), 'S256');
  const { verifier } = JSON.parse(storage.getItem('pdfscan.dropboxState'));
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier)));
  same(went.searchParams.get('code_challenge'), btoa(String.fromCharCode(...digest)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, ''), 'challenge');
  const state = went.searchParams.get('state');
  same((await auth.takeRedirect(`?code=C&state=forged`)).error, 'state');
  await auth.signIn();
  const s2 = went.searchParams.get('state');
  const now = 1_000_000;
  same(await auth.takeRedirect(`?code=C&state=${s2}`, now), { ok: true, error: null });
  yes(posts[0].code === 'C' && posts[0].client_id === 'KEY' && posts[0].redirect_uri === 'https://x.test/app/' && posts[0].code_verifier.length > 40, 'exchange');
  yes(state !== s2, 'new state each time');
  yes(auth.connected && auth.signedIn, 'connected');
  same(await auth.token(false, now), 'A1');
  same(await auth.token(false, now + 14_400_000), 'A2', 'refreshed');
  auth.write({ ...auth.read(), refresh: 'withdrawn' });
  let err = null;
  try { await auth.token(true, now); } catch (e) { err = e; }
  same(err?.status, 401);
  yes(auth.connected && !auth.signedIn, 'needs sign-in again');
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
  yes(page.height > 1020 && page.height < 1120 && Math.abs(page.height / page.width / A4_RATIO - 1) < 0.02, `size ${page.width}×${page.height}, A4 shape`);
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
  same(defaultLevels(Filter.GRAY), { black: 40, white: 205, gamma: 0.4 });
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
