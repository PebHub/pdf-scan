// PDF Scan for iPhone: the screens. Scanning, review and filing work as in the Android app.

import { Store, IdbBackend, parentOf, nameOf, titleOf } from './store.js';
import { Filter, FILTERS, defaultLevels, sameLevels, levelsTable, histogram, applyTable } from './levels.js';
import { loadCv, cvLoaded, detect, cutOut, prepare, applyFilter } from './images.js';
import { makePdf, pdfImages } from './pdf.js';
import { openPdf, showPages } from './viewpdf.js';
import { readTitle, warmUp } from './ocr.js';
import { SyncIndex, DropboxSync, DropboxClient, DropboxAuth, DropboxError, SyncIncomplete } from './dropbox.js';
import { DROPBOX_APP_KEY, APP_VERSION } from './config.js';

const app = document.getElementById('app');
const state = { store: null, folder: '', scan: null, onList: false };

// --- Small helpers ---

function h(tag, props, ...children) {
  const el = document.createElement(tag);
  for (const [key, value] of Object.entries(props || {})) {
    if (value == null || value === false) continue;
    if (key === 'class') el.className = value;
    else if (key === 'html') el.innerHTML = value;
    else if (key.startsWith('on')) el.addEventListener(key.slice(2).toLowerCase(), value);
    else if (key === 'value' || key === 'disabled' || key === 'hidden') el[key] = value;
    else el.setAttribute(key, value === true ? '' : value);
  }
  for (const child of children.flat(Infinity)) {
    if (child == null || child === false) continue;
    el.append(child instanceof Node ? child : document.createTextNode(String(child)));
  }
  return el;
}

const ICONS = {
  back: '<path d="M15 5l-7 7 7 7"/>',
  close: '<path d="M6 6l12 12M18 6L6 18"/>',
  folder: '<path d="M3 7a2 2 0 012-2h4l2 2h8a2 2 0 012 2v8a2 2 0 01-2 2H5a2 2 0 01-2-2z"/>',
  newFolder: '<path d="M3 7a2 2 0 012-2h4l2 2h8a2 2 0 012 2v8a2 2 0 01-2 2H5a2 2 0 01-2-2zM12 10v6M9 13h6"/>',
  doc: '<path d="M7 3h7l5 5v13H7zM14 3v5h5M10 13h6M10 17h6"/>',
  more: '<circle cx="5" cy="12" r="1.4"/><circle cx="12" cy="12" r="1.4"/><circle cx="19" cy="12" r="1.4"/>',
  camera: '<path d="M4 8h3l2-3h6l2 3h3v11H4z"/><circle cx="12" cy="13" r="3.5"/>',
  photos: '<rect x="3" y="5" width="18" height="14" rx="2"/><path d="M3 16l5-5 4 4 3-3 6 6"/><circle cx="16" cy="9" r="1.5"/>',
  light: '<path d="M13 2L5 14h6l-1 8 8-12h-6z"/>',
  rotate: '<path d="M20 12a8 8 0 11-2.3-5.7M20 4v5h-5"/>',
  trash: '<path d="M4 7h16M9 7V4h6v3M6 7l1 13h10l1-13"/>',
  left: '<path d="M19 12H5M11 6l-6 6 6 6"/>',
  right: '<path d="M5 12h14M13 6l6 6-6 6"/>',
  share: '<path d="M12 3v12M7 8l5-5 5 5M5 13v7h14v-7"/>',
  edit: '<path d="M4 20h4L19 9l-4-4L4 16zM14 6l4 4"/>',
  move: '<path d="M3 7a2 2 0 012-2h4l2 2h8a2 2 0 012 2v8a2 2 0 01-2 2H5a2 2 0 01-2-2zM10 13h6M13 10l3 3-3 3"/>',
  up: '<path d="M12 19V5M6 11l6-6 6 6"/>',
  chevron: '<path d="M9 5l7 7-7 7"/>',
  cloud: '<path d="M7 18a4 4 0 01-.6-8 6 6 0 0111.4 1.5A3.3 3.3 0 0117.5 18z"/>',
  sync: '<path d="M20 12a8 8 0 01-14.3 4.9M4 12A8 8 0 0118.3 7.1M18 3v4.5h-4.5M6 21v-4.5h4.5"/>',
};

const icon = (name) =>
  h('span', {
    class: 'icon',
    'aria-hidden': 'true',
    html: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">${ICONS[name]}</svg>`,
  });

const iconButton = (name, label, onClick, extra = '') =>
  h('button', { class: `icon-button ${extra}`, 'aria-label': label, title: label, onclick: onClick }, icon(name));

const nextFrame = () => new Promise((resolve) => requestAnimationFrame(() => setTimeout(resolve, 0)));

const newId = () => crypto.randomUUID?.() ?? `${Date.now()}-${Math.random().toString(36).slice(2)}`;

function formatDate(ms) {
  return new Date(ms).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });
}

function formatSize(bytes) {
  return bytes < 1024 * 1024 ? `${Math.max(1, Math.round(bytes / 1024))} KB` : `${(bytes / 1048576).toFixed(1)} MB`;
}

function canvasToJpeg(canvas, quality) {
  return new Promise((resolve, reject) =>
    canvas.toBlob((blob) => (blob ? resolve(blob) : reject(new Error('Could not make the image'))), 'image/jpeg', quality),
  );
}

function imageDataToCanvas(imageData) {
  const canvas = document.createElement('canvas');
  canvas.width = imageData.width;
  canvas.height = imageData.height;
  canvas.getContext('2d').putImageData(imageData, 0, 0);
  return canvas;
}

// --- Screens, dialogs and messages ---

let leaveScreen = null;

/** Shows [screen]; [onLeave] runs when another screen replaces it. */
function show(screen, onLeave = null) {
  state.onList = false;
  const leave = leaveScreen;
  leaveScreen = onLeave;
  leave?.();
  app.replaceChildren(screen);
}

/** Puts [content] over everything; returns a function that takes it away. */
function modal(content, kind = 'dialog') {
  const layer = h('div', { class: `modal ${kind}` }, content);
  document.body.append(layer);
  return () => layer.remove();
}

let toastTimer = 0;
function toast(text) {
  document.querySelector('.toast')?.remove();
  const el = h('div', { class: 'toast', role: 'status' }, text);
  document.body.append(el);
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.remove(), 3500);
}

let busyLayer = null;
/** A message over everything while something takes a while, with an optional button. */
function busy(text, button = null) {
  closeBusy();
  busyLayer = h(
    'div',
    { class: 'modal busy' },
    h('div', { class: 'busy-box' }, h('div', { class: 'spinner' }), h('p', {}, text),
      button && h('button', { onclick: button.onClick }, button.label)),
  );
  document.body.append(busyLayer);
}
function busyText(text) {
  const p = busyLayer?.querySelector('p');
  if (p) p.textContent = text;
}
function closeBusy() {
  busyLayer?.remove();
  busyLayer = null;
}

function problem(text, error) {
  console.error(text, error);
  closeBusy();
  alert(error?.message ? `${text}\n\n${error.message}` : text);
}

/**
 * Asks for a name. The whole name is selected when the field gets focus, so typing replaces
 * it. [onSave] returns an error message to show, or null when the name was taken.
 */
