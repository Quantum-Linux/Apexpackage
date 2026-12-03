/**
 * storage/file-store.js — durable JSON metadata store.
 *
 * A single JSON document with atomic replace-on-write and an in-process mutex
 * is enough for a packaging service's metadata and keeps the deployment
 * dependency free (works in containers, on Fly.io, and in Android dev
 * environments). The interface is deliberately small so an APEX Database
 * backed implementation can replace it without touching callers.
 */
import fs from 'node:fs';
import path from 'node:path';

export class FileStore {
  /** @param {{ dir: string, collections?: string[], fileName?: string }} opts */
  constructor(opts) {
    this.dir = opts.dir;
    this.file = path.join(opts.dir, opts.fileName ?? 'apex-package.json');
    this.collections = opts.collections ?? ['users', 'apiKeys', 'projects', 'uploads', 'builds', 'packages', 'deployments', 'audit'];
    fs.mkdirSync(this.dir, { recursive: true });
    /** @type {Record<string, Record<string, any>>} */
    this.data = this.load();
    this.queue = Promise.resolve();
  }

  load() {
    /** @type {Record<string, Record<string, any>>} */
    const empty = {};
    for (const c of this.collections) empty[c] = {};
    if (!fs.existsSync(this.file)) return empty;
    try {
      const parsed = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      for (const c of this.collections) parsed[c] = parsed[c] ?? {};
      return parsed;
    } catch (err) {
      // A corrupt metadata file must not take the service down silently: keep a
      // backup and start clean, reporting through stderr.
      const backup = `${this.file}.corrupt-${Date.now()}`;
      fs.copyFileSync(this.file, backup);
      console.error(`[apex-package] metadata store was unreadable (${(err && err.message) || err}); backed up to ${backup}`);
      return empty;
    }
  }

  /**
   * Serialise mutations so concurrent requests cannot interleave writes.
   * @template T
   * @param {() => T} fn
   * @returns {Promise<T>}
   */
  transaction(fn) {
    const run = this.queue.then(() => {
      const result = fn();
      this.persist();
      return result;
    });
    this.queue = run.catch(() => undefined);
    return run;
  }

  persist() {
    const tmp = `${this.file}.tmp-${process.pid}`;
    fs.writeFileSync(tmp, JSON.stringify(this.data, null, 2));
    fs.renameSync(tmp, this.file);
  }

  /** @param {string} collection @param {string} id */
  get(collection, id) {
    return this.data[collection]?.[id] ?? null;
  }

  /** @param {string} collection */
  list(collection) {
    return Object.values(this.data[collection] ?? {});
  }

  /** @param {string} collection @param {string} id @param {Record<string, any>} value */
  set(collection, id, value) {
    this.data[collection] = this.data[collection] ?? {};
    this.data[collection][id] = value;
    return value;
  }

  /** @param {string} collection @param {string} id */
  delete(collection, id) {
    if (!this.data[collection]) return false;
    if (!(id in this.data[collection])) return false;
    delete this.data[collection][id];
    return true;
  }

  /**
   * @template T
   * @param {string} collection
   * @param {(item: T) => boolean} [predicate]
   * @returns {T[]}
   */
  find(collection, predicate) {
    const items = /** @type {T[]} */ (this.list(collection));
    return predicate ? items.filter(predicate) : items;
  }
}

/** @param {string} prefix */
export function newId(prefix) {
  const rand = Math.random().toString(36).slice(2, 10);
  return `${prefix}_${Date.now().toString(36)}${rand}`;
}
