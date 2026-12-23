// Two-way Dropbox sync: the app's Dropbox folder (Apps › <app name>) is the shared copy of every
// device's documents. The rules are written down in SYNC.md, next to the Android app.

const API = 'https://api.dropboxapi.com/2';
const CONTENT = 'https://content.dropboxapi.com/2';
const AUTHORIZE = 'https://www.dropbox.com/oauth2/authorize';
const TOKEN = 'https://api.dropboxapi.com/oauth2/token';

const isWithin = (path, folder) => !folder || path === folder || path.startsWith(folder + '/');
/** Where a local path lives in the app folder. */
export const remoteOf = (path) => `/${path}`;

export class DropboxError extends Error {
  constructor(status, summary, message = summary) {
    super(message);
    this.status = status;
    this.summary = summary;
  }
  get isTemporary() {
    return this.status === 0 || this.status === 429 || this.status >= 500;
  }
}

/** Raised by a run that finished but had to leave items out. */
export class SyncIncomplete extends Error {
  constructor(message, report = null) {
    super(message);
    this.report = report;
  }
}

const lower = (path) => path.toLowerCase();
/** Where a Dropbox path lives here, before taking local folder names into account. */
const localOf = (remote) => remote.replace(/^\//, '');
const join = (folder, name) => (folder ? `${folder}/${name}` : name);
const remoteParent = (remote) => remote.slice(0, Math.max(0, remote.lastIndexOf('/')));
const depth = (path) => path.split('/').length;

/**
 * What this device knows about each item's copy in Dropbox: path -> {id, remote, rev, hash}. An
 * entry with no id is a reservation for an upload in progress; it moves with its item. Also the
 * cursor for "changes since", the trash of local deletions, and ids held back by the deletion
 * brake. Kept as JSON in [storage] (localStorage, or a Map-like object in tests).
 */
export class SyncIndex {
  constructor(storage, key = 'pdfscan.dropbox') {
    this.storage = storage;
    this.key = key;
    const saved = JSON.parse(storage.getItem(key) || '{}');
    this.entries = new Map(Object.entries(saved.entries || {}));
    this.trash = new Set(saved.trash || []);
    this.brake = new Set(saved.brake || []);
    this.cursor = saved.cursor ?? null;
  }

  save() {
    this.storage.setItem(this.key, JSON.stringify({
      entries: Object.fromEntries(this.entries), trash: [...this.trash], brake: [...this.brake], cursor: this.cursor,
    }));
  }

  entry(path) {
    return this.entries.get(path) ?? null;
  }

  set(path, entry) {
    this.entries.set(path, entry);
    this.save();
  }

  pathOfToken(token) {
    for (const [p, e] of this.entries) if (e.token === token) return p;
    return null;
  }

  pathOfId(id) {
    for (const [p, e] of this.entries) if (e.id === id) return p;
    return null;
  }

  hasId(id) {
    return this.pathOfId(id) !== null;
  }

  /** The local path of the item last seen at [remote] in Dropbox. */
  pathOfRemote(remote) {
    for (const [p, e] of this.entries) if (e.id && lower(e.remote) === lower(remote)) return p;
    return null;
  }

  /** Drops the link for [path] and everything in it, so they are uploaded afresh. */
  forget(path) {
    for (const p of [...this.entries.keys()]) if (isWithin(p, path)) this.entries.delete(p);
    this.save();
  }

  /** Drops the link for [path] only. */
  forgetOne(path) {
    this.entries.delete(path);
    this.save();
  }

  /** After a folder moved in Dropbox, its contents' remote paths moved with it. */
  movedRemote(from, to) {
    for (const [p, e] of this.entries) {
      if (e.id && (lower(e.remote) === lower(from) || lower(e.remote).startsWith(lower(from) + '/'))) {
        this.entries.set(p, { ...e, remote: to + e.remote.slice(from.length) });
      }
    }
    this.save();
  }

  /** Called by the store when [from] (and everything in it) becomes [to]. */
  relocated(from, to) {
    const moved = [...this.entries].filter(([p]) => isWithin(p, from));
    moved.forEach(([p]) => this.entries.delete(p));
    moved.forEach(([p, e]) => this.entries.set(to + p.slice(from.length), e));
    this.save();
  }

  /** Called by the store when the user deletes [path] (and everything in it). */
  deleted(path) {
    const gone = [...this.entries].filter(([p]) => isWithin(p, path));
    for (const [, e] of gone) {
      if (e.id) this.trash.add(e.id);
      if (e.id) this.brake.delete(e.id);
    }
    gone.forEach(([p]) => this.entries.delete(p));
    this.save();
  }

  markTrashed(id) {
    this.trash.delete(id);
    this.save();
  }

  setCursor(cursor) {
    this.cursor = cursor;
    this.save();
  }

  clear() {
    this.entries.clear();
    this.trash.clear();
    this.brake.clear();
    this.cursor = null;
    this.save();
  }
}

/** Dropbox's content hash: SHA-256 over the SHA-256 of each 4 MiB block, in hex. */
export async function dropboxHash(blob) {
  const BLOCK = 4 * 1024 * 1024;
  const parts = [];
  for (let i = 0; i < blob.size; i += BLOCK) {
    parts.push(new Uint8Array(await crypto.subtle.digest('SHA-256', await blob.slice(i, i + BLOCK).arrayBuffer())));
  }
  const all = new Uint8Array(parts.length * 32);
  parts.forEach((part, i) => all.set(part, i * 32));
  return [...new Uint8Array(await crypto.subtle.digest('SHA-256', all))].map((b) => b.toString(16).padStart(2, '0')).join('');
}

/** Dropbox wants its argument header in ASCII, so other letters are written as \uXXXX. */
export const headerJson = (value) =>
  JSON.stringify(value).replace(/[\u007f-\uffff]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`);

/** The Dropbox API v2 calls sync needs. [token] gives an access token; force asks for a new one. */
export class DropboxClient {
  constructor(token, fetchFn = (...a) => fetch(...a)) {
    this.token = token;
    this.fetch = fetchFn;
  }

  async call(url, { arg, body, content = false, raw = false, allow = [] } = {}) {
    for (let attempt = 0; ; attempt++) {
      const headers = { Authorization: `Bearer ${await this.token(attempt > 0)}` };
      let payload;
      if (content) {
        headers['Dropbox-API-Arg'] = headerJson(arg);
        if (!raw) headers['Content-Type'] = 'application/octet-stream';
        payload = body;
      } else {
        headers['Content-Type'] = 'application/json';
        payload = JSON.stringify(arg ?? null);
      }
      let response;
      try {
        response = await this.fetch(url, { method: 'POST', headers, body: payload });
      } catch {
        throw new DropboxError(0, 'network', 'No connection to Dropbox');
      }
      if (response.status === 401 && attempt === 0) continue;
      if (response.ok) return raw ? { ok: true, blob: await response.blob() } : { ok: true, json: await response.json() };
      let summary = '';
      try {
        summary = (await response.clone().json()).error_summary || '';
      } catch {
        summary = await response.text().catch(() => '');
      }
      if (response.status === 409 && allow.some((prefix) => summary.startsWith(prefix))) return { ok: false, summary };
      if (response.status === 401) throw new DropboxError(401, 'signin', 'Dropbox sign-in needed');
      throw new DropboxError(response.status, summary, summary ? `Dropbox: ${summary}` : `Dropbox error ${response.status}`);
    }
  }

  /** Everything in the app folder, with a cursor for later changes. */
  async listFolder() {
    const r = await this.call(`${API}/files/list_folder`, { arg: { path: '', recursive: true, include_deleted: false } });
    return this.collect(r);
  }

  /** What changed since [cursor], or null if Dropbox no longer knows it (start afresh then). */
  async listChanges(cursor) {
    const r = await this.call(`${API}/files/list_folder/continue`, { arg: { cursor }, allow: ['reset'] });
    return r.ok ? this.collect(r) : null;
  }

  async collect(r) {
    const entries = [];
    for (;;) {
      for (const e of r.json.entries) {
        const tag = e['.tag'];
        entries.push({
          tag, id: e.id ?? null, path: e.path_display ?? e.path_lower, lower: e.path_lower, rev: e.rev ?? null,
          hash: e.content_hash ?? null, size: e.size ?? 0, modified: e.server_modified ? Date.parse(e.server_modified) : 0,
        });
      }
      if (!r.json.has_more) return { entries, cursor: r.json.cursor };
      r = await this.call(`${API}/files/list_folder/continue`, { arg: { cursor: r.json.cursor } });
    }
  }

  /** Waits up to [seconds] for a change after [cursor]. True if there is one. Needs no sign-in. */
  async longpoll(cursor, seconds = 120, signal) {
    let response;
    try {
      response = await this.fetch('https://notify.dropboxapi.com/2/files/list_folder/longpoll', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ cursor, timeout: seconds }), signal,
      });
    } catch {
      throw new DropboxError(0, 'network', 'No connection to Dropbox');
    }
    if (!response.ok) throw new DropboxError(response.status, 'longpoll', `Dropbox error ${response.status}`);
    const j = await response.json();
    return { changes: !!j.changes, backoff: j.backoff ?? 0 };
  }

  /** The new folder's id, or null if something is already there. */
  async createFolder(path) {
    const r = await this.call(`${API}/files/create_folder_v2`, { arg: { path, autorename: false }, allow: ['path/conflict'] });
    return r.ok ? r.json.metadata.id : null;
  }

  /** {id, rev, hash} of the new file, or null if something is already at [path]. */
  async upload(path, blob) {
    const r = await this.call(`${CONTENT}/files/upload`, {
      content: true,
      body: blob,
      arg: { path, mode: 'add', autorename: false, mute: true },
      allow: ['path/conflict'],
    });
    return r.ok ? { id: r.json.id, rev: r.json.rev, hash: r.json.content_hash } : null;
  }

  /** The current contents of a file. */
  async download(id) {
    const r = await this.call(`${CONTENT}/files/download`, { content: true, body: undefined, arg: { path: id }, raw: true });
    return r.blob;
  }

  /** {id, folder}, or null if nothing is at [path]. */
  async metadata(path) {
    const r = await this.call(`${API}/files/get_metadata`, { arg: { path }, allow: ['path/not_found'] });
    return r.ok ? { id: r.json.id, folder: r.json['.tag'] === 'folder' } : null;
  }

  /** 'ok', 'missing' if the item is gone, or 'conflict' if something is already at [to]. */
  async move(id, to) {
    const r = await this.call(`${API}/files/move_v2`, {
      arg: { from_path: id, to_path: to, autorename: false, allow_ownership_transfer: false },
      allow: ['from_lookup/not_found', 'to/conflict'],
    });
    if (r.ok) return 'ok';
    return r.summary.startsWith('from_lookup') ? 'missing' : 'conflict';
  }

  /** Moves the item to Dropbox's deleted files, where it can be restored for a while. */
  async remove(id) {
    await this.call(`${API}/files/delete_v2`, { arg: { path: id }, allow: ['path_lookup/not_found'] });
  }
}

/** Dropbox ignores case, but a name's own case is worth passing on. */
const sameRemote = (a, b) => lower(a) === lower(b) && a.slice(a.lastIndexOf('/')) === b.slice(b.lastIndexOf('/'));
const isLive = (e) => e.tag === 'folder' || (e.tag === 'file' && e.lower.endsWith('.pdf'));
const pad = (n) => String(n).padStart(2, '0');
const day = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;

/**
 * Two-way sync between the store and the app's Dropbox folder, by the rules in SYNC.md.
 * [download]: fetch new documents at once (true), or keep them "in Dropbox" until opened.
 */
export class DropboxSync {
  constructor(store, index, client, { download = false, device = 'iPhone', now = () => new Date() } = {}) {
    this.store = store;
    this.index = index;
    this.client = client;
    this.download = download;
    this.device = device;
    this.now = now;
  }

  /** One run: what came from Dropbox is applied first, then this device's changes go up. */
  async run() {
    const report = { pulled: 0, removed: 0, conflicts: [], held: 0 };
    let batch = this.index.cursor ? await this.client.listChanges(this.index.cursor) : null;
    const full = !batch;
    if (full) batch = await this.client.listFolder();
    await this.pullDeletions(batch.entries, full, report);
    await this.pullItems(batch.entries, report);
    this.index.setCursor(batch.cursor);
    const skipped = await this.push();
    report.held = this.index.brake.size;
    if (skipped) throw new SyncIncomplete(`${skipped} ${skipped === 1 ? 'item' : 'items'} could not be synced: the name is taken in Dropbox`, report);
    return report;
  }

  // --- From Dropbox ---

  async pullDeletions(entries, full, report) {
    const { index, store } = this;
    const alive = new Set(entries.filter((e) => e.tag !== 'deleted').map((e) => e.id));
    const deleted = entries.filter((e) => e.tag === 'deleted').map((e) => e.lower);
    const gone = [...index.entries].filter(([, e]) => {
      if (!e.id || alive.has(e.id)) return false;
      if (full) return true;
      const r = lower(e.remote);
      return deleted.some((d) => r === d || r.startsWith(d + '/'));
    }).map(([p]) => p);

    const documents = [];
    const folders = [];
    for (const p of gone) {
      const e = index.entry(p);
      if (!store.exists(p)) {
        index.forgetOne(p);
      } else if (lower(e.remote) !== lower(remoteOf(p))) {
        index.forgetOne(p); // moved here meanwhile: edited wins, it goes up again
      } else if (store.isFolder(p)) {
        folders.push(p);
      } else {
        documents.push(p);
      }
    }
    if (!documents.length && !folders.length) return;

    const total = store.walk().filter((it) => !it.folder).length;
    const n = documents.length;
    if (index.brake.size || n > 10 || (n >= 3 && n * 4 > total)) {
      for (const p of [...documents, ...folders]) index.brake.add(index.entry(p).id);
      index.save();
      return;
    }
    for (const p of documents) {
      await store.removeLocal(p);
      index.forgetOne(p);
      report.removed++;
    }
    folders.sort((a, b) => depth(b) - depth(a));
    for (const p of folders) {
      index.forgetOne(p);
      if (!store.list(p).length) await store.removeLocal(p);
    }
  }

  async pullItems(entries, report) {
    const items = entries.filter(isLive).sort((a, b) => depth(a.lower) - depth(b.lower));
    // Known items first, so names they leave are free for new ones.
    const fresh = [];
    for (const e of items) {
      const p = this.index.pathOfId(e.id) ?? this.adoptReservation(e);
      if (p !== null) await this.updateKnown(p, e, report);
      else fresh.push(e);
    }
    for (const e of fresh) if (!this.index.hasId(e.id)) await this.addNew(e, report);
  }

  /** Our own upload whose answer got lost: the reservation at that place takes it over. */
  adoptReservation(e) {
    for (const [p, r] of this.index.entries) {
      if (!r.id && lower(r.remote) === e.lower && this.store.isFolder(p) === (e.tag === 'folder')) {
        this.index.set(p, e.tag === 'folder' ? { id: e.id, remote: r.remote } : { id: e.id, remote: r.remote, rev: e.rev, hash: e.hash });
        return p;
      }
    }
    return null;
  }

  /** Where an item from Dropbox belongs here: in its parent folder's local counterpart. */
  localTarget(e) {
    const parent = remoteParent(e.path);
    const local = parent === '' ? '' : this.store.canonical(this.index.pathOfRemote(parent) ?? localOf(parent));
    return join(local, e.path.slice(e.path.lastIndexOf('/') + 1));
  }

  /** [path], or a numbered variant no other item here has. */
  freePath(path, folder) {
    const parent = path.includes('/') ? path.slice(0, path.lastIndexOf('/')) : '';
    if (!folder) return join(parent, this.store.freeName(parent, path.slice(path.lastIndexOf('/') + 1).replace(/\.pdf$/i, '')) + '.pdf');
    for (let i = 2; ; i++) if (this.store.findCi(`${path} ${i}`) === null) return `${path} ${i}`;
  }

  async updateKnown(p, e, report) {
    const { index, store } = this;
    let entry = index.entry(p);
    if (!sameRemote(entry.remote, e.path)) {
      if (!sameRemote(entry.remote, remoteOf(p))) {
        index.set(p, { ...entry, remote: e.path }); // moved here too: this device wins
      } else {
        index.movedRemote(entry.remote, e.path);
        let target = this.localTarget(e);
        const clash = store.findCi(target);
        if (clash !== null && clash !== p) target = this.freePath(target, e.tag === 'folder');
        if (target !== p) {
          await store.ensureFolder(target.includes('/') ? target.slice(0, target.lastIndexOf('/')) : '');
          if (await store.relocateTo(p, target)) p = target;
          report.pulled++;
        }
      }
      entry = index.entry(p);
    }
    if (e.tag !== 'file' || entry.rev === e.rev) return;
    if (entry.rev && entry.hash !== e.hash) {
      await this.fetch(p, e);
      report.pulled++;
    }
    index.set(p, { ...index.entry(p), rev: e.rev, hash: e.hash });
  }

  async addNew(e, report) {
    const { index, store } = this;
    let target = this.localTarget(e);
    const here = store.findCi(target);
    if (here !== null) {
      const isFolder = store.isFolder(here);
      if (index.entry(here) || isFolder !== (e.tag === 'folder')) {
        target = this.freePath(target, e.tag === 'folder');
      } else if (isFolder) {
        index.set(here, { id: e.id, remote: e.path });
        return;
      } else {
        const blob = await store.blob(here);
        if (blob && (await dropboxHash(blob)) === e.hash) {
          index.set(here, { id: e.id, remote: e.path, rev: e.rev, hash: e.hash });
          return;
        }
        // Two different documents of one name: both kept, the newer keeps the name.
        const conflict = this.freePath(this.conflictName(here), false);
        if (store.items.get(here).modified > e.modified) {
          target = conflict;
        } else {
          await store.relocateTo(here, conflict);
        }
        report.conflicts.push(here.slice(here.lastIndexOf('/') + 1).replace(/\.pdf$/i, ''));
      }
    }
    await store.ensureFolder(target.includes('/') ? target.slice(0, target.lastIndexOf('/')) : '');
    if (e.tag === 'folder') {
      await store.ensureFolder(target);
      index.set(target, { id: e.id, remote: e.path });
    } else {
      await this.fetch(target, e);
      index.set(target, { id: e.id, remote: e.path, rev: e.rev, hash: e.hash });
    }
    report.pulled++;
  }

  conflictName(path) {
    const title = path.slice(path.lastIndexOf('/') + 1).replace(/\.pdf$/i, '');
    const folder = path.includes('/') ? path.slice(0, path.lastIndexOf('/')) : '';
    return join(folder, `${title} (conflict ${this.device} ${day(this.now())}).pdf`);
  }

  async fetch(path, e) {
    if (this.download) await this.store.putDocument(path, await this.client.download(e.id), e.modified);
    else await this.store.putCloud(path, e.size, e.modified);
  }

  /** Fetches a document kept "in Dropbox" (iPhone), for opening it. */
  async fetchNow(path) {
    const e = this.index.entry(path);
    if (!e?.id) throw new Error('This document is not in Dropbox any more.');
    const blob = await this.client.download(e.id);
    await this.store.fill(path, blob);
    return blob;
  }

  // --- To Dropbox ---

  /** Returns how many items had to wait. */
  async push() {
    const { index, client, store } = this;
    let skipped = 0;
    for (const [p, e] of [...index.entries]) if (!e.id) index.forgetOne(p); // left by an interrupted run

    for (const id of [...index.trash]) {
      await client.remove(id);
      index.markTrashed(id);
    }

    // Renames and moves, folders before their contents, so names are free for new items.
    for (const item of store.walk()) {
      const e = index.entry(item.path);
      const want = remoteOf(item.path);
      if (!e?.id || index.brake.has(e.id) || !store.exists(item.path)) continue;
      if (sameRemote(e.remote, want)) continue;
      const result = await client.move(e.id, want);
      if (result === 'ok') {
        index.movedRemote(e.remote, want); // if it moved again meanwhile, the next run follows
      } else if (result === 'missing') {
        const now = index.pathOfId(e.id);
        if (now !== null) index.forgetOne(now);
      } else {
        skipped++;
      }
    }

    // New folders and documents.
    for (const item of store.walk()) {
      if (index.entry(item.path) || !store.exists(item.path)) continue;
      if (item.cloud) {
        await store.removeLocal(item.path); // only ever in Dropbox, which no longer has it
        continue;
      }
      const want = remoteOf(item.path);
      const token = crypto.randomUUID?.() ?? `${Date.now()}-${Math.random()}`;
      index.set(item.path, { id: null, remote: want, token });
      let made = null;
      if (item.folder) {
        let id = await client.createFolder(want);
        if (id === null) {
          const there = await client.metadata(want);
          id = there?.folder && !index.hasId(there.id) ? there.id : null;
        }
        made = id && { id, remote: want };
      } else {
        const blob = await store.blob(item.path);
        const meta = blob ? await client.upload(want, blob) : null;
        made = meta && { id: meta.id, remote: want, rev: meta.rev, hash: meta.hash };
      }
      const path = index.pathOfToken(token);
      if (!made) {
        if (path !== null) index.forgetOne(path);
        skipped++; // the next pull sorts out what is there
      } else if (path === null) {
        await client.remove(made.id); // deleted while uploading
      } else {
        index.set(path, made);
      }
    }
    return skipped;
  }

  // --- Brake ---

  /** Documents held back by the deletion brake. */
  held() {
    return [...this.index.brake].map((id) => this.index.pathOfId(id)).filter((p) => p !== null && !this.store.isFolder(p));
  }

  /** The user's decision on the held deletions: delete here too, or keep (and upload again). */
  async release(deleteHere) {
    const { index, store } = this;
    const paths = [...index.brake].map((id) => index.pathOfId(id)).filter((p) => p !== null);
    paths.sort((a, b) => depth(b) - depth(a));
    for (const p of paths) {
      index.forgetOne(p);
      if (!store.exists(p)) continue;
      if (deleteHere && (!store.isFolder(p) || !store.list(p).length)) await store.removeLocal(p);
    }
    index.brake.clear();
    index.save();
  }

  /** How many items Dropbox does not match yet. */
  pending() {
    let count = this.index.trash.size;
    for (const item of this.store.walk()) {
      const e = this.index.entry(item.path);
      if (!e?.id || !sameRemote(e.remote, remoteOf(item.path))) count++;
    }
    return count;
  }
}

const base64url = (bytes) => btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

/**
 * Signs in with Dropbox by redirecting to its page and back (OAuth code flow with PKCE, no
 * secret needed). Dropbox then gives a lasting refresh token, so this happens only once.
 */
export class DropboxAuth {
  constructor({ appKey, storage = localStorage, redirectUri, navigate = (url) => location.assign(url), fetchFn = (...a) => fetch(...a) }) {
    this.appKey = appKey;
    this.storage = storage;
    this.redirectUri = redirectUri;
    this.navigate = navigate;
    this.fetch = fetchFn;
  }

  read() {
    return JSON.parse(this.storage.getItem('pdfscan.dropboxToken') || 'null');
  }

  write(t) {
    if (t) this.storage.setItem('pdfscan.dropboxToken', JSON.stringify(t));
    else this.storage.removeItem('pdfscan.dropboxToken');
  }

  get connected() {
    return this.storage.getItem('pdfscan.dropboxConnected') === '1';
  }

  get signedIn() {
    return !!this.read()?.refresh;
  }

  async signIn() {
    const verifier = base64url(crypto.getRandomValues(new Uint8Array(48)));
    const state = base64url(crypto.getRandomValues(new Uint8Array(16)));
    const challenge = base64url(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier))));
    this.storage.setItem('pdfscan.dropboxState', JSON.stringify({ state, verifier }));
    const params = new URLSearchParams({
      client_id: this.appKey,
      response_type: 'code',
      redirect_uri: this.redirectUri,
      code_challenge: challenge,
      code_challenge_method: 'S256',
      token_access_type: 'offline',
      state,
    });
    this.navigate(`${AUTHORIZE}?${params}`);
  }

  /** Reads Dropbox's answer from the address. Null if there is none, otherwise {ok, error}. */
  async takeRedirect(search, now = Date.now()) {
    const params = new URLSearchParams(search);
    if (!params.has('code') && !params.has('error')) return null;
    const sent = JSON.parse(this.storage.getItem('pdfscan.dropboxState') || 'null');
    this.storage.removeItem('pdfscan.dropboxState');
    if (!sent || params.get('state') !== sent.state) return { ok: false, error: 'state' };
    if (params.has('error')) return { ok: false, error: params.get('error') };
    const r = await this.post({
      grant_type: 'authorization_code',
      code: params.get('code'),
      code_verifier: sent.verifier,
      client_id: this.appKey,
      redirect_uri: this.redirectUri,
    });
    if (!r.ok) return { ok: false, error: r.error };
    this.write({ access: r.json.access_token, expires: now + r.json.expires_in * 1000, refresh: r.json.refresh_token });
    this.storage.setItem('pdfscan.dropboxConnected', '1');
    return { ok: true, error: null };
  }

  async post(form) {
    let response;
    try {
      response = await this.fetch(TOKEN, { method: 'POST', body: new URLSearchParams(form) });
    } catch {
      throw new DropboxError(0, 'network', 'No connection to Dropbox');
    }
    if (response.ok) return { ok: true, json: await response.json() };
    if (response.status >= 500 || response.status === 429) throw new DropboxError(response.status, 'busy', 'Dropbox is busy');
    let error = `error ${response.status}`;
    try {
      error = (await response.json()).error || error;
    } catch {}
    return { ok: false, error };
  }

  /** A valid access token, refreshed when needed or when [force] is set. */
  async token(force = false, now = Date.now()) {
    const t = this.read();
    if (!t?.refresh) throw new DropboxError(401, 'signin', 'Dropbox sign-in needed');
    if (!force && t.access && t.expires - 60_000 > now) return t.access;
    const r = await this.post({ grant_type: 'refresh_token', refresh_token: t.refresh, client_id: this.appKey });
    if (!r.ok) {
      this.write(null); // access was withdrawn, for example in Dropbox's settings
      throw new DropboxError(401, 'signin', 'Dropbox sign-in needed');
    }
    this.write({ ...t, access: r.json.access_token, expires: now + r.json.expires_in * 1000 });
    return r.json.access_token;
  }

  disconnect() {
    const t = this.read();
    if (t?.access) {
      this.fetch(`${API}/auth/token/revoke`, { method: 'POST', headers: { Authorization: `Bearer ${t.access}` } }).catch(() => {});
    }
    ['pdfscan.dropboxToken', 'pdfscan.dropboxConnected', 'pdfscan.dropboxState', 'pdfscan.dropboxSynced']
      .forEach((k) => this.storage.removeItem(k));
  }
}
