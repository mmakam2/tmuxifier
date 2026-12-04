import fs from 'node:fs';
import path from 'node:path';

// The one-time move of the server's host keys into its own file.
//
// Under the sandboxed unit the server's known_hosts is data/known_hosts (config.knownHostsFile)
// and ~/.ssh is a read-only bind. An install that ran an earlier version has every box's key
// pinned in the service user's ~/.ssh/known_hosts. The first start that finds no data file
// copies that one, so no pin is lost. `direct` mode has no file configured and nothing happens.
//
// Answers 'none' (no file configured), 'exists' (the data file is there: never overwritten,
// the source never read), 'absent' (no source either: a new install, ssh creates the file) or
// 'copied'. The source is only read, never changed or removed: ssh run by hand as the service
// user keeps using it.
//
// A copy that fails THROWS, and index.js stops the start on it. Carrying on would be the one
// outcome worth refusing: ssh would create the data file itself on the next connection, under
// accept-new every box would be trusted again on first contact with nobody told, and the next
// start would find a file and never retry. The message names the two ways out.
//
// Synchronous on purpose: it runs once at boot, before anything can start an ssh.
export function seedKnownHosts({ file, home } = {}) {
  if (typeof file !== 'string' || file === '') return 'none';
  // lstat, not exists: a symlink the operator put there, dangling or not, is theirs.
  try { fs.lstatSync(file); return 'exists'; } catch (e) { if (e.code !== 'ENOENT') throw failure(sourceOf(home), file, e); }
  const src = sourceOf(home);
  try { fs.lstatSync(src); } catch (e) {
    if (e.code === 'ENOENT' || e.code === 'ENOTDIR') return 'absent';
    throw failure(src, file, e);
  }
  // One fixed temp name (one server per data directory), so what a start killed mid-copy left
  // behind is removed by the next one. The bytes are fsynced before the rename, as jsonFile.js
  // does: a journal can commit the rename first, and after a power cut an EMPTY known_hosts
  // would be found "there", never copied again, and every box trusted afresh.
  const tmp = `${file}.tmp`;
  try {
    const bytes = fs.readFileSync(src);
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    fs.rmSync(tmp, { force: true });
    const fd = fs.openSync(tmp, 'wx', 0o600);
    try {
      fs.writeFileSync(fd, bytes);
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(tmp, file);
  } catch (e) {
    try { fs.rmSync(tmp, { force: true }); } catch { /* nothing to remove, or nowhere to */ }
    throw failure(src, file, e);
  }
  return 'copied';
}

function sourceOf(home) {
  return path.join(String(home || ''), '.ssh', 'known_hosts');
}

function failure(src, file, e) {
  const reason = String((e && (e.code || e.message)) || e).replace(/\s+/g, ' ');
  return new Error(`could not copy ${src} to ${file}: ${reason}. Copy it by hand, or create an empty ${file} to start with no known hosts.`);
}
