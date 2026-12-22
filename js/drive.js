// Google Drive sync, one way: Drive is made to match the documents on this device. The same
// rules as the Android app's DriveSync.kt. Only files this app created are visible to it
// (drive.file scope), and nothing in Drive is ever copied back.

import { parentOf, nameOf } from './store.js';

const API = 'https://www.googleapis.com/drive/v3/files';
const UPLOAD = 'https://www.googleapis.com/upload/drive/v3/files';
const FOLDER_TYPE = 'application/vnd.google-apps.folder';
const PDF_TYPE = 'application/pdf';
export const SCOPE = 'https://www.googleapis.com/auth/drive.file';
export const ROOT_NAME = 'PDF Scan iPhone';

const isWithin = (path, folder) => !folder || path === folder || path.startsWith(folder + '/');

export class DriveError extends Error {
  constructor(status, reason, message) {
    super(message);
    this.status = status;
    this.reason = reason;
  }
  get isTemporary() {
    return this.status === 429 || this.status >= 500 || this.status === 0 ||
      ['rateLimitExceeded', 'userRateLimitExceeded'].includes(this.reason);
  }
}

/**
 * What is known about each item's copy in Drive: path -> {id, created, name, parent}. The id is
 * reserved before uploading, so an interrupted upload is repeated without making a duplicate.
 * Kept as JSON in [storage] (localStorage, or a Map-like object in tests).
 */
export class DriveIndex {
  constructor(storage, key = 'pdfscan.drive') {
    this.storage = storage;
    this.key = key;
    const saved = JSON.parse(storage.getItem(key) || '{}');
    this.entries = new Map(Object.entries(saved.entries || {}));
    this.trash = new Set(saved.trash || []);
  }

  save() {
    this.storage.setItem(this.key, JSON.stringify({ entries: Object.fromEntries(this.entries), trash: [...this.trash] }));
  }

  entry(path) {
    return this.entries.get(path) ?? null;
  }

  reserve(path, id) {
    if (!this.entries.has(path)) this.entries.set(path, { id, created: false, name: '', parent: null });
    this.save();
    return this.entries.get(path);
  }

  /** Records what Drive now holds. Found by id, as the path may have changed meanwhile. */
  markSynced(id, name, parent) {
    for (const [path, e] of this.entries) {
      if (e.id === id) {
        this.entries.set(path, { id, created: true, name, parent });
        this.save();
        return;
      }
    }
  }

  /** Drops the link for [path] and everything in it, so they are uploaded afresh. */
  forget(path) {
    for (const p of [...this.entries.keys()]) if (isWithin(p, path)) this.entries.delete(p);
    this.save();
  }

  /** Called by the store when [from] (and everything in it) becomes [to]. */
  relocated(from, to) {
    const moved = [...this.entries].filter(([p]) => isWithin(p, from));
    moved.forEach(([p]) => this.entries.delete(p));
    moved.forEach(([p, e]) => this.entries.set(to + p.slice(from.length), e));
    this.save();
  }

  /** Called by the store when [path] (and everything in it) is deleted. */
  deleted(path) {
    const gone = [...this.entries].filter(([p]) => isWithin(p, path));
    // Trashing a folder in Drive covers its contents, except items Drive may hold elsewhere.
    for (const [p, e] of gone) {
      if (p === path || !e.created || e.parent !== this.entries.get(parentOf(p))?.id) this.trash.add(e.id);
    }
    gone.forEach(([p]) => this.entries.delete(p));
    this.save();
  }

  markTrashed(id) {
    this.trash.delete(id);
    this.save();
  }

  clear() {
    this.entries.clear();
    this.trash.clear();
    this.save();
  }
}

/** Google Drive REST API v3 with an access token. [fetchFn] is replaceable for tests. */
export class DriveClient {
  constructor(token, fetchFn = (...a) => fetch(...a)) {
    this.token = token;
    this.fetch = fetchFn;
  }