function nameDialog({ title, initial, saveLabel = 'Save', label = 'Name', type = 'text', onSave }) {
  return new Promise((resolve) => {
    const input = h('input', {
      type, value: initial, autocomplete: 'off', autocapitalize: type === 'password' ? 'none' : 'sentences',
      enterkeyhint: 'done', spellcheck: 'false', 'aria-label': label,
    });
    const error = h('p', { class: 'error', role: 'alert' });
    let close = null;
    const done = (value) => {
      close();
      resolve(value);
    };
    const form = h(
      'form',
      {
        class: 'dialog-box',
        onsubmit: async (event) => {
          event.preventDefault();
          const name = type === 'password' ? input.value : input.value.trim();
          if (!name) return void (error.textContent = `Enter a ${label.toLowerCase()}.`);
          const message = await onSave(name);
          if (message) error.textContent = message;
          else done(name);
        },
      },
      h('h2', {}, title),
      h('div', { class: 'field' }, input,
        h('button', { type: 'button', class: 'clear', 'aria-label': 'Clear', onclick: () => { input.value = ''; input.focus(); } }, icon('close'))),
      error,
      h('div', { class: 'actions' },
        h('button', { type: 'button', onclick: () => done(null) }, 'Cancel'),
        h('button', { type: 'submit', class: 'primary' }, saveLabel)),
    );
    close = modal(form);
    const selectAll = () => setTimeout(() => {
      try {
        input.setSelectionRange(0, input.value.length);
      } catch {}
    }, 0);
    input.addEventListener('focus', selectAll);
    input.addEventListener('input', () => (error.textContent = ''));
    input.focus();
    selectAll();
  });
}

/** Creates a folder in [parent] under a name the user gives; returns its path, or null. */
async function newFolderIn(parent) {
  let made = null;
  await nameDialog({
    title: 'New folder', initial: '', saveLabel: 'Create',
    onSave: async (name) => {
      made = await state.store.createFolder(parent, name);
      return made ? null : 'There is already a folder with this name, or the name can’t be used.';
    },
  });
  return made;
}

/**
 * Lets the user pick a folder: it lists the folders one level down, tapping one opens it, and
 * [confirmLabel] picks the folder being shown. A folder created here opens at once.
 */
function pickFolder({ title, confirmLabel, start, excluded = null }) {
  return new Promise((resolve) => {
    const { store } = state;
    let current = store.isFolder(start) ? start : '';
    const box = h('div', { class: 'dialog-box picker' });
    const close = modal(box);
    const finish = (value) => {
      close();
      resolve(value);
    };
    const render = () => {
      const folders = store.list(current).filter((it) => it.folder && it.path !== excluded);
      const crumbs = ['Top level', ...(current ? current.split('/') : [])].join(' › ');
      const upTo = current.includes('/') ? nameOf(parentOf(current)) : 'Top level';
      box.replaceChildren(
        h('h2', {}, title),
        h('p', { class: 'crumbs' }, crumbs),
        h('div', { class: 'picker-list' },
          current && h('button', { class: 'pick up', onclick: () => { current = parentOf(current); render(); } }, icon('up'), h('span', {}, `Up to ${upTo}`)),
          folders.length
            ? folders.map((f) => h('button', { class: 'pick', onclick: () => { current = f.path; render(); } },
                icon('folder'), h('span', {}, nameOf(f.path)), icon('chevron')))
            : h('p', { class: 'none' }, 'No folders in here')),
        h('button', { class: 'text-button', onclick: async () => {
          const made = await newFolderIn(current);
          if (made) current = made;
          render();
        } }, icon('newFolder'), 'New folder'),
        h('div', { class: 'actions' },
          h('button', { onclick: () => finish(null) }, 'Cancel'),
          h('button', { class: 'primary', onclick: () => finish(current) }, confirmLabel)),
      );
    };
    render();
  });
}

/** A list of actions sliding up from the bottom. Each closes the sheet, then runs. */
function actionSheet(title, actions, note = null) {
  let close = null;
  const sheet = h('div', { class: 'sheet-box' },
    h('h2', {}, title),
    actions.filter(Boolean).map(([label, iconName, run, extra]) =>
      h('button', { class: `sheet-action ${extra || ''}`, onclick: () => { close(); run(); } }, icon(iconName), label)),
    note ? h('p', { class: 'sheet-note' }, note) : null,
    h('button', { class: 'sheet-cancel', onclick: () => close() }, 'Cancel'));
  close = modal(sheet, 'sheet');
  sheet.parentElement.addEventListener('click', (e) => e.target === sheet.parentElement && close());
}

// --- Documents ---

function showList(message = null) {
  const { store, drive } = state;
  if (!store.isFolder(state.folder)) state.folder = '';
  const folder = state.folder;
  const items = store.list(folder);
  const parts = folder ? folder.split('/') : [];
  const standalone = navigator.standalone || matchMedia('(display-mode: standalone)').matches;
  const isIos = /iPhone|iPad|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);

  const row = (item) => {
    const open = item.folder
      ? () => { state.folder = item.path; showList(); }
      : () => openViewer(item.path);
    const meta = item.folder
      ? `${store.list(item.path).length} items`
      : `${formatDate(item.modified)} · ${formatSize(item.size)}${item.cloud ? ' · in Dropbox' : ''}`;
    return h('div', { class: 'row' },
      h('button', { class: 'row-main', onclick: open },
        h('span', { class: item.folder ? 'row-icon folder' : 'row-icon doc' }, icon(item.folder ? 'folder' : 'doc')),
        h('span', { class: 'row-text' }, h('span', { class: 'row-name' }, titleOf(item.path)), h('span', { class: 'row-meta' }, meta))),
      iconButton('more', `More for ${titleOf(item.path)}`, () => itemActions(item)));
  };

  show(h('div', { class: 'screen list-screen' },
    h('header', { class: 'bar' },
      folder ? iconButton('back', 'Back', () => { state.folder = parentOf(folder); showList(); }) : h('span', { class: 'bar-spacer' }),
      drive ? h('span', { class: 'bar-spacer' }) : null,
      h('div', { class: 'bar-title' },
        h('h1', {}, parts.length ? parts[parts.length - 1] : 'PDF Scan'),
        parts.length ? h('div', { class: 'bar-sub' }, ['Top level', ...parts.slice(0, -1)].join(' › ')) : null),
      iconButton('newFolder', 'New folder', async () => {
        if (await newFolderIn(folder)) showList();
      }),
      drive ? iconButton('cloud', 'Dropbox and updates', syncMenu) : null),
    drive ? syncLine() : null,
    !standalone && !folder && (isIos || /Android/.test(navigator.userAgent))
      ? h('p', { class: 'install-hint' }, isIos
        ? 'To install: tap Share, then “Add to Home Screen”.'
        : 'To install: tap ⋮ in Chrome, then “Add to Home screen” or “Install app”.')
      : null,
    h('main', { class: 'list' },
      items.length ? items.map(row) : h('p', { class: 'empty' }, folder ? 'This folder is empty.' : 'No documents yet. Tap Scan to start.')),
    h('footer', { class: 'list-footer' },
      h('button', { class: 'primary big', onclick: startScan }, icon('camera'), 'Scan'))));
  state.onList = true;
  if (message) toast(message);
}

function itemActions(item) {
  const { store } = state;
  // Read now, so Share can run straight from the tap, as the iPhone requires.
  let file = null;
  if (!item.folder) {
    documentBlob(item.path).then((blob) => {
      if (blob) file = new File([blob], nameOf(item.path), { type: 'application/pdf' });
    }).catch(() => {});
  }
  actionSheet(titleOf(item.path), [
    !item.folder && ['Open', 'doc', () => openViewer(item.path)],
    !item.folder && ['Share or save to Files', 'share', () => shareFile(file, item.path)],
    ['Rename', 'edit', () => renameItem(item)],
    ['Move', 'move', () => moveItem(item)],
    ['Delete', 'trash', () => deleteItem(item), 'danger'],
  ]);
}

