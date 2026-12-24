// Drives the real app in a frame, as a user would: scan with the (fake) camera, adjust, review,
// save, name and file. Needs the test server and a browser with a fake camera.

import { pdfImages, jpegInfo } from '../js/pdf.js';

const frame = document.getElementById('app');
const results = [];
const notes = [];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const doc = () => frame.contentDocument;
const $ = (selector) => doc().querySelector(selector);
const $$ = (selector) => [...doc().querySelectorAll(selector)];
const button = (text, scope = '') => $$(`${scope} button`).find((b) => b.textContent.trim() === text);

async function waitFor(check, what, ms = 30000) {
  const end = Date.now() + ms;
  for (;;) {
    const value = check();
    if (value) return value;
    if (Date.now() > end) throw new Error(`Timed out waiting for ${what}`);
    await sleep(100);
  }
}

async function step(name, fn) {
  const started = performance.now();
  try {
    await fn();
    results.push({ name, ok: true, ms: Math.round(performance.now() - started) });
    return true;
  } catch (e) {
    results.push({ name, ok: false, error: String(e?.stack || e) });
    return false;
  }
}

/** Asks the test runner for a screenshot, when it offers them. */
async function shot(name) {
  await sleep(300);
  await fetch(`/shot?name=${encodeURIComponent(name)}`, { method: 'POST', body: '' }).catch(() => {});
}

function type(input, text) {
  input.focus();
  input.value = text;
  input.dispatchEvent(new Event('input', { bubbles: true }));
}

