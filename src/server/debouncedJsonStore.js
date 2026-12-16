import path from 'node:path';
import { readJsonSync, writeFileAtomic } from './jsonFile.js';

// The debounced-write JSON persistence behind the persisted job managers
// (fleet, setup, provision, lifecycle, voice install, APK build) — the first
// four were once byte-identical copies. save() serializes eagerly and coalesces disk writes: while a write
// is in flight, later saves just replace `pending`, and flush() loops until
// nothing is pending. whenIdle() resolves once no write is pending or in
// flight — the graceful-shutdown seam registerShutdownFlush awaits.
// `fallback`/`validate` default to the job stores' array shape; a store of a
// different shape (agentSeenStore: an object map) passes its own.
export function createDebouncedJsonStore({ dataDir, filename, fallback = [], validate = Array.isArray }) {
  const file = path.join(dataDir, filename);
  let pending = null;        // latest serialized payload awaiting write, or null
  let flushing = false;
  let idleResolvers = [];
  async function flush() {
    if (flushing) return;
    flushing = true;
    try {
      while (pending !== null) {
        const data = pending; pending = null;
        await writeFileAtomic(file, data);
      }
    } catch {
      // best effort: persistence must never crash a job run
    } finally {
      flushing = false;
      const resolvers = idleResolvers; idleResolvers = [];
      for (const r of resolvers) r();
    }
  }
  return {
    load() {
      return readJsonSync(file, { fallback, validate });
    },
    save(jobs) {
      try { pending = JSON.stringify(jobs, null, 2); } catch { return; }
      void flush();
    },
    whenIdle() {
      if (!flushing && pending === null) return Promise.resolve();
      return new Promise((resolve) => idleResolvers.push(resolve));
    },
  };
}