/** The document's contents; one that is only in Dropbox is fetched first. */
async function documentBlob(path) {
  const item = state.store.items.get(path);
  if (!item?.cloud) return state.store.blob(path);
  const d = state.drive;
  if (!d?.auth.signedIn) throw new Error('This document is in Dropbox. Connect Dropbox to open it.');
  toast('Fetching from Dropbox…');
  return syncEngine().fetchNow(path);
}

async function shareFile(file, path) {
  try {
    file ??= new File([await documentBlob(path)], nameOf(path), { type: 'application/pdf' });
    if (navigator.canShare?.({ files: [file] })) {
      await navigator.share({ files: [file], title: titleOf(path) });
    } else {
      download(file);
    }
  } catch (e) {
    if (e.name !== 'AbortError') download(file);
  }
}

function download(file) {
  if (!file) return;
  const url = URL.createObjectURL(file);
  const link = h('a', { href: url, download: file.name });
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 60000);
}

async function renameItem(item) {
  const { store } = state;
  await nameDialog({
    title: item.folder ? 'Rename folder' : 'Rename',
    initial: titleOf(item.path),
    onSave: async (name) =>
      (await store.rename(item.path, name)) ? null : 'Something here already has this name, or the name can’t be used.',
  });
  showList();
}

async function moveItem(item) {
  const target = await pickFolder({
    title: 'Move to', confirmLabel: 'Move here', start: parentOf(item.path),
    excluded: item.folder ? item.path : null,
  });
  if (target === null || target === parentOf(item.path)) return;
  const moved = await state.store.move(item.path, target);
  showList(moved ? null : 'There is already a folder with this name there.');
}

async function deleteItem(item) {
  const what = item.folder ? `the folder “${titleOf(item.path)}” and everything in it` : `“${titleOf(item.path)}”`;
  const synced = state.drive?.auth.connected ? ' It is also deleted in Dropbox and on your other devices; Dropbox keeps deleted files for 30 days.' : ' This can’t be undone.';
  if (!confirm(`Delete ${what}?${synced}`)) return;
  await state.store.delete(item.path);
  showList();
}

async function openViewer(path) {
  let leave = () => {};
  try {
    const blob = await documentBlob(path);
    const bytes = new Uint8Array(await blob.arrayBuffer());
    const file = new File([blob], nameOf(path), { type: 'application/pdf' });
    const urls = pdfImages(bytes).map((b) => URL.createObjectURL(b));
    let pdf = null;
    let failure = null;
    if (urls.length) {
      leave = () => urls.forEach((url) => URL.revokeObjectURL(url));
    } else {
      busy('Opening…');
      try {
        pdf = await openPdf(bytes, askPassword);
        if (!pdf) return closeBusy(); // no password given
        leave = () => pdf.loadingTask.destroy().catch(() => {});
      } catch (e) {
        console.error('The PDF could not be read', e);
        failure = e;
      }
      closeBusy();
    }
    const count = pdf ? pdf.numPages : urls.length;
    const main = h('main', { class: 'pages' },
      failure
        ? h('p', { class: 'empty' }, 'This app can’t show this PDF. Use Share to open it in another app.', h('br'), h('small', {}, failure.message))
        : urls.map((url, i) => h('img', { src: url, alt: `Page ${i + 1}` })));
    show(h('div', { class: 'screen viewer' },
      h('header', { class: 'bar' },
        iconButton('back', 'Back', () => showList()),
        h('div', { class: 'bar-title' }, h('h1', {}, titleOf(path)),
          failure ? null : h('div', { class: 'bar-sub' }, count === 1 ? '1 page' : `${count} pages`)),
        iconButton('share', 'Share or save to Files', () => shareFile(file, path))),
      main),
    () => leave());
    if (pdf) {
      const stop = await showPages(pdf, main);
      if (main.isConnected) leave = stop;
      else stop();
    }
  } catch (e) {
    problem('The document could not be opened.', e);
  }
}

/** Asks for a locked PDF's password; null if the user gives up. */
async function askPassword(wrong) {
  closeBusy();
  const password = await nameDialog({
    title: wrong ? 'Wrong password. Try again' : 'This PDF needs a password',
    initial: '', saveLabel: 'Open', label: 'Password', type: 'password', onSave: () => null,
  });
  if (password !== null) busy('Opening…');
  return password;
}

// --- Scanning ---

function startScan() {
  state.scan = { folder: state.folder, pages: [], filter: Filter.GRAY, levels: {}, cache: new Map() };
  loadCv().catch(() => {}); // starts the download; errors show when it's needed
  showCamera();
}

function discardScan() {
  if (state.scan?.pages.length && !confirm('Discard the scanned pages?')) return;
  state.scan = null;
  showList();
}

const levelsFor = (scan, filter) => scan.levels[filter] ?? defaultLevels(filter);

