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
// share a token. XDG_CONFIG_HOME is ignored on purpose: an MCP client may start
// the server with another environment than the shell that enrolled it, and both
// must name the same file.
//
// No token value ever goes into a log line or an error here.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';

export const OLD_TOKEN_FILE = 'data/mcp-token.json';

export function tokenFilePath({ root, home = os.homedir() }) {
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

// { record } when usable, { missing: true } when there is no file, else
// neither: something is there and it is not a token record.
function readRecord(file) {
  let text;
  try { text = fs.readFileSync(file, 'utf8'); }
  catch (e) { return e?.code === 'ENOENT' ? { missing: true } : {}; }
  try {
    const v = JSON.parse(text);
    if (v && typeof v === 'object' && typeof v.token === 'string' && v.token) return { record: v };
  } catch { /* not JSON */ }
  return {};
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
export function settleTokenFile({ root, home = os.homedir(), uid = process.getuid?.(), justEnrolled = false, log = () => {} }) {
  const oldFile = path.join(root, OLD_TOKEN_FILE);
  const newFile = tokenFilePath({ root, home });
  const old = readRecord(oldFile);
  const cur = readRecord(newFile);
  const current = { record: cur.record ?? null, file: newFile };

  if (old.missing) return current;
  if (!old.record) {
    log(`${OLD_TOKEN_FILE} holds no usable token; left as it is`);
    return current;
  }
  // Another account's file: moving it into this home would take it from its owner.
  if (!ownedBy(oldFile, uid)) return cur.record ? current : { record: old.record, file: oldFile };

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