async function run() {
  await new Promise((r) => {
    frame.onload = r;
    frame.src = '../index.html';
  });

  if (!(await step('the list opens', async () => {
    await waitFor(() => $('.list-footer button'), 'the Scan button');
    await shot('1-list');
  }))) return;

  if (!(await step('the camera starts and outlines the page', async () => {
    $('.list-footer button').click();
    const video = await waitFor(() => $('video')?.videoWidth && $('video'), 'the camera picture');
    notes.push(`camera picture ${video.videoWidth} × ${video.videoHeight}`);
    // The outline is drawn once image processing has loaded and found the page.
    await waitFor(() => {
      const overlay = $('.outline');
      if (!overlay?.width) return false;
      const px = overlay.getContext('2d').getImageData(overlay.width / 2, overlay.height / 2, 1, 1).data;
      return px[3] > 0;
    }, 'the live outline', 60000);
    await shot('2-camera');
  }))) return;

  if (!(await step('a photo opens with its corners found', async () => {
    $('.shutter').click();
    await waitFor(() => $('.modal.corners'), 'the corners screen');
    await sleep(500);
    await shot('3-corners');
  }))) return;

  if (!(await step('“Use page” adds a page', async () => {
    button('Use page', '.corners-bar').click();
    await waitFor(() => $('.done-button')?.textContent === 'Done · 1 page', 'one page', 60000);
  }))) return;

  if (!(await step('review: Grey by default, with histogram and pictures', async () => {
    $('.done-button').click();
    await waitFor(() => $('.chip.selected')?.textContent === 'Grey', 'Grey selected');
    await waitFor(() => $('.picture.thumb:not(.loading)'), 'the page picture', 60000);
    if (!$('.histogram')) throw new Error('no histogram');
    if ($$('.slider-row').length !== 3) throw new Error('not three sliders');
    if (getComputedStyle(button('Reset')).display !== 'none') throw new Error('Reset shown at the starting values');
    await shot('4-review');
  }))) return;

  await step('sliders change the picture at once', async () => {
    const canvas = $('.picture.thumb canvas');
    const before = canvas.getContext('2d').getImageData(0, 0, canvas.width, canvas.height).data;
    const dark = $$('.slider-row input')[0];
    dark.value = '120';
    dark.dispatchEvent(new Event('input', { bubbles: true }));
    await waitFor(() => $('.slider-value')?.textContent === '120', 'the value shown');
    await sleep(100); // one frame
    const after = canvas.getContext('2d').getImageData(0, 0, canvas.width, canvas.height).data;
    let darker = 0;
    for (let i = 0; i < after.length; i += 4) if (after[i] < before[i]) darker++;
    if (darker < 100) throw new Error(`only ${darker} pixels got darker`);
    if (getComputedStyle(button('Reset')).display === 'none') throw new Error('no Reset button');
    await shot('5-slider');
    button('Reset').click();
    await waitFor(() => $('.slider-value')?.textContent === '40', 'reset to 40');
  });

  await step('a page opens large and back', async () => {
    $('.tile-picture').click();
    await waitFor(() => $('.picture.large:not(.loading)'), 'the large picture', 60000);
    await shot('6-large');
    button('All pages').click();
    await waitFor(() => $('.grid'), 'the grid');
  });

  let suggested = null;
  if (!(await step('Save PDF reads the title and suggests it as the name', async () => {
    button('Save PDF', '.review-footer').click();
    const input = await waitFor(() => $('.dialog-box input'), 'the name dialog', 180000);
    suggested = input.value;
    notes.push(`suggested name: “${suggested}”`);
    await shot('7-name');
    if (suggested !== 'Mietvertrag für Wohnräume') throw new Error(`suggested “${suggested}”`);
  }))) return;

  let folderOk = false;
  if (!(await step('the folder step: a new folder opens at once, OK files it there', async () => {
    $('.dialog-box button[type=submit]').click();
    await waitFor(() => $('.picker'), 'the folder picker');
    button('New folder', '.picker').click();
    const input = await waitFor(() => $$('.dialog-box input')[0], 'the folder name');
    type(input, 'Verträge');
    $$('.dialog-box button[type=submit]')[0].click();
    await waitFor(() => $('.picker .crumbs')?.textContent === 'Top level › Verträge', 'the new folder opened');
    await shot('8-folder');
    button('OK', '.picker').click();
    const toast = await waitFor(() => $('.toast'), 'the message');
    if (toast.textContent !== `Saved as “${suggested}”`) throw new Error(`message “${toast.textContent}”`);
    if ($('.bar-title h1')?.textContent !== 'Verträge') throw new Error('not showing the folder');
    if (!$$('.row-name').some((n) => n.textContent === suggested)) throw new Error('document not listed');
    folderOk = true;
    await shot('9-filed');
  }))) return;

  if (folderOk) {
    await step('the saved PDF holds the straightened page', async () => {
      const db = await new Promise((resolve, reject) => {
        const r = frame.contentWindow.indexedDB.open('pdfscan', 1);
        r.onsuccess = () => resolve(r.result);
        r.onerror = () => reject(r.error);
      });
      const record = await new Promise((resolve) => {
        const r = db.transaction('items').objectStore('items').get(`Verträge/${suggested}.pdf`);
        r.onsuccess = () => resolve(r.result);
      });
      if (!record?.blob) throw new Error('not stored');
      const images = pdfImages(new Uint8Array(await record.blob.arrayBuffer()));
      if (images.length !== 1) throw new Error(`${images.length} pages`);
      const info = jpegInfo(new Uint8Array(await images[0].arrayBuffer()));
      notes.push(`page ${info.width} × ${info.height}, ${info.components === 3 ? 'RGB' : info.components} JPEG, PDF ${Math.round(record.blob.size / 1024)} KB`);
      const ratio = info.height / info.width;
      if (ratio < 1.15 || ratio > 1.45) throw new Error(`page shape ${ratio.toFixed(2)}`);
      db.close();
    });

    await step('the document opens in the viewer', async () => {
      $$('.row-main').find((r) => r.textContent.includes(suggested)).click();
      const img = await waitFor(() => $('.pages img'), 'the page');
      await waitFor(() => img.complete && img.naturalWidth > 0, 'the page to show');
      await shot('10-viewer');
      $('.bar .icon-button').click();
    });

    await step('a PDF from another program opens, and pages appear when scrolled to', async () => {
      const blob = await (await fetch('pdfs/other.pdf')).blob();
      await waitFor(() => $('.row-main'), 'the list');
      // The app keeps the contents in the database only, so swapping them there is enough.
      const db = await new Promise((resolve) => {
        const r = frame.contentWindow.indexedDB.open('pdfscan', 1);
        r.onsuccess = () => resolve(r.result);
      });
      const items = () => db.transaction('items', 'readwrite').objectStore('items');
      const done = (r) => new Promise((resolve, reject) => {
        r.onsuccess = () => resolve(r.result);
        r.onerror = () => reject(r.error);
      });
      const record = await done(items().get(`Verträge/${suggested}.pdf`));
      await done(items().put({ ...record, blob }));
      $$('.row-main').find((r) => r.textContent.includes(suggested)).click();
      await waitFor(() => $('.pdf-page canvas'), 'the first page');
      await shot('10b-other');
      const pages = $$('.pdf-page');
      notes.push(`other PDF: ${pages.length} pages, ${$$('.pdf-page canvas').length} drawn at first`);
      if (pages.at(-1).querySelector('canvas')) throw new Error('all pages drawn at once');
      pages.at(-1).scrollIntoView();
      await waitFor(() => pages.at(-1).querySelector('canvas'), 'the last page');
      await waitFor(() => !pages[0].querySelector('canvas'), 'the first page freed');
      await shot('10c-other-last');
      $('.bar .icon-button').click();
      await done(items().put(record));
      db.close();
    });

    await step('Rename and Move work from the ⋯ menu', async () => {
      await waitFor(() => $('.row .icon-button'), 'the list');
      $('.row .icon-button').click();
      await waitFor(() => $('.sheet-box'), 'the menu');
      await shot('11-menu');
      button('Rename', '.sheet-box').click();
      const input = await waitFor(() => $('.dialog-box input'), 'the rename dialog');
      type(input, 'Mietvertrag 2026');
      $('.dialog-box button[type=submit]').click();
      await waitFor(() => $$('.row-name').some((n) => n.textContent === 'Mietvertrag 2026'), 'the new name');
      $('.row .icon-button').click();
      await waitFor(() => $('.sheet-box'), 'the menu');
      button('Move', '.sheet-box').click();
      await waitFor(() => $('.picker'), 'the picker');
      $('.pick.up').click();
      await waitFor(() => $('.picker .crumbs')?.textContent === 'Top level', 'top level');
      button('Move here', '.picker').click();
      await waitFor(() => $('.bar-title h1')?.textContent === 'Verträge' && !$$('.row-name').length, 'the folder empty');
      $('.bar .icon-button').click();
      await waitFor(() => $$('.row-name').map((n) => n.textContent).join('|') === 'Verträge|Mietvertrag 2026', 'both at the top level');
    });
  }
}

try {
  await run();
} catch (e) {
  results.push({ name: 'the test itself', ok: false, error: String(e?.stack || e) });
}
await fetch('/report', { method: 'POST', body: JSON.stringify({ suite: 'e2e', results, notes }) }).catch(() => {});
document.title = results.every((r) => r.ok) ? 'PASS' : 'FAIL';