function showCamera() {
  const scan = state.scan;
  const video = h('video', { autoplay: true, muted: true, playsinline: true });
  video.muted = true;
  video.playsInline = true;
  const overlay = h('canvas', { class: 'outline' });
  const info = h('span', { class: 'camera-info' });
  const message = h('p', { class: 'camera-message', hidden: true });
  const lightButton = iconButton('light', 'Light', () => setLight(!lightOn), 'light-button');
  lightButton.hidden = true;
  const doneButton = h('button', { class: 'done-button', onclick: () => scan.pages.length && showReview() });
  const photos = h('input', { type: 'file', accept: 'image/*', multiple: true, hidden: true, onchange: () => addFiles([...photos.files]) });
  const shutter = h('button', { class: 'shutter', 'aria-label': 'Take photo', onclick: () => capture() });

  let stream = null;
  let track = null;
  let lightOn = true;
  let left = false;
  let timer = 0;
  let corners = null; // live outline, in video pixels
  let paused = false; // while a photo is being looked at

  const updateDone = () => {
    doneButton.textContent = scan.pages.length === 1 ? 'Done · 1 page' : `Done · ${scan.pages.length} pages`;
    doneButton.disabled = scan.pages.length === 0;
  };
  updateDone();

  show(h('div', { class: 'screen camera-screen' },
    h('div', { class: 'viewfinder' }, video, overlay, message),
    h('header', { class: 'camera-top' }, iconButton('close', 'Close', discardScan), info, lightButton),
    h('footer', { class: 'camera-bottom' },
      h('button', { class: 'photos-button', onclick: () => photos.click() }, icon('photos'), h('span', {}, 'Photos')),
      shutter, doneButton, photos)),
  () => {
    left = true;
    clearTimeout(timer);
    stream?.getTracks().forEach((t) => t.stop());
  });

  async function setLight(on) {
    lightOn = on;
    lightButton.classList.toggle('on', on);
    try {
      await track?.applyConstraints({ advanced: [{ torch: on }] });
    } catch (e) {
      console.warn('Light not available', e);
    }
  }

  async function start() {
    if (!navigator.mediaDevices?.getUserMedia) {
      message.hidden = false;
      message.textContent = 'This browser gives no camera access. Use Photos to add pictures of pages.';
      return;
    }
    try {
      stream = await navigator.mediaDevices.getUserMedia({
        audio: false,
        video: { facingMode: { ideal: 'environment' }, width: { ideal: 4032 }, height: { ideal: 3024 }, aspectRatio: { ideal: 4 / 3 } },
      });
    } catch (e) {
      message.hidden = false;
      message.textContent = e.name === 'NotAllowedError'
        ? 'Camera access is off. Allow it for this app in Settings, or use Photos to add pictures of pages.'
        : `The camera could not be started (${e.name}). Use Photos to add pictures of pages.`;
      return;
    }
    if (left) return stream.getTracks().forEach((t) => t.stop());
    video.srcObject = stream;
    await video.play().catch(() => {});
    track = stream.getVideoTracks()[0];
    const capabilities = track.getCapabilities?.() ?? {};
    if (capabilities.torch) {
      lightButton.hidden = false;
      await setLight(lightOn);
    }
    const showSize = () => (info.textContent = video.videoWidth ? `${video.videoWidth} × ${video.videoHeight}` : '');
    video.addEventListener('resize', showSize);
    showSize();
    tick();
  }

  // The live outline: a small copy of the picture, searched a few times a second.
  const small = document.createElement('canvas');
  const smallContext = small.getContext('2d', { willReadFrequently: true });
  function tick() {
    if (left) return;
    const vw = video.videoWidth;
    const vh = video.videoHeight;
    if (cvLoaded() && vw && !paused && document.visibilityState === 'visible') {
      const scale = 480 / Math.max(vw, vh);
      small.width = Math.round(vw * scale);
      small.height = Math.round(vh * scale);
      smallContext.drawImage(video, 0, 0, small.width, small.height);
      try {
        const found = detect(smallContext.getImageData(0, 0, small.width, small.height));
        corners = found ? found.map((v) => v / scale) : null;
      } catch (e) {
        corners = null;
      }
      drawOutline();
    }
    timer = setTimeout(tick, 150);
  }

  function drawOutline() {
    const dpr = devicePixelRatio || 1;
    const w = overlay.clientWidth;
    const hh = overlay.clientHeight;
    overlay.width = Math.round(w * dpr);
    overlay.height = Math.round(hh * dpr);
    const ctx = overlay.getContext('2d');
    ctx.clearRect(0, 0, overlay.width, overlay.height);
    if (!corners || !video.videoWidth) return;
    // The video is shown whole (contain), centred.
    const scale = Math.min(w / video.videoWidth, hh / video.videoHeight);
    const ox = (w - video.videoWidth * scale) / 2;
    const oy = (hh - video.videoHeight * scale) / 2;
    ctx.scale(dpr, dpr);
    ctx.beginPath();
    for (let i = 0; i < 4; i++) {
      const x = ox + corners[i * 2] * scale;
      const y = oy + corners[i * 2 + 1] * scale;
      i ? ctx.lineTo(x, y) : ctx.moveTo(x, y);
    }
    ctx.closePath();
    ctx.fillStyle = 'rgba(31, 95, 168, 0.25)';
    ctx.fill();
    ctx.lineWidth = 3;
    ctx.strokeStyle = '#4C9BFF';
    ctx.stroke();
  }

  async function capture() {
    if (!video.videoWidth || paused) return;
    const photo = document.createElement('canvas');
    photo.width = video.videoWidth;
    photo.height = video.videoHeight;
    photo.getContext('2d').drawImage(video, 0, 0);
    shutter.classList.add('flash');
    setTimeout(() => shutter.classList.remove('flash'), 200);
    await addPhoto(photo);
  }

  async function addFiles(files) {
    photos.value = '';
    for (const file of files) {
      try {
        await addPhoto(await fileToCanvas(file));
      } catch (e) {
        problem('This picture could not be used.', e);
      }
    }
  }

  /** Lets the user check the corners of [photo], then adds the cut-out page. */
  async function addPhoto(photo) {
    paused = true;
    try {
      if (!cvLoaded()) {
        busy('Loading image processing…');
        await loadCv();
        closeBusy();
      }
      let found = null;
      try {
        found = detectOn(photo);
      } catch (e) {
        console.warn('No outline found', e);
      }
      const w = photo.width;
      const hh = photo.height;
      found ??= [w * 0.08, hh * 0.08, w * 0.92, hh * 0.08, w * 0.92, hh * 0.92, w * 0.08, hh * 0.92];
      const chosen = await adjustCorners(photo, found);
      if (!chosen) return;
      busy('Straightening the page…');
      await nextFrame();
      const blob = await cutOutPage(photo, chosen);
      scan.pages.push({ id: newId(), blob, rotation: 0 });
      closeBusy();
      updateDone();
    } catch (e) {
      problem('The page could not be cut out.', e);
    } finally {
      paused = false;
    }
  }

  start();
}

/** Corners of the page in [canvas], searched on a smaller copy. */
function detectOn(canvas) {
  const scale = Math.min(1, 1000 / Math.max(canvas.width, canvas.height));
  const small = document.createElement('canvas');
  small.width = Math.round(canvas.width * scale);
  small.height = Math.round(canvas.height * scale);
  const ctx = small.getContext('2d', { willReadFrequently: true });
  ctx.drawImage(canvas, 0, 0, small.width, small.height);
  const found = detect(ctx.getImageData(0, 0, small.width, small.height));
  return found && found.map((v) => v / scale);
}

/** Straightens the area inside [c] and returns it as a JPEG. Only the part around the page is read. */
async function cutOutPage(photo, c) {
  const xs = [c[0], c[2], c[4], c[6]];
  const ys = [c[1], c[3], c[5], c[7]];
  const x0 = Math.max(0, Math.floor(Math.min(...xs)));
  const y0 = Math.max(0, Math.floor(Math.min(...ys)));
  const x1 = Math.min(photo.width, Math.ceil(Math.max(...xs)) + 1);
  const y1 = Math.min(photo.height, Math.ceil(Math.max(...ys)) + 1);
  const region = photo.getContext('2d', { willReadFrequently: true }).getImageData(x0, y0, x1 - x0, y1 - y0);
  const page = cutOut(region, c.map((v, i) => (i % 2 ? v - y0 : v - x0)));
  return canvasToJpeg(imageDataToCanvas(page), 0.92);
}

async function fileToCanvas(file, maxLongSide = 4096) {
  let source;
  try {
    source = await createImageBitmap(file, { imageOrientation: 'from-image' });
  } catch {
    source = await new Promise((resolve, reject) => {
      const img = new Image();
      img.onload = () => resolve(img);
      img.onerror = () => reject(new Error('Unknown picture format'));
      img.src = URL.createObjectURL(file);
    });
  }
  const scale = Math.min(1, maxLongSide / Math.max(source.width, source.height));
  const canvas = document.createElement('canvas');
  canvas.width = Math.round(source.width * scale);
  canvas.height = Math.round(source.height * scale);
  canvas.getContext('2d').drawImage(source, 0, 0, canvas.width, canvas.height);
  source.close?.();
  if (source.src) URL.revokeObjectURL(source.src);
  return canvas;
}

/**
 * Shows [photo] with draggable corners. Resolves with the corners in the photo's pixels, or
 * null for Retake. While a corner moves, a magnifier shows the area under the finger.
 */
