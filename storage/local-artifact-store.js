/**
 * storage/local-artifact-store.js — content addressed artifact storage.
 *
 * Artifacts are written under <artifactDir>/<packageId>/<sha256>.apex with a
 * sidecar metadata file, and are only served through access-controlled API
 * routes (never as static files).
 */
import fs from 'node:fs';
import path from 'node:path';
import { sha256Hex } from '../formats/binary.js';

export class LocalArtifactStore {
  /** @param {{ dir: string }} opts */
  constructor(opts) {
    this.dir = opts.dir;
    fs.mkdirSync(this.dir, { recursive: true });
  }

  /**
   * @param {{ packageId: string, buffer: Buffer, meta?: Record<string, unknown> }} input
   */
  write(input) {
    const digest = sha256Hex(input.buffer);
    const dir = path.join(this.dir, input.packageId);
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, `${digest.slice(0, 16)}.apex`);
    fs.writeFileSync(file, input.buffer);
    const metaPath = `${file}.json`;
    fs.writeFileSync(
      metaPath,
      JSON.stringify({ packageId: input.packageId, digest: `sha256:${digest}`, bytes: input.buffer.length, createdAt: new Date().toISOString(), ...(input.meta ?? {}) }, null, 2)
    );
    return { file, digest: `sha256:${digest}`, bytes: input.buffer.length };
  }

  /** @param {string} packageId @param {string} file */
  read(packageId, file) {
    const full = path.join(this.dir, packageId, path.basename(file));
    if (!full.startsWith(path.join(this.dir, packageId))) throw new Error('Refusing to read outside the artifact directory');
    if (!fs.existsSync(full)) return null;
    return fs.readFileSync(full);
  }

  /** @param {string} packageId @param {string} file */
  remove(packageId, file) {
    const full = path.join(this.dir, packageId, path.basename(file));
    if (!full.startsWith(path.join(this.dir, packageId))) return false;
    if (!fs.existsSync(full)) return false;
    fs.rmSync(full, { force: true });
    fs.rmSync(`${full}.json`, { force: true });
    return true;
  }

  /** @param {string} packageId */
  removeAll(packageId) {
    const dir = path.join(this.dir, packageId);
    if (!dir.startsWith(this.dir)) return false;
    if (!fs.existsSync(dir)) return true;
    fs.rmSync(dir, { recursive: true, force: true });
    return true;
  }

  /** @param {string} packageId */
  listFiles(packageId) {
    const dir = path.join(this.dir, packageId);
    if (!fs.existsSync(dir)) return [];
    return fs.readdirSync(dir).filter((f) => f.endsWith('.apex'));
  }
}
