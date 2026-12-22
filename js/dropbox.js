// Dropbox sync, one way: the app's Dropbox folder (Apps › <app name>) is made to match the
// documents on this device. Nothing in Dropbox is ever copied back or changes local documents.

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
export class SyncIncomplete extends Error {}

/**
 * What is known about each item's copy in Dropbox: path -> {id, remote, token}. An entry with
 * no id is a reservation for an upload in progress; it moves with its item like any other.
 * Kept as JSON in [storage] (localStorage, or a Map-like object in tests).
 */
export class SyncIndex {
  constructor(storage, key = 'pdfscan.dropbox') {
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

  set(path, entry) {
    this.entries.set(path, entry);
    this.save();
  }

  pathOfToken(token) {
    for (const [p, e] of this.entries) if (e.token === token) return p;
    return null;
  }

  hasId(id) {
    for (const e of this.entries.values()) if (e.id === id) return true;
    return false;
  }

  /** Drops the link for [path] and everything in it, so they are uploaded afresh. */
  forget(path) {
    for (const p of [...this.entries.keys()]) if (isWithin(p, path)) this.entries.delete(p);
    this.save();
  }

  /** After a folder moved in Dropbox, its contents' remote paths moved with it. */
  movedRemote(from, to) {
    for (const [p, e] of this.entries) {
      if (e.remote === from || e.remote?.startsWith(from + '/')) this.entries.set(p, { ...e, remote: to + e.remote.slice(from.length) });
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

  /** Called by the store when [path] (and everything in it) is deleted. */
  deleted(path) {
    const gone = [...this.entries].filter(([p]) => isWithin(p, path));
    for (const [, e] of gone) if (e.id) this.trash.add(e.id);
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

/** Dropbox wants its argument header in ASCII, so other letters are written as \uXXXX. */
export const headerJson = (value) =>
  JSON.stringify(value).replace(/[\u007f-\uffff]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`);

/** The Dropbox API v2 calls sync needs. [token] gives an access token; force asks for a new one. */
export class DropboxClient {
  constructor(token, fetchFn = (...a) => fetch(...a)) {
    this.token = token;
    this.fetch = fetchFn;
  }

  async call(url, { arg, body, content = false, allow = [] } = {}) {
    for (let attempt = 0; ; attempt++) {
      const headers = { Authorization: `Bearer ${await this.token(attempt > 0)}` };
      let payload;
      if (content) {
        headers['Dropbox-API-Arg'] = headerJson(arg);
        headers['Content-Type'] = 'application/octet-stream';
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
      if (response.ok) return { ok: true, json: await response.json() };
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

  /** Everything in the app folder: id -> {path, lower, folder}. */
  async listAll() {
    const found = new Map();
    let r = await this.call(`${API}/files/list_folder`, { arg: { path: '', recursive: true, include_deleted: false } });
    for (;;) {
      for (const e of r.json.entries) {
        if (e['.tag'] === 'deleted') continue;
        found.set(e.id, { path: e.path_display, lower: e.path_lower, folder: e['.tag'] === 'folder' });
      }
      if (!r.json.has_more) return found;
      r = await this.call(`${API}/files/list_folder/continue`, { arg: { cursor: r.json.cursor } });
    }
  }

  /** The new folder's id, or null if something is already there. */
  async createFolder(path) {
    const r = await this.call(`${API}/files/create_folder_v2`, { arg: { path, autorename: false }, allow: ['path/conflict'] });
    return r.ok ? r.json.metadata.id : null;
  }

  /** The file's id, or null if something is already there and [overwrite] is false. */
  async upload(path, blob, overwrite) {
    const r = await this.call(`${CONTENT}/files/upload`, {
      content: true,
      body: blob,
      arg: { path, mode: overwrite ? 'overwrite' : 'add', autorename: false, mute: true },
      allow: overwrite ? [] : ['path/conflict'],
    });
    return r.ok ? r.json.id : null;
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

/** Makes the app folder match the store's folder tree. Never changes local documents. */
export class DropboxSync {
  constructor(store, index, client) {
    this.store = store;
    this.index = index;
    this.client = client;
  }

  async run() {
    const { index, client, store } = this;
    let skipped = 0;
    let remote = await client.listAll();
    this.reconcile(remote);

    // Deletions first, so a new document can take the name of a deleted one.
    if (index.trash.size) {
      for (const id of [...index.trash]) {
        if (remote.has(id)) await client.remove(id);
        index.markTrashed(id);
      }
      remote = await client.listAll();
      this.reconcile(remote);
    }

    // Then renames and moves, folders before their contents, so names are free for new items.
    for (const item of store.walk()) {
      const e = index.entry(item.path);
      const want = remoteOf(item.path);
      if (!e?.id || e.remote === want || !store.exists(item.path)) continue;
      const result = await client.move(e.id, want);
      if (result === 'ok') {
        index.movedRemote(e.remote, want); // if it moved again meanwhile, the next run follows
      } else if (result === 'missing') {
        const now = [...index.entries].find(([, x]) => x.id === e.id)?.[0];
        if (now !== undefined) index.forget(now);
      } else {
        skipped++;
      }
    }

    // Then new folders and documents.
    for (const item of store.walk()) {
      if (index.entry(item.path) || !store.exists(item.path)) continue;
      const want = remoteOf(item.path);
      const token = crypto.randomUUID?.() ?? `${Date.now()}-${Math.random()}`;
      index.set(item.path, { id: null, remote: want, token });
      let id;
      if (item.folder) {
        id = await client.createFolder(want);
        if (id === null) {
          const there = await client.metadata(want);
          id = there?.folder && !index.hasId(there.id) ? there.id : null;
        }
      } else {
        const blob = await store.blob(item.path);
        id = blob ? await client.upload(want, blob, false) : null;
        if (blob && id === null) {
          // Left by an interrupted earlier run, or put there by hand: replaced, unless it is ours.
          const there = await client.metadata(want);
          id = there && !there.folder && !index.hasId(there.id) ? await client.upload(want, blob, true) : null;
        }
      }
      const path = index.pathOfToken(token);
      if (id === null) {
        if (path !== null) index.forget(path);
        skipped++;
      } else if (path === null) {
        // Deleted while uploading.
        await client.remove(id);
      } else {
        index.set(path, { id, remote: want });
      }
    }
    if (skipped) throw new SyncIncomplete(`${skipped} ${skipped === 1 ? 'item' : 'items'} could not be synced: the name is taken in Dropbox`);
  }

  /**
   * Entries whose copy is gone are uploaded again; ones moved in Dropbox are moved back. A
   * reservation left by an interrupted run takes over what that run left at its place, if anything.
   */
  reconcile(remote) {
    const tracked = new Set([...this.index.entries.values()].map((e) => e.id).filter(Boolean));
    const untracked = new Map([...remote].filter(([id]) => !tracked.has(id)).map(([id, it]) => [it.lower, { id, folder: it.folder }]));
    for (const [path, e] of [...this.index.entries]) {
      if (!e.id) {
        const left = untracked.get(e.remote.toLowerCase());
        if (left && left.folder === this.store.isFolder(path)) this.index.entries.set(path, { id: left.id, remote: e.remote });
        else this.index.entries.delete(path);
      } else if (!remote.has(e.id)) {
        this.index.entries.delete(path);
      } else if (remote.get(e.id).lower !== e.remote.toLowerCase()) {
        this.index.entries.set(path, { ...e, remote: remote.get(e.id).path });
      }
    }
    this.index.save();
  }

  /** How many items Dropbox does not match yet. */
  pending() {
    let count = this.index.trash.size;
    for (const item of this.store.walk()) {
      const e = this.index.entry(item.path);
      if (!e?.id || e.remote !== remoteOf(item.path)) count++;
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