function adjustCorners(photo, initial) {
  return new Promise((resolve) => {
    const pts = initial.slice();
    const view = h('canvas', { class: 'corner-view' });
    const stage = h('div', { class: 'stage' }, view);
    let layer = null;
    const finish = (value) => {
      layer.remove();
      window.removeEventListener('resize', layout);
      resolve(value);
    };
    layer = h('div', { class: 'modal corners' },
      stage,
      h('p', { class: 'corners-hint' }, 'Drag the circles onto the corners of the page'),
      h('footer', { class: 'corners-bar' },
        h('button', { onclick: () => finish(null) }, 'Retake'),
        h('button', { class: 'primary', onclick: () => finish(pts) }, 'Use page')));
    document.body.append(layer);

    let fit = { scale: 1, ox: 0, oy: 0 };
    let preview = null;
    let dragging = -1;
    let grab = { dx: 0, dy: 0 };
    let finger = null;
    const dpr = devicePixelRatio || 1;

    function layout() {
      const w = stage.clientWidth;
      const hh = stage.clientHeight;
      view.width = Math.round(w * dpr);
      view.height = Math.round(hh * dpr);
      view.style.width = `${w}px`;
      view.style.height = `${hh}px`;
      const margin = 24;
      const scale = Math.min((w - margin * 2) / photo.width, (hh - margin * 2) / photo.height);
      fit = { scale, ox: (w - photo.width * scale) / 2, oy: (hh - photo.height * scale) / 2 };
      preview = document.createElement('canvas');
      preview.width = Math.max(1, Math.round(photo.width * scale * dpr));
      preview.height = Math.max(1, Math.round(photo.height * scale * dpr));
      preview.getContext('2d').drawImage(photo, 0, 0, preview.width, preview.height);
      draw();
    }

    const toScreen = (i) => [fit.ox + pts[i * 2] * fit.scale, fit.oy + pts[i * 2 + 1] * fit.scale];

    function draw() {
      const ctx = view.getContext('2d');
      ctx.setTransform(1, 0, 0, 1, 0, 0);
      ctx.clearRect(0, 0, view.width, view.height);
      ctx.drawImage(preview, fit.ox * dpr, fit.oy * dpr);
      ctx.scale(dpr, dpr);
      ctx.beginPath();
      for (let i = 0; i < 4; i++) {
        const [x, y] = toScreen(i);
        i ? ctx.lineTo(x, y) : ctx.moveTo(x, y);
      }
      ctx.closePath();
      ctx.fillStyle = 'rgba(31, 95, 168, 0.2)';
      ctx.fill();
      ctx.lineWidth = 2;
      ctx.strokeStyle = '#4C9BFF';
      ctx.stroke();
      for (let i = 0; i < 4; i++) {
        const [x, y] = toScreen(i);
        ctx.beginPath();
        ctx.arc(x, y, i === dragging ? 16 : 13, 0, Math.PI * 2);
        ctx.fillStyle = 'rgba(255, 255, 255, 0.35)';
        ctx.fill();
        ctx.lineWidth = 3;
        ctx.strokeStyle = '#4C9BFF';
        ctx.stroke();
      }
      if (dragging >= 0) drawLoupe(ctx);
    }

    // The area around the corner being moved, enlarged, in the top corner away from the finger.
    function drawLoupe(ctx) {
      const size = 120;
      const zoom = 2.5;
      const [cx, cy] = toScreen(dragging);
      const left = finger && finger.x < view.clientWidth / 2;
      const lx = left ? view.clientWidth - size - 12 : 12;
      const ly = 12;
      const half = size / (2 * zoom * fit.scale); // photo pixels from the centre to the edge
      ctx.save();
      ctx.beginPath();
      ctx.arc(lx + size / 2, ly + size / 2, size / 2, 0, Math.PI * 2);
      ctx.clip();
      ctx.fillStyle = '#000';
      ctx.fillRect(lx, ly, size, size);
      ctx.drawImage(photo, pts[dragging * 2] - half, pts[dragging * 2 + 1] - half, half * 2, half * 2, lx, ly, size, size);
      ctx.restore();
      ctx.beginPath();
      ctx.arc(lx + size / 2, ly + size / 2, size / 2, 0, Math.PI * 2);
      ctx.lineWidth = 3;
      ctx.strokeStyle = '#fff';
      ctx.stroke();
      ctx.beginPath();
      ctx.moveTo(lx + size / 2 - 10, ly + size / 2);
      ctx.lineTo(lx + size / 2 + 10, ly + size / 2);
      ctx.moveTo(lx + size / 2, ly + size / 2 - 10);
      ctx.lineTo(lx + size / 2, ly + size / 2 + 10);
      ctx.lineWidth = 1.5;
      ctx.strokeStyle = '#4C9BFF';
      ctx.stroke();
      void cx;
      void cy;
    }

    const local = (e) => {
      const r = view.getBoundingClientRect();
      return { x: e.clientX - r.left, y: e.clientY - r.top };
    };

    view.addEventListener('pointerdown', (e) => {
      const p = local(e);
      let best = -1;
      let bestDistance = 44;
      for (let i = 0; i < 4; i++) {
        const [x, y] = toScreen(i);
        const d = Math.hypot(x - p.x, y - p.y);
        if (d < bestDistance) {
          best = i;
          bestDistance = d;
        }
      }
      if (best < 0) return;
      dragging = best;
      const [x, y] = toScreen(best);
      grab = { dx: x - p.x, dy: y - p.y };
      finger = p;
      view.setPointerCapture(e.pointerId);
      draw();
    });
    view.addEventListener('pointermove', (e) => {
      if (dragging < 0) return;
      finger = local(e);
      const x = (finger.x + grab.dx - fit.ox) / fit.scale;
      const y = (finger.y + grab.dy - fit.oy) / fit.scale;
      pts[dragging * 2] = Math.min(photo.width - 1, Math.max(0, x));
      pts[dragging * 2 + 1] = Math.min(photo.height - 1, Math.max(0, y));
      draw();
    });
    const release = () => {
      dragging = -1;
      finger = null;
      draw();
    };
    view.addEventListener('pointerup', release);
    view.addEventListener('pointercancel', release);
    window.addEventListener('resize', layout);
    requestAnimationFrame(layout);
  });
}

// --- Review ---

/** A page drawn into a canvas, turned and at most [maxLongSide] pixels long. */
async function pageCanvas(page, maxLongSide) {
  const bitmap = await createImageBitmap(page.blob);
  const scale = Math.min(1, maxLongSide / Math.max(bitmap.width, bitmap.height));
  const w = Math.max(1, Math.round(bitmap.width * scale));
  const hh = Math.max(1, Math.round(bitmap.height * scale));
  const turned = page.rotation % 180 !== 0;
  const canvas = document.createElement('canvas');
  canvas.width = turned ? hh : w;
  canvas.height = turned ? w : hh;
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  ctx.translate(canvas.width / 2, canvas.height / 2);
  ctx.rotate((page.rotation * Math.PI) / 180);
  ctx.drawImage(bitmap, -w / 2, -hh / 2, w, hh);
  bitmap.close?.();
  return canvas;
}

const THUMBNAIL = 500;
const PREVIEW = 1600;

/**
 * A page's picture before the tone sliders apply, with its brightness counts. The slow part
 * runs once per page, turn, filter and size; moving a slider then only maps the pixels.
 */
function prepared(scan, page, filter, size) {
  const key = `${page.id}/${page.rotation}/${filter}/${size}`;
  const cache = scan.cache;
  if (cache.has(key)) {
    const hit = cache.get(key);
    cache.delete(key);
    cache.set(key, hit);
    return hit;
  }
  const made = (async () => {
    await loadCv();
    const canvas = await pageCanvas(page, size);
    const image = prepare(canvas.getContext('2d').getImageData(0, 0, canvas.width, canvas.height), filter);
    return { image, histogram: histogram(image.data), adjustable: filter !== Filter.BW };
  })();
  made.catch(() => cache.delete(key));
  cache.set(key, made);
  while (cache.size > 24) cache.delete(cache.keys().next().value);
  return made;
}

