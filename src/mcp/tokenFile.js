// Where the MCP server's device token lives, and the one-time move there from
// the place earlier releases used.
//
// Not in the repo folder, unlike every other file Tmuxifier keeps: the
// sandboxed server (deploy/tmuxifier.service) can read all of that folder and
// has no use for this token, so a read of the server gave whoever got it a
// device token. The unit's ProtectHome=tmpfs hides the home, and
// PrivateUsers=true closes the way around it through /proc.
//
// The folder is named after the checkout's real path, so two checkouts never
// share a token. $HOME and XDG_CONFIG_HOME are ignored on purpose: an MCP
// client may start the server with another environment than the shell that
// enrolled it, and both must name the same file. A client with a HOME of its own
// (a sandboxed app, a test harness) would otherwise take the only copy there.
//
// No token value ever goes into a log line or an error here.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';

export const OLD_TOKEN_FILE = 'data/mcp-token.json';

const usableHome = (home) => typeof home === 'string' && path.isAbsolute(home);

// The account's home from its passwd entry; $HOME only when there is no entry.
// null when neither names a folder. Never throws.
export function accountHome() {
  for (const from of [() => os.userInfo().homedir, () => os.homedir()]) {
    try { const home = from(); if (usableHome(home)) return home; } catch { /* no such entry */ }
  }
  return null;
}

export function tokenFilePath({ root, home = accountHome() }) {
  if (!usableHome(home)) throw new Error('no home folder for this account to keep the MCP token in');
  const real = fs.realpathSync(root);
  const install = `${path.basename(real)}-${createHash('sha256').update(real).digest('hex').slice(0, 8)}`;
  return path.join(home, '.config', 'tmuxifier', install, 'mcp-token.json');
}

export function writeTokenRecord(file, record) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  // A name of its own per call (jsonFile.js's tmpName idea), and removed on any
  // failure: a rename that fails must not leave the token in a stray file.
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  try {
    fs.writeFileSync(tmp, JSON.stringify(record, null, 2) + '\n', { mode: 0o600 });
    fs.chmodSync(tmp, 0o600);
    fs.renameSync(tmp, file);
  } catch (e) {
    try { fs.unlinkSync(tmp); } catch { /* never made, or already gone */ }
    throw e;
  }
}

// { record } when usable, { missing: true } when there is no file, else what is
// wrong with it: a file that cannot be read may well hold a live token.
function readRecord(file) {
  let text;
  try { text = fs.readFileSync(file, 'utf8'); }
  catch (e) { return e?.code === 'ENOENT' ? { missing: true } : { problem: `cannot be read (${e?.code || 'read failed'})` }; }
  try {
    const v = JSON.parse(text);
    if (v && typeof v === 'object' && typeof v.token === 'string' && v.token) return { record: v };
  } catch { /* not JSON */ }
  return { problem: 'holds no usable token' };
}

const ownedBy = (file, uid) => {
  try { return uid === undefined || fs.statSync(file).uid === uid; } catch { return true; }
};

// Moves an old file if there is one, and returns what to use: `record` (null
// when there is no token) and the `file` it is in.
//
// The old file is read BEFORE the new one. Several MCP servers may start at
// once, one per client session; a process that finds no old file then knows
// the move is finished and the new file is there. The other way round it could
// miss both.
export function settleTokenFile({ root, home = accountHome(), uid = process.getuid?.(), justEnrolled = false, log = () => {} }) {
  const oldFile = path.join(root, OLD_TOKEN_FILE);
  const old = readRecord(oldFile);
  if (!usableHome(home)) {
    if (!old.missing) log(`this account has no home folder to move the token to; ${OLD_TOKEN_FILE} stays where the server can read it`);
    return { record: old.record ?? null, file: oldFile };
  }
  const newFile = tokenFilePath({ root, home });
  const cur = readRecord(newFile);
  const current = { record: cur.record ?? null, file: newFile };

  if (old.missing) return current;
  if (!old.record) {
    log(`${OLD_TOKEN_FILE} ${old.problem}; left as it is`);
    return current;
  }
  // Another account's file: moving it into this home would take it from its
  // owner. Said at every start, because the token is still where the server can
  // read it.
  if (!ownedBy(oldFile, uid)) {
    log(`${OLD_TOKEN_FILE} belongs to another account and was not moved: the server can still read it. Enroll as the account that runs this MCP server, revoke the old device in Settings → Devices, then delete that file`);
    return cur.record ? current : { record: old.record, file: oldFile };
  }

  // Comparing with NaN is false: a missing date keeps the new file.
  const oldIsLater = Date.parse(old.record.enrolledAt) > Date.parse(cur.record?.enrolledAt);
  const useOld = !cur.record || (!justEnrolled && oldIsLater);
  if (useOld) {
    try { writeTokenRecord(newFile, old.record); }
    catch (e) {
      log(`cannot move the token out of the repo folder to ${newFile} (${e?.code || 'write failed'}); still using ${OLD_TOKEN_FILE}`);
      return { record: old.record, file: oldFile };
    }
  }
  try {
    fs.unlinkSync(oldFile);
    log(useOld ? `moved the token from ${OLD_TOKEN_FILE} to ${newFile}` : `removed the older token in ${OLD_TOKEN_FILE}; using ${newFile}`);
  } catch (e) {
    if (e?.code !== 'ENOENT') log(`the token is in ${newFile}, but ${OLD_TOKEN_FILE} could not be deleted (${e?.code}): delete it by hand`);
  }
  return { record: useOld ? old.record : cur.record, file: newFile };
}