  async request(method, url, { json, body, type, allowed = 0 } = {}) {
    const headers = { Authorization: `Bearer ${this.token}` };
    if (json !== undefined) {
      headers['Content-Type'] = 'application/json; charset=UTF-8';
      body = JSON.stringify(json);
    } else if (type) {
      headers['Content-Type'] = type;
    }
    let response;
    try {
      response = await this.fetch(url, { method, headers, body });
    } catch (e) {
      throw new DriveError(0, 'network', 'No connection to Google Drive');
    }
    if (response.ok || response.status === allowed) return response;
    let error = {};
    try {
      error = (await response.json()).error || {};
    } catch {}
    throw new DriveError(response.status, error.errors?.[0]?.reason || '', error.message || `Google Drive error ${response.status}`);
  }

  async newId() {
    const r = await this.request('GET', `${API}/generateIds?count=1&space=drive&type=files`);
    return (await r.json()).ids[0];
  }

  /** {name, parent, trashed}, or null if it does not exist (for this app). */
  async get(id) {
    const r = await this.request('GET', `${API}/${id}?fields=name,parents,trashed`, { allowed: 404 });
    if (r.status === 404) return null;
    const j = await r.json();
    return { name: j.name, parent: j.parents?.[0] ?? null, trashed: !!j.trashed };
  }

  /** A folder if [blob] is null. False if [id] already exists. */
  async create(id, name, parent, blob) {
    const metadata = { id, name, mimeType: blob ? PDF_TYPE : FOLDER_TYPE };
    if (parent) metadata.parents = [parent];
    if (!blob) {
      return (await this.request('POST', `${API}?fields=id`, { json: metadata, allowed: 409 })).status !== 409;
    }
    const boundary = `pdfscan${Math.random().toString(36).slice(2)}`;
    const body = new Blob([
      `--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${JSON.stringify(metadata)}\r\n`,
      `--${boundary}\r\nContent-Type: ${PDF_TYPE}\r\n\r\n`, blob, `\r\n--${boundary}--`,
    ]);
    const r = await this.request('POST', `${UPLOAD}?uploadType=multipart&fields=id`,
      { body, type: `multipart/related; boundary=${boundary}`, allowed: 409 });
    return r.status !== 409;
  }

  /** False if the item no longer exists. */
  async update(id, name, oldParent, newParent) {
    let url = `${API}/${id}?fields=id`;
    if (oldParent !== newParent) {
      if (newParent) url += `&addParents=${newParent}`;
      if (oldParent) url += `&removeParents=${oldParent}`;
    }
    return (await this.request('PATCH', url, { json: { name }, allowed: 404 })).status !== 404;
  }

  async trash(id) {
    await this.request('PATCH', `${API}/${id}?fields=id`, { json: { trashed: true }, allowed: 404 });
  }
}

/** Makes Drive match the store's folder tree. Never changes local documents. */
export class DriveSync {
  constructor(store, index, drive) {
    this.store = store;
    this.index = index;
    this.drive = drive;
  }

  async run() {
    await this.recreateMissingFolders();
    await this.push('', true);
    for (const item of this.store.walk()) await this.push(item.path, item.folder);
    for (const id of [...this.index.trash]) {
      await this.drive.trash(id);
      this.index.markTrashed(id);
    }
  }

  /** Without this, documents would silently be uploaded into a folder in Drive's trash. */
  async recreateMissingFolders() {
    const folders = ['', ...this.store.walk().filter((it) => it.folder).map((it) => it.path)];
    for (const path of folders) {
      const e = this.index.entry(path);
      if (!e?.created) continue;
      const remote = await this.drive.get(e.id);
      if (!remote || remote.trashed) this.index.forget(path);
    }
  }

  async push(path, isFolder) {
    const name = path === '' ? ROOT_NAME : nameOf(path);
    // A missing parent means the tree changed meanwhile; that starts another run.
    const parent = path === '' ? null : this.index.entry(parentOf(path))?.id;
    if (path !== '' && !parent) return;
    if (!this.store.exists(path)) return;
    let e = this.index.entry(path) ?? this.index.reserve(path, await this.drive.newId());

    if (!e.created) {
      let blob = null;
      if (!isFolder) {
        blob = await this.store.blob(path);
        if (!blob) return;
      }
      if (await this.drive.create(e.id, name, parent, blob)) {
        this.index.markSynced(e.id, name, parent);
        return;
      }
      // An earlier, interrupted run did create it, perhaps under another name.
      const remote = await this.drive.get(e.id);
      if (!remote) return;
      e = { id: e.id, created: true, name: remote.name, parent: remote.parent };
      this.index.markSynced(e.id, e.name, e.parent);
    }

    // The top folder may be moved or renamed in Drive, so only its existence matters.
    if (path === '' || (e.name === name && e.parent === parent)) return;
    if (await this.drive.update(e.id, name, e.parent, parent)) {
      this.index.markSynced(e.id, name, parent);
    } else {
      this.index.forget(path);
      await this.push(path, isFolder);
    }
  }