function showReview() {
  const scan = state.scan;
  if (!scan?.pages.length) return showCamera();
  warmUp(); // the title reader, needed when saving
  const root = h('div', { class: 'screen review-screen' });
  show(root);

  let enlarged = null; // index of the page shown large
  let pictures = []; // {canvas, page, size, prep, out}
  let histogramCanvas = null;
  let histogramPrep = null;
  let frame = 0;

  const filter = () => scan.filter;
  const levels = () => levelsFor(scan, scan.filter);

  function drawPicture(entry, table) {
    const prep = entry.prep;
    if (!prep) return;
    const { canvas } = entry;
    if (canvas.width !== prep.image.width || canvas.height !== prep.image.height) {
      canvas.width = prep.image.width;
      canvas.height = prep.image.height;
      entry.out = null;
    }
    const ctx = canvas.getContext('2d');
    if (prep.adjustable) {
      entry.out ??= new ImageData(prep.image.width, prep.image.height);
      applyTable(prep.image.data, table, entry.out.data);
      ctx.putImageData(entry.out, 0, 0);
    } else {
      ctx.putImageData(prep.image, 0, 0);
    }
    canvas.parentElement?.classList.remove('loading');
  }

  /** Redraws the pictures and histogram at the next frame; moves faster than that are skipped. */
  function redraw() {
    if (frame) return;
    frame = requestAnimationFrame(() => {
      frame = 0;
      const table = levelsTable(levels());
      pictures.forEach((p) => drawPicture(p, table));
      drawHistogram();
    });
  }

  function picture(page, size, extraClass) {
    const canvas = h('canvas', {});
    const box = h('div', { class: `picture loading ${extraClass}` }, canvas, h('div', { class: 'spinner small' }));
    const entry = { canvas, page, size, prep: null, out: null };
    pictures.push(entry);
    const forFilter = scan.filter;
    prepared(scan, page, forFilter, size).then((prep) => {
      if (scan.filter !== forFilter || !pictures.includes(entry)) return;
      entry.prep = prep;
      drawPicture(entry, levelsTable(levels()));
    }).catch((e) => console.error('Preview failed', e));
    return box;
  }

  function drawHistogram() {
    const canvas = histogramCanvas;
    if (!canvas || !canvas.isConnected) return;
    const dpr = devicePixelRatio || 1;
    const w = canvas.clientWidth;
    const hh = canvas.clientHeight;
    canvas.width = Math.round(w * dpr);
    canvas.height = Math.round(hh * dpr);
    const ctx = canvas.getContext('2d');
    ctx.scale(dpr, dpr);
    ctx.fillStyle = '#1A1A1A';
    ctx.fillRect(0, 0, w, hh);
    const step = w / 256;
    const counts = histogramPrep?.histogram;
    if (counts) {
      // On a log scale, or the paper's huge peak would flatten everything else.
      let max = 0;
      for (const c of counts) max = Math.max(max, c);
      const peak = Math.log(1 + max);
      ctx.fillStyle = '#9E9E9E';
      if (peak > 0) {
        for (let i = 0; i < 256; i++) {
          const barHeight = (Math.log(1 + counts[i]) / peak) * hh;
          ctx.fillRect(i * step, hh - barHeight, step + 0.5, barHeight);
        }
      }
    }
    const l = levels();
    const darkX = l.black * step;
    const lightX = (l.white + 1) * step;
    ctx.fillStyle = 'rgba(0, 0, 0, 0.45)';
    ctx.fillRect(0, 0, darkX, hh);
    ctx.fillStyle = 'rgba(255, 255, 255, 0.25)';
    ctx.fillRect(lightX, 0, w - lightX, hh);
    ctx.strokeStyle = '#4C9BFF';
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.moveTo(darkX, 0);
    ctx.lineTo(darkX, hh);
    ctx.moveTo(lightX, 0);
    ctx.lineTo(lightX, hh);
    ctx.stroke();
    const table = levelsTable(l);
    ctx.strokeStyle = '#FFFFFF';
    ctx.lineWidth = 1.5;
    ctx.beginPath();
    for (let i = 0; i < 256; i++) {
      const x = (i + 0.5) * step;
      const y = hh - (table[i] / 255) * hh;
      i ? ctx.lineTo(x, y) : ctx.moveTo(x, y);
    }
    ctx.stroke();
  }

  function sliders() {
    const f = scan.filter;
    const defaults = defaultLevels(f);
    const values = {};
    const inputs = {};
    const reset = h('button', { class: 'text-button reset', onclick: () => setLevels(defaults, true) }, 'Reset');

    function setLevels(next, moveSliders) {
      scan.levels[f] = next;
      values.dark.textContent = String(next.black);
      values.light.textContent = String(next.white);
      values.gamma.textContent = next.gamma.toFixed(2);
      if (moveSliders) {
        inputs.dark.value = String(next.black);
        inputs.light.value = String(next.white);
        inputs.gamma.value = String(Math.log(next.gamma) / Math.log(3));
      }
      reset.hidden = sameLevels(next, defaults);
      redraw();
    }

    // Gamma on a log scale, so 0.33 to 1 takes as much of the slider as 1 to 3.
    const row = (key, label, min, max, stepSize, value, onInput) => {
      inputs[key] = h('input', { type: 'range', min, max, step: stepSize, value: String(value), 'aria-label': label });
      inputs[key].addEventListener('input', () => onInput(Number(inputs[key].value)));
      values[key] = h('span', { class: 'slider-value' });
      return h('label', { class: 'slider-row' }, h('span', { class: 'slider-label' }, label), inputs[key], values[key]);
    };
    const l = levels();
    const panel = h('div', { class: 'sliders' },
      row('dark', 'Dark', 0, 200, 1, l.black, (v) => {
        const black = Math.min(v, levels().white - 10);
        if (black !== v) inputs.dark.value = String(black);
        setLevels({ ...levels(), black }, false);
      }),
      row('light', 'Light', 55, 255, 1, l.white, (v) => {
        const white = Math.max(v, levels().black + 10);
        if (white !== v) inputs.light.value = String(white);
        setLevels({ ...levels(), white }, false);
      }),
      row('gamma', 'Gamma', -1, 1, 0.01, Math.log(l.gamma) / Math.log(3), (v) => setLevels({ ...levels(), gamma: Math.pow(3, v) }, false)),
      reset);
    setLevels(l, false);
    return panel;
  }

  function render() {
    pictures = [];
    const pages = scan.pages;
    if (enlarged !== null && !(enlarged in pages)) enlarged = null;
    const f = scan.filter;

    const chips = h('div', { class: 'chips', role: 'radiogroup', 'aria-label': 'Filter' },
      FILTERS.map(([value, label]) =>
        h('button', { class: value === f ? 'chip selected' : 'chip', role: 'radio', 'aria-checked': String(value === f),
          onclick: () => { scan.filter = value; render(); } }, label)));

    let tools = null;
    histogramCanvas = null;
    histogramPrep = null;
    if (f !== Filter.BW) {
      histogramCanvas = h('canvas', { class: 'histogram', 'aria-label': 'Histogram of brightness' });
      tools = h('div', { class: 'tone' }, histogramCanvas, sliders());
      const shownPage = pages[enlarged ?? 0];
      prepared(scan, shownPage, f, THUMBNAIL).then((prep) => {
        if (scan.filter !== f) return;
        histogramPrep = prep;
        drawHistogram();
      }).catch(() => {});
    }

    let body;
    if (enlarged !== null) {
      body = h('main', { class: 'enlarged' },
        picture(pages[enlarged], PREVIEW, 'large'),
        h('div', { class: 'enlarged-bar' },
          h('button', { onclick: () => { enlarged = null; render(); } }, 'All pages')));
    } else {
      body = h('main', { class: 'grid' }, pages.map((page, index) =>
        h('div', { class: 'tile' },
          h('button', { class: 'tile-picture', 'aria-label': `Show page ${index + 1} large`, onclick: () => { enlarged = index; render(); } },
            picture(page, THUMBNAIL, 'thumb')),
          h('div', { class: 'tile-number' }, String(index + 1)),
          h('div', { class: 'tile-tools' },
            iconButton('left', 'Move earlier', () => { pages.splice(index - 1, 0, pages.splice(index, 1)[0]); render(); }, index === 0 ? 'off' : ''),
            iconButton('rotate', 'Rotate', () => { pages[index] = { ...page, rotation: (page.rotation + 90) % 360 }; render(); }),
            iconButton('trash', 'Delete page', () => {
              pages.splice(index, 1);
              if (!pages.length) showCamera();
              else render();
            }),
            iconButton('right', 'Move later', () => { pages.splice(index + 1, 0, pages.splice(index, 1)[0]); render(); }, index === pages.length - 1 ? 'off' : '')))));
    }

    root.replaceChildren(
      h('header', { class: 'bar' },
        iconButton('close', 'Discard scan', discardScan),
        h('div', { class: 'bar-title' }, h('h1', {}, pages.length === 1 ? '1 page' : `${pages.length} pages`)),
        h('span', { class: 'bar-spacer' })),
      chips,
      tools,
      body,
      h('footer', { class: 'review-footer' },
        h('button', { onclick: () => showCamera() }, 'Add pages'),
        h('button', { class: 'primary', onclick: () => savePdf() }, 'Save PDF')));
    requestAnimationFrame(drawHistogram);
  }

  render();
}

