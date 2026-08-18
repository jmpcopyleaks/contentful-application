/**
 * Storage for the per-scan artifacts the hosted report reads.
 *
 * Each scan owns a small set of named artifacts:
 *
 *   scan-source.json        the crawled version
 *   result.json             the `completed` webhook body
 *   results/{resultId}.json one file per match result
 *
 * Two backends are provided:
 *   `filesystem` (default) writes them under a directory, which is also exactly
 *      the layout the static bundle is published from.
 *   `firestore` keeps them alongside the scan documents the rest of the service
 *      already writes, for stateless hosts like Cloud Run where local disk does
 *      not survive a restart.
 */

const fs = require('fs/promises');
const path = require('path');

const CRAWLED_VERSION = 'scan-source.json';
const COMPLETED_WEBHOOK = 'result.json';

/** Artifact name for a single result. Kept in one place so both backends agree. */
function resultArtifactName(resultId) {
  return `results/${resultId}.json`;
}

/**
 * Result IDs live in `results.internet[]`, `results.database[]`,
 * `results.batch[]` and `results.repositories[]` of the completed webhook.
 * Every one of them has to be exported for the report to open that match.
 */
function resultIdsFromCompletedWebhook(payload) {
  const buckets = ['internet', 'database', 'batch', 'repositories'];
  const results = (payload && payload.results) || {};
  const ids = [];
  for (const bucket of buckets) {
    for (const item of results[bucket] || []) {
      if (item && item.id) ids.push(item.id);
    }
  }
  // A result can legitimately appear in more than one bucket; export it once.
  return [...new Set(ids)];
}

/** Rejects artifact names that would escape the scan's own directory. */
function assertSafeName(name) {
  if (typeof name !== 'string' || !name) {
    throw new Error('Artifact name must be a non-empty string');
  }
  if (name.includes('..') || name.startsWith('/') || name.includes('\\')) {
    throw new Error(`Unsafe artifact name: ${name}`);
  }
  return name;
}

/** Scan IDs come from URLs, so they get the same treatment. */
function assertSafeScanId(scanId) {
  if (typeof scanId !== 'string' || !/^[A-Za-z0-9._-]+$/.test(scanId)) {
    throw new Error(`Unsafe scan id: ${scanId}`);
  }
  return scanId;
}

class FilesystemArtifactStore {
  /** @param {string} rootDir directory holding one subdirectory per scan */
  constructor(rootDir) {
    this.rootDir = rootDir;
  }

  _pathFor(scanId, name) {
    return path.join(this.rootDir, assertSafeScanId(scanId), assertSafeName(name));
  }

  /**
   * Stores one artifact. `body` is written verbatim when it is already a string
   * so that the bytes Copyleaks uploaded are the bytes the report reads back.
   */
  async put(scanId, name, body) {
    const target = this._pathFor(scanId, name);
    await fs.mkdir(path.dirname(target), { recursive: true });
    const contents = typeof body === 'string' ? body : JSON.stringify(body);
    await fs.writeFile(target, contents, 'utf8');
    return { scanId, name, bytes: Buffer.byteLength(contents, 'utf8') };
  }

  /** Returns the raw artifact string, or null when it has not been stored yet. */
  async get(scanId, name) {
    try {
      return await fs.readFile(this._pathFor(scanId, name), 'utf8');
    } catch (err) {
      if (err.code === 'ENOENT') return null;
      throw err;
    }
  }

  /** Artifact names stored for a scan, using the same `results/x.json` form. */
  async list(scanId) {
    const dir = path.join(this.rootDir, assertSafeScanId(scanId));
    const names = [];
    try {
      for (const entry of await fs.readdir(dir, { withFileTypes: true })) {
        if (entry.isFile()) names.push(entry.name);
        else if (entry.isDirectory() && entry.name === 'results') {
          for (const f of await fs.readdir(path.join(dir, 'results'))) {
            names.push(`results/${f}`);
          }
        }
      }
    } catch (err) {
      if (err.code === 'ENOENT') return [];
      throw err;
    }
    return names.sort();
  }
}

class FirestoreArtifactStore {
  /**
   * @param {import('firebase-admin/firestore').Firestore} db
   * @param {string} collection top-level collection holding scan documents
   */
  constructor(db, collection = 'scans') {
    this.db = db;
    this.collection = collection;
  }

  _doc(scanId, name) {
    // `/` is not allowed in a Firestore document id, so `results/x.json`
    // becomes `results__x.json`.
    const docId = assertSafeName(name).replace(/\//g, '__');
    return this.db
      .collection(this.collection)
      .doc(assertSafeScanId(scanId))
      .collection('reportArtifacts')
      .doc(docId);
  }

  async put(scanId, name, body) {
    const contents = typeof body === 'string' ? body : JSON.stringify(body);
    const bytes = Buffer.byteLength(contents, 'utf8');
    // Firestore caps a document at ~1 MiB; a large crawled version can approach
    // it, so fail loudly rather than truncating the report's data.
    if (bytes > 900 * 1024) {
      throw new Error(
        `Artifact ${scanId}/${name} is ${bytes} bytes, too large for a Firestore document. ` +
          'Use the filesystem or an object-storage backend for this scan.'
      );
    }
    await this._doc(scanId, name).set({ name, contents, bytes, updatedAt: new Date() });
    return { scanId, name, bytes };
  }

  async get(scanId, name) {
    const snap = await this._doc(scanId, name).get();
    return snap.exists ? snap.data().contents : null;
  }

  async list(scanId) {
    const snap = await this.db
      .collection(this.collection)
      .doc(assertSafeScanId(scanId))
      .collection('reportArtifacts')
      .get();
    return snap.docs.map((d) => d.data().name).sort();
  }
}

module.exports = {
  CRAWLED_VERSION,
  COMPLETED_WEBHOOK,
  resultArtifactName,
  resultIdsFromCompletedWebhook,
  FilesystemArtifactStore,
  FirestoreArtifactStore,
  assertSafeScanId,
  assertSafeName,
};