  /** How many items Drive does not match yet. */
  pending() {
    let count = this.index.trash.size;
    const rootId = this.index.entry('')?.id;
    if (!this.index.entry('')?.created) count++;
    for (const item of this.store.walk()) {
      const e = this.index.entry(item.path);
      const parent = parentOf(item.path) === '' ? rootId : this.index.entry(parentOf(item.path))?.id;
      if (!e?.created || e.name !== nameOf(item.path) || e.parent !== parent) count++;
    }
    return count;
  }
}

/**
 * Signs in with Google by redirecting to its consent page and back (OAuth implicit flow), which
 * also works in an iPhone Home Screen app, where pop-ups don't. Tokens last about an hour.
 */
export class DriveAuth {
  constructor({ clientId, storage = localStorage, redirectUri, navigate = (url) => location.assign(url) }) {
    this.clientId = clientId;
    this.storage = storage;
    this.redirectUri = redirectUri;
    this.navigate = navigate;
  }

  get connected() {
    return this.storage.getItem('pdfscan.driveConnected') === '1';
  }

  /** The current token, or null if there is none or it runs out within a minute. */
  token(now = Date.now()) {
    const t = JSON.parse(this.storage.getItem('pdfscan.driveToken') || 'null');
    return t && t.expires - 60_000 > now ? t.value : null;
  }

  dropToken() {
    this.storage.removeItem('pdfscan.driveToken');
  }

  /** Leaves the app for Google's sign-in. [silent] only works if access was granted before. */
  signIn(silent = false) {
    const state = Array.from(crypto.getRandomValues(new Uint8Array(16)), (b) => b.toString(16).padStart(2, '0')).join('');
    this.storage.setItem('pdfscan.driveState', JSON.stringify({ state, silent }));
    const params = new URLSearchParams({
      client_id: this.clientId,
      redirect_uri: this.redirectUri,
      response_type: 'token',
      scope: SCOPE,
      include_granted_scopes: 'true',
      state,
    });
    if (silent) params.set('prompt', 'none');
    this.navigate(`https://accounts.google.com/o/oauth2/v2/auth?${params}`);
  }

  /**
   * Reads Google's answer from the address after the redirect. Returns null if the address has
   * none, otherwise {ok, silent, error}.
   */
  takeRedirect(hash, now = Date.now()) {
    const params = new URLSearchParams(hash.replace(/^#/, ''));
    if (!params.has('access_token') && !params.has('error')) return null;
    const sent = JSON.parse(this.storage.getItem('pdfscan.driveState') || 'null');
    this.storage.removeItem('pdfscan.driveState');
    if (!sent || params.get('state') !== sent.state) return { ok: false, silent: false, error: 'state' };
    if (params.has('error')) return { ok: false, silent: sent.silent, error: params.get('error') };
    if (!params.get('scope')?.split(' ').includes(SCOPE)) return { ok: false, silent: sent.silent, error: 'scope' };
    const expires = now + Number(params.get('expires_in') || 3600) * 1000;
    this.storage.setItem('pdfscan.driveToken', JSON.stringify({ value: params.get('access_token'), expires }));
    this.storage.setItem('pdfscan.driveConnected', '1');
    return { ok: true, silent: sent.silent, error: null };
  }

  disconnect() {
    const t = this.token();
    if (t) fetch(`https://oauth2.googleapis.com/revoke?token=${encodeURIComponent(t)}`, { method: 'POST' }).catch(() => {});
    ['pdfscan.driveToken', 'pdfscan.driveConnected', 'pdfscan.driveState', 'pdfscan.driveSynced', 'pdfscan.driveSilentTry']
      .forEach((k) => this.storage.removeItem(k));
  }
}