// --- Saving and filing ---

async function savePdf() {
  const scan = state.scan;
  const f = scan.filter;
  const levels = levelsFor(scan, f);
  busy('Saving the PDF…');
  let path;
  try {
    await loadCv();
    const jpegs = [];
    for (const [i, page] of scan.pages.entries()) {
      busyText(scan.pages.length > 1 ? `Saving page ${i + 1} of ${scan.pages.length}…` : 'Saving the PDF…');
      await nextFrame();
      const canvas = await pageCanvas(page, Infinity);
      const page2 = applyFilter(canvas.getContext('2d').getImageData(0, 0, canvas.width, canvas.height), f, levels);
      const jpeg = await canvasToJpeg(imageDataToCanvas(page2), 0.85);
      jpegs.push(new Uint8Array(await jpeg.arrayBuffer()));
    }
    path = await state.store.save(scan.folder, makePdf(jpegs));
    navigator.storage?.persist?.().catch(() => {});
  } catch (e) {
    return problem('The PDF could not be saved.', e);
  }

  // The scan is saved; the title only helps with naming it.
  let skip;
  const skipped = new Promise((resolve) => (skip = () => resolve(null)));
  busy('Reading the title…', { label: 'Skip', onClick: () => skip() });
  let title = null;
  try {
    const first = await pageCanvas(scan.pages[0], 2000);
    title = await Promise.race([readTitle(first), skipped]);
  } catch (e) {
    console.warn('No title', e);
  }
  closeBusy();
  state.scan = null;
  state.folder = parentOf(path);
  showList();
  await fileDocument(path, title);
}

/** After saving: the name (the title found, or the date), then the folder. */
async function fileDocument(path, title) {
  const { store } = state;
  const folder = parentOf(path);
  let current = path;
  const named = await nameDialog({
    title: 'Name',
    initial: title ? store.freeName(folder, title, path) : titleOf(path),
    onSave: async (name) => {
      const renamed = await store.rename(current, name);
      if (!renamed) return 'There is already a document with this name here, or the name can’t be used.';
      current = renamed;
      return null;
    },
  });
  showList();
  if (named === null) return; // keeps the date name, and the folder it was scanned in

  const target = await pickFolder({ title: 'Save in folder', confirmLabel: 'OK', start: folder });
  if (target === null) return;
  const moved = await store.move(current, target);
  state.folder = moved ? target : folder;
  showList(moved ? `Saved as “${titleOf(moved)}”` : 'The document could not be moved.');
}

// --- Dropbox ---

/** Sync state: one run at a time; a change during a run starts another one after it. */
async function setUpSync() {
  ['pdfscan.drive', 'pdfscan.driveToken', 'pdfscan.driveConnected', 'pdfscan.driveState', 'pdfscan.driveSynced', 'pdfscan.driveSilentTry']
    .forEach((k) => localStorage.removeItem(k)); // left by the Google Drive version
  if (!DROPBOX_APP_KEY) return;
  const index = new SyncIndex(localStorage);
  const auth = new DropboxAuth({ appKey: DROPBOX_APP_KEY, redirectUri: new URL('.', location.href).href });
  state.drive = { auth, index, running: false, again: false, timer: 0, status: 'idle', message: '' };
  state.store.index = index;
  state.store.onChange = () => scheduleSync(1500);

  if (location.search) {
    let answer = null;
    try {
      answer = await auth.takeRedirect(location.search);
    } catch (e) {
      answer = { ok: false, error: e.message };
    }
    if (answer) {
      history.replaceState(null, '', location.pathname);
      if (answer.ok) setTimeout(() => toast('Connected to Dropbox'), 300);
      else if (answer.error !== 'access_denied') setTimeout(() => alert(`Dropbox sign-in did not work (${answer.error}).`), 300);
    }
  }
  addEventListener('online', () => scheduleSync(500));
  document.addEventListener('visibilitychange', () => document.visibilityState === 'visible' && (scheduleSync(500), watchDropbox()));
  scheduleSync(800);
}

function scheduleSync(delay) {
  const d = state.drive;
  if (!d?.auth.connected) return;
  clearTimeout(d.timer);
  d.timer = setTimeout(runSync, delay);
}

async function runSync() {
  const d = state.drive;
  if (!d?.auth.connected) return;
  if (!d.auth.signedIn) return setStatus('signin');
  if (d.running) {
    d.again = true;
    return;
  }
  d.running = true;
  setStatus('syncing');
  try {
    const news = { pulled: 0, removed: 0, conflicts: [] };
    do {
      d.again = false;
      const report = await syncEngine().run();
      news.pulled += report.pulled;
      news.removed += report.removed;
      news.conflicts.push(...report.conflicts);
    } while (d.again);
    localStorage.setItem('pdfscan.dropboxSynced', String(Date.now()));
    setStatus('synced');
    if (news.pulled || news.removed) refreshList();
    if (news.conflicts.length) {
      alert(`Changed on two devices: ${news.conflicts.map((t) => `“${t}”`).join(', ')}. Both versions are kept; the older one is now named “… (conflict …)”.`);
    } else if (news.pulled || news.removed) {
      toast(news.pulled && news.removed ? `${news.pulled} new or changed, ${news.removed} deleted from Dropbox` : news.pulled ? `${news.pulled} new or changed from Dropbox` : `${news.removed} deleted from Dropbox`);
    }
    if (d.index.brake.size) askBrake();
    watchDropbox();
  } catch (e) {
    console.warn('Sync stopped', e);
    if (e instanceof DropboxError && e.status === 401) {
      setStatus('signin');
    } else if (e instanceof DropboxError && e.isTemporary) {
      setStatus('waiting', navigator.onLine ? 'Dropbox is busy' : 'Offline');
      scheduleSync(60_000);
    } else if (e instanceof SyncIncomplete) {
      setStatus('error', e.message);
      if (e.report?.pulled || e.report?.removed) refreshList();
    } else {
      setStatus('error', e.message || String(e));
    }
  } finally {
    d.running = false;
  }
}

function syncEngine() {
  const d = state.drive;
  return new DropboxSync(state.store, d.index, new DropboxClient((force) => d.auth.token(force)), { download: false, device: deviceName() });
}

/** What kind of device this is, for naming conflicts: "iPhone", "Android tablet" and so on. */
function deviceName() {
  const ua = navigator.userAgent;
  if (/iPad/.test(ua) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1)) return 'iPad';
  if (/iPhone|iPod/.test(ua)) return 'iPhone';
  if (/Android/.test(ua)) return /Mobile/.test(ua) ? 'Android phone' : 'Android tablet';
  return 'Browser';
}

function pendingChanges() {
  return new DropboxSync(state.store, state.drive.index, null).pending();
}

