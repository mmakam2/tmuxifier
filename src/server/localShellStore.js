import path from 'node:path';
import { readJsonSync, writeJsonSync } from './jsonFile.js';

// data/local-shell.json — the Host Shell's shell framework choice (`none` /
// `omz` / `omb`), the one value PATCH /api/local-shell used to write into
// config.json. Under the server sandbox the repo folder is read-only and only
// data/ is writable, so the choice lives here in every mode.
//
// Synchronous on purpose: config.localShell is read synchronously, at boot and
// in the routes, and this store feeds it. jsonFile.js does the persistence (an
// fsynced temp file renamed into place, 0o600, an unparseable file moved aside
// to <file>.corrupt-<ts>), so this file only adds the allowlist.
//
// Validate, never rewrite: a value outside the three is refused on write and
// reads as "nothing stored" (null), leaving the file as it is. An unreadable
// file is not the same as an absent one and still throws, as jsonFile.js does.
const SHELLS = ['none', 'omz', 'omb'];

const isShell = (v) => typeof v === 'string' && SHELLS.includes(v);

export function createLocalShellStore({ dataDir }) {
  const file = path.join(dataDir, 'local-shell.json');

  return {
    // 'none' | 'omz' | 'omb' | null (absent, corrupt, or anything else).
    read() {
      const stored = readJsonSync(file, { fallback: null, validate: (v) => !!v && typeof v === 'object' });
      return isShell(stored?.shell) ? stored.shell : null;
    },
    write(shell) {
      if (!isShell(shell)) throw new Error('invalid shell');
      writeJsonSync(file, { shell });
    },
  };
}

// The shell at boot: what the store holds, else `configured` (a `localShell` in
// config.json, or the default), so an install that chose its framework before
// this store existed keeps it with no migration.
export function initialShell(store, configured) {
  return store.read() ?? configured;
}
