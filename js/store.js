// The folder tree of finished PDFs. Same rules as the Android app's ScanStore.kt: paths like
// "Bills/2026/Rent.pdf", "" is the top folder, folders first by name, newest documents first.

export const parentOf = (path) => (path.lastIndexOf('/') < 0 ? '' : path.slice(0, path.lastIndexOf('/')));
export const nameOf = (path) => path.slice(path.lastIndexOf('/') + 1);
export const titleOf = (path) => nameOf(path).replace(/\.pdf$/, '');
const join = (folder, name) => (folder ? `${folder}/${name}` : name);
const isWithin = (path, folder) => !folder || path === folder || path.startsWith(folder + '/');

const clean = (name) => name.trim().replace(/[\\/:*?"<>|\p{Cc}]/gu, '_') || null;

/** Also rejects "." and "..", and other names starting with a dot. */
const cleanFolderName = (name) => {
  const c = clean(name);
  return c && !c.startsWith('.') ? c : null;
};

const pad = (n) => String(n).padStart(2, '0');
const dateName = (d) =>
  `Scan ${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ` +
  `${pad(d.getHours())}.${pad(d.getMinutes())}.${pad(d.getSeconds())}`;

/**
 * Keeps records {path, folder, modified, size, blob?} in IndexedDB. Each change is one
 * transaction, so a folder and everything in it move together or not at all.
 */
export class IdbBackend {
  static open(name = 'pdfscan') {
    return new Promise((resolve, reject) => {
      const request = indexedDB.open(name, 1);
      request.onupgradeneeded = () => request.result.createObjectStore('items', { keyPath: 'path' });
      request.onsuccess = () => resolve(new IdbBackend(request.result));
      request.onerror = () => reject(request.error);
    });
  }

  constructor(db) {
    this.db = db;
  }

  /** Every record without its contents. */
  all() {
    return new Promise((resolve, reject) => {
      const found = [];
      const request = this.db.transaction('items').objectStore('items').openCursor();
      request.onsuccess = () => {
        const cursor = request.result;
        if (!cursor) return resolve(found);
        const { path, folder, modified, size, cloud } = cursor.value;
        found.push({ path, folder, modified, size, cloud: !!cloud });
        cursor.continue();
      };
      request.onerror = () => reject(request.error);
    });
  }

  blob(path) {
    return new Promise((resolve, reject) => {
      const request = this.db.transaction('items').objectStore('items').get(path);
      request.onsuccess = () => resolve(request.result?.blob ?? null);
      request.onerror = () => reject(request.error);
    });
  }

  /** Runs [work] with the object store in one read-write transaction; resolves when it is stored. */
  change(work) {
    return new Promise((resolve, reject) => {
      const tx = this.db.transaction('items', 'readwrite');
      work(tx.objectStore('items'));
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error || new Error('Not saved'));
    });
  }

  put(record) {
    return this.change((items) => items.put(record));
  }

  remove(paths) {
    return this.change((items) => paths.forEach((p) => items.delete(p)));
  }

  /** Renames each [from, to] pair, contents included. */
  rename(pairs) {
    return this.change((items) => {
      for (const [from, to] of pairs) {
        const request = items.get(from);
        request.onsuccess = () => {
          const record = request.result;
          if (!record) return;
          items.delete(from);
          items.put({ ...record, path: to });
        };
      }
    });
  }
}

/** The same as [IdbBackend], in memory, for tests. */
export class MemoryBackend {
  constructor() {
    this.records = new Map();
  }
  async all() {
    return [...this.records.values()].map(({ path, folder, modified, size, cloud }) => ({ path, folder, modified, size, cloud: !!cloud }));
  }
  async blob(path) {
    return this.records.get(path)?.blob ?? null;
  }
  async put(record) {
    this.records.set(record.path, record);
  }
  async remove(paths) {
    paths.forEach((p) => this.records.delete(p));
  }
  async rename(pairs) {
    const moved = pairs.map(([from, to]) => [to, this.records.get(from)]);
    pairs.forEach(([from]) => this.records.delete(from));
    moved.forEach(([to, record]) => record && this.records.set(to, { ...record, path: to }));
  }
}

export class Store {
  static async open(backend) {
    const store = new Store(backend);
    for (const item of await backend.all()) store.items.set(item.path, item);
    return store;
  }

  constructor(backend) {
    this.backend = backend;
    this.items = new Map(); // path -> {path, folder, modified, size, cloud}, without contents
    this.queue = Promise.resolve();
    this.index = null; // the DriveIndex, kept in step with moves and deletions
    this.onChange = null; // called after every change, to start a sync
  }

  /** Every item below [folder], each folder before its contents. */
  walk(folder = '') {
    return this.list(folder).flatMap((it) => (it.folder ? [it, ...this.walk(it.path)] : [it]));
  }

  /** Runs changes one after another, as the Android store's synchronized methods do. */
  serial(work, notify = true) {
    const result = this.queue.then(work).then((value) => {
      if (notify) this.onChange?.();
      return value;
    });
    this.queue = result.catch(() => {});
    return result;
  }

  /** Dropbox ignores case in names, so this does too. */
  exists(path) {
    return path === '' || this.findCi(path) !== null;
  }

  /** [path] with each part that exists here spelled as it is here. */
  canonical(path) {
    const parts = path ? path.split('/') : [];
    let at = '';
    for (let i = 0; i < parts.length; i++) {
      const found = this.findCi(at ? `${at}/${parts[i]}` : parts[i]);
      if (found === null) return [at, ...parts.slice(i)].filter(Boolean).join('/');
      at = found;
    }
    return at;
  }

  /** The path of the item at [path], whatever the case of its letters, or null. */
  findCi(path) {
    if (this.items.has(path)) return path;
    const l = path.toLowerCase();
    for (const p of this.items.keys()) if (p.toLowerCase() === l) return p;
    return null;
  }

  isFolder(path) {
    return path === '' || this.items.get(path)?.folder === true;
  }

  /** Folders by name, then documents with the newest first. */
  list(folder) {
    const children = [...this.items.values()].filter((it) => parentOf(it.path) === folder);
    const folders = children.filter((it) => it.folder);
    const documents = children.filter((it) => !it.folder);
    folders.sort((a, b) => nameOf(a.path).localeCompare(nameOf(b.path), undefined, { sensitivity: 'base' }));
    documents.sort((a, b) => b.modified - a.modified);
    return [...folders, ...documents];
  }

  blob(path) {
    return this.backend.blob(path);
  }

  /** Saves a new document under a date-based name in [folder] and returns its path. */
  save(folder, blob, now = new Date()) {
    return this.serial(async () => {
      const target = this.isFolder(folder) ? folder : '';
      const base = dateName(now);
      let path;
      for (let i = 1; ; i++) {
        path = join(target, i === 1 ? `${base}.pdf` : `${base} (${i}).pdf`);
        if (!this.exists(path)) break;
      }
      const record = { path, folder: false, modified: now.getTime(), size: blob.size, blob };
      await this.backend.put(record);
      this.items.set(path, { path, folder: false, modified: record.modified, size: blob.size });
      return path;
    });
  }

  /** The new folder's path, or null if the name is unusable or already taken. */
  createFolder(parent, name) {
    return this.serial(async () => {
      const c = cleanFolderName(name);
      if (c === null || !this.isFolder(parent)) return null;
      const path = join(parent, c);
      if (this.exists(path)) return null;
      const record = { path, folder: true, modified: Date.now(), size: 0 };
      await this.backend.put(record);
      this.items.set(path, record);
      return path;
    });
  }

  /**
   * [name], or "[name] 2", "[name] 3" and so on: the first that no other document in [folder]
   * has. [except] is the document being named, whose own name counts as free.
   */
  freeName(folder, name, except = null) {
    const base = clean(name);
    if (base === null) return name;
    for (let i = 1; ; i++) {
      const candidate = i === 1 ? base : `${base} ${i}`;
      const path = join(folder, `${candidate}.pdf`);
      if (path === except || !this.exists(path)) return candidate;
    }
  }

  /** The new path, or null if the name is unusable or already taken. */
  rename(path, newName) {
    return this.serial(async () => {
      const name = this.isFolder(path) ? cleanFolderName(newName) : clean(newName) && `${clean(newName)}.pdf`;
      if (!name) return null;
      const target = join(parentOf(path), name);
      return (await this.relocate(path, target)) ? target : null;
    });
  }

  /**
   * Moves [path] into [folder] and returns its new path. A document whose name is taken there
   * gets a number, as [freeName] gives; a folder whose name is taken is not moved (null).
   */
  move(path, folder) {
    return this.serial(async () => {
      if (!this.isFolder(folder) || isWithin(folder, path)) return null;
      const name = nameOf(path);
      const target = join(
        folder,
        this.isFolder(path) ? name : this.freeName(folder, name.replace(/\.pdf$/, ''), path) + '.pdf',
      );
      return (await this.relocate(path, target)) ? target : null;
    });
  }

  async relocate(from, to) {
    if (from === to) return true;
    const clash = this.findCi(to);
    if (!this.items.has(from) || (clash !== null && clash !== from)) return false;
    const pairs = [...this.items.keys()].filter((p) => isWithin(p, from)).map((p) => [p, to + p.slice(from.length)]);
    await this.backend.rename(pairs);
    const moved = pairs.map(([p, q]) => [q, { ...this.items.get(p), path: q }]);
    pairs.forEach(([p]) => this.items.delete(p));
    moved.forEach(([q, item]) => this.items.set(q, item));
    this.index?.relocated(from, to);
    return true;
  }

  // --- Changes that come from Dropbox: they don't go back as local changes ---

  quiet(work) {
    return this.serial(work, false);
  }

  /** Creates the folder [path] and any folders above it that are missing. */
  ensureFolder(path) {
    return this.quiet(async () => {
      const parts = path ? this.canonical(path).split('/') : [];
      for (let i = 1; i <= parts.length; i++) {
        const p = parts.slice(0, i).join('/');
        if (this.isFolder(p)) continue;
        if (this.items.has(p)) throw new Error(`“${p}” is a document, not a folder`);
        const record = { path: p, folder: true, modified: Date.now(), size: 0 };
        await this.backend.put(record);
        this.items.set(p, record);
      }
    });
  }

  /** Stores a document fetched from Dropbox at [path], replacing what is there. */
  putDocument(path, blob, modified) {
    return this.quiet(async () => {
      const record = { path, folder: false, modified: modified || Date.now(), size: blob.size, blob };
      await this.backend.put(record);
      this.items.set(path, { path, folder: false, modified: record.modified, size: blob.size, cloud: false });
    });
  }

  /** Lists a document that stays in Dropbox until it is opened. */
  putCloud(path, size, modified) {
    return this.quiet(async () => {
      const record = { path, folder: false, modified: modified || Date.now(), size, cloud: true };
      await this.backend.put(record);
      this.items.set(path, { ...record });
    });
  }

  /** Stores the contents of a document that was only in Dropbox. */
  fill(path, blob) {
    return this.quiet(async () => {
      const item = this.items.get(path);
      if (!item) return;
      await this.backend.put({ ...item, size: blob.size, cloud: false, blob });
      this.items.set(path, { ...item, size: blob.size, cloud: false });
    });
  }

  relocateTo(from, to) {
    return this.quiet(() => this.relocate(from, to));
  }

  /** Removes [path] (and everything in it) here only. */
  removeLocal(path) {
    return this.quiet(async () => {
      const gone = [...this.items.keys()].filter((p) => isWithin(p, path));
      await this.backend.remove(gone);
      gone.forEach((p) => this.items.delete(p));
    });
  }

  /** Removes documents that were only listed from Dropbox (after disconnecting). */
  removeCloudOnly() {
    return this.quiet(async () => {
      const gone = [...this.items.values()].filter((it) => it.cloud).map((it) => it.path);
      await this.backend.remove(gone);
      gone.forEach((p) => this.items.delete(p));
    });
  }

  /** Deletes a document, or a folder with everything in it. */
  delete(path) {
    return this.serial(async () => {
      if (!path) throw new Error('The top folder cannot be deleted');
      const gone = [...this.items.keys()].filter((p) => isWithin(p, path));
      await this.backend.remove(gone);
      gone.forEach((p) => this.items.delete(p));
      if (gone.length) this.index?.deleted(path);
      return gone.length > 0;
    });
  }
}