/** Shows the list again after Dropbox changed it, unless something else is on screen. */
function refreshList() {
  if (state.onList && !document.querySelector('.sheet-box, .dialog-box')) showList();
}

/** Many documents were deleted elsewhere: they stay here until the user decides. */
async function askBrake() {
  const d = state.drive;
  const engine = syncEngine();
  const held = engine.held();
  if (!held.length || d.asking) return;
  d.asking = true;
  const names = held.slice(0, 5).map((p) => `“${titleOf(p)}”`).join(', ') + (held.length > 5 ? ` and ${held.length - 5} more` : '');
  const ok = confirm(`${held.length} documents were deleted in Dropbox or on another device: ${names}.\n\nDelete them here too? Cancel keeps them, and they are put back in Dropbox.`);
  await engine.release(ok);
  d.asking = false;
  refreshList();
  scheduleSync(200);
}

/** While the app is open, Dropbox tells it about changes made elsewhere within seconds. */
async function watchDropbox() {
  const d = state.drive;
  if (d.watching || !d.index.cursor || document.visibilityState !== 'visible') return;
  d.watching = true;
  const cursor = d.index.cursor;
  try {
    const client = new DropboxClient(() => d.auth.token());
    const r = await client.longpoll(cursor, 90);
    d.watching = false;
    if (!d.auth.connected || document.visibilityState !== 'visible') return;
    if (r.changes) scheduleSync((r.backoff || 0) * 1000 + 200);
    else setTimeout(watchDropbox, (r.backoff || 0) * 1000);
  } catch {
    d.watching = false;
    setTimeout(watchDropbox, 30_000);
  }
}

function setStatus(status, message = '') {
  state.drive.status = status;
  state.drive.message = message;
  const line = document.querySelector('.sync-line');
  if (line) line.replaceWith(syncLine());
}

/** The line under the title: what sync is doing, and a tap to sync or sign in again. */
function syncLine() {
  const d = state.drive;
  if (!d.auth.connected) return h('span', { class: 'sync-line', hidden: true });
  const waiting = pendingChanges();
  const changes = `${waiting} ${waiting === 1 ? 'change' : 'changes'}`;
  const synced = Number(localStorage.getItem('pdfscan.dropboxSynced') || 0);
  let text;
  let action = () => runSync();
  if (d.status === 'syncing') {
    text = 'Syncing with Dropbox…';
    action = null;
  } else if (d.status === 'signin' || !d.auth.signedIn) {
    text = 'Dropbox sign-in needed · tap to sign in';
    action = () => d.auth.signIn();
  } else if (d.status === 'waiting') {
    text = `${d.message} · ${changes} waiting`;
  } else if (d.status === 'error') {
    text = `${d.message} · tap to retry`;
  } else if (waiting) {
    text = `${changes} to sync · tap to sync now`;
  } else {
    text = synced ? `Synced with Dropbox · ${formatDate(synced)}` : 'Dropbox connected';
  }
  const status = d.status === 'idle' && !d.auth.signedIn ? 'signin' : d.status;
  return h('button', { class: `sync-line ${status}`, onclick: action, disabled: !action }, icon(d.status === 'syncing' ? 'sync' : 'cloud'), text);
}

const versionNumber = (v) => Number(String(v).replace(/^pdfscan-/, '')) || 0;

/** The newest version downloaded for offline use; newer than this one if an update waits. */
async function newestDownloaded() {
  let newest = versionNumber(APP_VERSION);
  try {
    for (const key of await caches.keys()) if (key.startsWith('pdfscan-')) newest = Math.max(newest, versionNumber(key));
  } catch {}
  return newest;
}

/** Asks the website for a newer version; if there is one, installs it and restarts in it. */
async function updateApp() {
  const running = versionNumber(APP_VERSION);
  toast('Checking for an update…');
  try {
    const reg = await navigator.serviceWorker?.getRegistration();
    if (reg) {
      await reg.update();
      const worker = reg.installing || reg.waiting;
      if (worker && worker.state !== 'activated') {
        await new Promise((done) => {
          worker.addEventListener('statechange', () => (worker.state === 'activated' || worker.state === 'redundant') && done());
          setTimeout(done, 120_000);
        });
      }
    }
    if ((await newestDownloaded()) > running) {
      toast('Updating…');
      location.reload();
    } else {
      toast(`PDF Scan is up to date (version ${running})`);
    }
  } catch (e) {
    toast(navigator.onLine ? 'The update check did not work. Try again later.' : 'No connection: can’t check for an update.');
  }
}

async function syncMenu() {
  const d = state.drive;
  const running = versionNumber(APP_VERSION);
  const newest = await newestDownloaded();
  const note = newest > running ? `PDF Scan version ${running} · version ${newest} is ready` : `PDF Scan version ${running}`;
  const update = [newest > running ? `Update to version ${newest}` : 'Check for update', 'sync', updateApp];
  if (!d.auth.connected) {
    actionSheet('PDF Scan', [
      ['Connect Dropbox', 'cloud', () => {
        if (confirm('PDF Scan keeps your documents and folders in step with its own folder in your Dropbox, inside “Apps”, and with your other devices, while the app is open. Documents from Dropbox are fetched when you open them. It can’t see anything else in your Dropbox.\n\nContinue to Dropbox?')) d.auth.signIn();
      }],
      update,
    ], note);
    return;
  }
  actionSheet('PDF Scan', [
    ['Sync now', 'sync', () => (d.auth.signedIn ? runSync() : d.auth.signIn())],
    ['Disconnect Dropbox', 'close', async () => {
      if (!confirm('Stop syncing? Everything in Dropbox stays there. Documents that were only in Dropbox and never opened here are removed from this list.')) return;
      d.auth.disconnect();
      d.index.clear();
      await state.store.removeCloudOnly();
      setStatus('idle');
      showList('Dropbox disconnected');
    }, 'danger'],
    update,
  ], note);
}

// --- Start ---

/**
 * Dropbox returns Android sign-ins here too (the address registered for both). Such an answer
 * has a state starting with "android." and is handed on to the Android app.
 */
function handOffToAndroid() {
  const params = new URLSearchParams(location.search);
  if (!params.get('state')?.startsWith('android.')) return false;
  const query = new URLSearchParams();
  for (const key of ['code', 'state', 'error']) if (params.has(key)) query.set(key, params.get(key));
  const scheme = `db-${DROPBOX_APP_KEY}`;
  const intent = `intent://1/connect?${query}#Intent;scheme=${scheme};package=com.example.pdfscan;end`;
  const direct = `${scheme}://1/connect?${query}`;
  app.replaceChildren(h('div', { class: 'screen handoff' },
    h('h1', {}, 'Back to PDF Scan'),
    h('p', {}, params.has('code') ? 'Dropbox is connected. Tap below to finish in the PDF Scan app.' : 'Dropbox did not connect. Tap below to return to the PDF Scan app.'),
    h('a', { class: 'primary big button', href: intent }, 'Open PDF Scan'),
    h('p', { class: 'small' }, 'If nothing happens: ', h('a', { href: direct }, 'try this link'), '.')));
  setTimeout(() => location.assign(intent), 300);
  return true;
}

async function main() {
  if (handOffToAndroid()) return;
  try {
    state.store = await Store.open(await IdbBackend.open());
  } catch (e) {
    app.replaceChildren(h('p', { class: 'empty' }, 'This browser does not allow storing documents. In Safari, turn off Private Browsing.'));
    console.error(e);
    return;
  }
  await setUpSync();
  showList();
  // Only on the real site: on a test server, cached files would hide changes.
  if ('serviceWorker' in navigator && location.protocol === 'https:') {
    navigator.serviceWorker.register('sw.js').catch((e) => console.warn('Offline use not available', e));
  }
}

main();
