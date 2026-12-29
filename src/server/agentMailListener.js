import fs from 'node:fs';
import fsp from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import { SESSION_NAME_RE } from './sshCommand.js';
import { THREAD_ID_RE, MSG_ID_RE, FILE_ID_RE } from './agentMailStore.js';
import { MAX_BODY_BYTES, refusalText, waitingHookOutput } from './agentMailText.js';
import { MAX_FILES_PER_MESSAGE, isFileName } from './agentMailFiles.js';
import { AGENT_EFFORTS, AGENT_MODELS, PROJECT_NAME_RE } from './agentWorkerRules.js';

// The per-box agent-mail listener (design 6.4, 6.5): plain HTTP on a unix socket, one per box,
// forwarded onto the box as ~/.tmuxifier-mail/sock. The socket a request arrives on IS the box:
// `caller.boxId` is this listener's own `boxId`, never anything in the request. Everything a
// request carries is box output, so every parameter is checked against an allowlist BEFORE any
// hub call (the hub answers a malformed caller without logging it, on the understanding that
// nothing malformed gets that far), and is never rewritten.
//
// Wire format (the box-side `tmx` client is written against exactly this):
//   GET  /v1/ping?n=<16 lowercase hex>          200 ok (n optional; the last 8 are kept for sawNonce)
//   GET  /v1/who?session=                       200 | 403
//   POST /v1/threads            session,to,body[,fresh][,model][,effort][,files] 200 | 403
//   POST /v1/threads/<id>/messages session,body[,files][,progress=1][,noreply=1] 200 | 403
//   GET  /v1/threads/<id>?session=              200 | 403
//   GET  /v1/inbox?session=[&progress=1][&noreply=1]         200 | 403
//   GET  /v1/replies?session=&threads=a,b&timeout=<s>   200; no reply: X-Mail: none
//   GET  /v1/wait?session=&pane=%N[&progress=1][&noreply=1]  200 wake text | 204 idle
//   GET  /v1/waiting?session=&pane=%N           200 the hook's line | 204 nothing to tell
//   POST /v1/ack                session,m       200 ok | 404
//   POST /v1/files              body = raw bytes         200 <file id> | 400 | 403 | 413 | 503
//        Content-Type: application/octet-stream, Content-Length (required, digits only),
//        X-Mail-Session, X-Mail-Name; a query string is refused
//   GET  /v1/files/<id>?session=   200 octet-stream, Content-Length, X-Mail-Name, X-Mail-Sha256 | 403
// GET parameters come in the query string and a GET has no body; POST parameters come only in an
// application/x-www-form-urlencoded body (a query string on a POST is refused). Both are strict
// UTF-8 percent-encoding, decoded with URLSearchParams. A parameter given twice is refused.
// `fresh` (agent workers spec 5.3) asks for a new agent on the target box: absent is not asking,
// empty is the box's default project, anything else must be a project name (PROJECT_NAME_RE) and
// is only a lookup key for the hub; any other value is a 400 before the hub is called. `model` and
// `effort` say what the work should run on there: a word of AGENT_MODELS or AGENT_EFFORTS, or absent;
// anything else, empty included, is a 400 before the hub is called. `files`
// (attachments design 5.2) is 1 to MAX_FILES_PER_MESSAGE file ids (FILE_ID_RE), comma separated,
// none repeated; anything else is a 400 before the hub is called. Every response but a download's
// 200 is text/plain; charset=utf-8 and ends in exactly one newline (204 has no body). Bad
// input is 400 `bad request: <reason>`, an unknown path or method 404, a body over
// MAX_REQUEST_BYTES on the wire 413 (its text names the message limit, MAX_BODY_BYTES: that is
// the number a sender can act on, and no message within it comes near the wire limit even fully
// percent-encoded), more than `maxOpen` requests in progress or `maxHeld` held ones 503.
//
// Files (attachments design 5.2). An upload is dispatched before anything reads a body: it is
// streamed to the hub (`hub.stageFile`), never buffered, and its two parameters travel as headers
// because the body is not a form. Content-Length framing only: a Transfer-Encoding is refused, so
// a body can never run past its declared length. Every header is checked before the hub is called
// (a header given twice is refused, read from `headersDistinct`: Node joins repeats into one
// value), a Content-Length over `maxFileBytes` is 413, more than `maxUploads` uploads in progress
// 503. Every upload refused before its body was read is answered by `refuseUnread` (read it before
// changing how). No body byte for `uploadIdleMs` ends an upload, so a stalled client holds neither
// its slot nor its staged reservation; an upload that ends any way but whole leaves nothing on
// disk (agentMailFiles.js). An upload counts against `maxOpen` like any request and is not held.
// A download streams the file `hub.fetchFile` granted, every header value checked right before it
// is written, and calls the grant's `done()` (which logs the fetch) once the socket has confirmed
// every byte of the file, whether the response then ends with `finish` or with `close` (`finish`
// alone misses a client that closes at once: see `download`); a client that leaves before the last
// byte was handed over logs nothing. A file that vanished between the grant and the
// open is the `file-removed` refusal; one that fails after the headers went out ends the
// connection, so the client sees a short body.
//
// /v1/waiting is what a pane in the middle of a turn asks through its PostToolUse hook
// (agentMailHub.js, "Mail is waiting"): not held, answered at once. Its 200 is not prose for an
// agent to read as it stands but the exact line that hook prints for Claude Code, one JSON object
// in printable ASCII (`waitingHookOutput`), so the box-side script copies bytes and builds nothing.
//
// Held requests (/v1/wait, /v1/replies) get an AbortSignal that is aborted when the client's
// connection closes before the response was written, and only then. close() aborts every held
// request (the hub answers it: idle for a waiter, status lines for a reply wait), waits for those
// answers to be written, destroys every remaining connection (keep-alive or half-sent, an upload
// or a download in progress), waits for the uploads it cut off to finish cleaning up, and
// removes the socket file if it is still the one this listener bound.

export const MAX_SOCKET_PATH_BYTES = 107; // sun_path is 108 bytes on Linux, NUL included
export const MAX_REQUEST_BYTES = 262144;
export const MAX_THREAD_IDS = 16;
const PANE_RE = /^%\d{1,9}$/;
const NONCE_RE = /^[0-9a-f]{16}$/;
const TIMEOUT_RE = /^\d{1,6}$/; // seconds; the hub clamps the value to its own range
const NONCES_KEPT = 8;
const FORM_TYPE = 'application/x-www-form-urlencoded';
const TEXT_TYPE = 'text/plain; charset=utf-8';
const OCTET_TYPE = 'application/octet-stream';
const LENGTH_RE = /^\d{1,12}$/;
const SHA256_RE = /^[0-9a-f]{64}$/;
const MB = 1024 * 1024;
// An upload's headers that may each be given only once: [as Node lists it, as a refusal names it].
const SINGLE_HEADERS = [
  ['content-type', 'Content-Type'],
  ['content-length', 'Content-Length'],
  ['x-mail-session', 'X-Mail-Session'],
  ['x-mail-name', 'X-Mail-Name'],
];

class BadRequest extends Error {}
class TooLarge extends Error {}
class Gone extends Error {}

// Strict form decoding: null unless every `+`-for-space, percent-escaped component is valid
// UTF-8 (URLSearchParams alone would turn a bad escape into U+FFFD, i.e. rewrite it).
function strictForm(s) {
  for (const part of s.split('&')) {
    for (const piece of part.split('=')) {
      try { decodeURIComponent(piece.replace(/\+/g, ' ')); } catch { return null; }
    }
  }
  return new URLSearchParams(s);
}

const utf8 = new TextDecoder('utf-8', { fatal: true });

// A text answer's body: the text with exactly one newline at the end.
const textBody = (text) => `${String(text).replace(/\n+$/, '')}\n`;

// [pathname, query or null]; the raw request target, never decoded.
function splitTarget(url) {
  const q = url.indexOf('?');
  return q === -1 ? [url, null] : [url.slice(0, q), url.slice(q + 1)];
}

// { name, id } for a known method and path, else null. The thread or file id segment is validated
// later (a bad id there is a 400, not a 404).
function route(method, pathname) {
  const fixed = {
    'GET /v1/ping': 'ping',
    'GET /v1/who': 'who',
    'POST /v1/threads': 'send',
    'GET /v1/inbox': 'inbox',
    'GET /v1/replies': 'replies',
    'GET /v1/wait': 'wait',
    'GET /v1/waiting': 'waiting',
    'POST /v1/ack': 'ack',
    'POST /v1/files': 'upload',
  };
  const key = `${method} ${pathname}`;
  if (Object.hasOwn(fixed, key)) return { name: fixed[key] };
  const f = /^\/v1\/files\/([^/]+)$/.exec(pathname);
  if (f) return method === 'GET' ? { name: 'download', id: f[1] } : null;
  const m = /^\/v1\/threads\/([^/]+)(\/messages)?$/.exec(pathname);
  if (!m) return null;
  if (m[2] && method === 'POST') return { name: 'reply', id: m[1] };
  if (!m[2] && method === 'GET') return { name: 'read', id: m[1] };
  return null;
}

// Why an upload's request head is refused (a 400), or null. Reads headers only, never the body.
function uploadProblem(req, query) {
  for (const [key, shown] of SINGLE_HEADERS) {
    if ((req.headersDistinct[key]?.length ?? 0) > 1) return `${shown} is given more than once`;
  }
  if (req.headers['transfer-encoding'] !== undefined) return 'an upload is sent with a Content-Length, not a Transfer-Encoding';
  if (query !== null) return 'an upload takes its parameters in headers, not the query string';
  const type = String(req.headers['content-type'] ?? '').split(';')[0].trim().toLowerCase();
  if (type !== OCTET_TYPE) return `an upload takes an ${OCTET_TYPE} body`;
  const length = req.headers['content-length'];
  if (typeof length !== 'string' || !LENGTH_RE.test(length)) return 'Content-Length is required, in digits';
  const session = req.headers['x-mail-session'];
  if (typeof session !== 'string' || !SESSION_NAME_RE.test(session)) return 'X-Mail-Session is not a valid tmux session name';
  if (!isFileName(req.headers['x-mail-name'])) return 'X-Mail-Name is not a valid file name';
  return null;
}

export function createAgentMailListener({ hub, boxId, socketPath, maxOpen = 64, maxHeld = 32, maxFileBytes = 25 * 1024 * 1024, maxUploads = 2, uploadIdleMs = 60000 }) {
  // A NaN or missing limit would make `size > maxFileBytes` false for every size.
  if (!Number.isSafeInteger(maxFileBytes) || maxFileBytes <= 0) throw new Error('createAgentMailListener: maxFileBytes must be a positive whole number');
  let server = null;
  let bound = null; // { dev, ino } of the socket file this listener made
  let closing = false;
  let closed = null;
  let open = 0;
  const held = new Set(); // { ac, ended }
  const uploading = new Set(); // per upload in progress, a promise settled once its hub call ends
  const nonces = [];
  let lastAt = 0;

  function answer(res, status, text, headers = {}) {
    if (res.headersSent || res.destroyed) return;
    const body = status === 204 ? '' : textBody(text);
    res.writeHead(status, { 'Content-Type': TEXT_TYPE, ...headers });
    res.end(body);
  }

  function readBody(req) {
    return new Promise((resolve, reject) => {
      const declared = req.headers['content-length'];
      if (declared !== undefined && !(Number(declared) <= MAX_REQUEST_BYTES)) {
        reject(new TooLarge());
        return;
      }
      const chunks = [];
      let n = 0;
      let done = false;
      const finish = (fn, v) => { if (!done) { done = true; fn(v); } };
      req.on('data', (c) => {
        if (done) return;
        n += c.length;
        if (n > MAX_REQUEST_BYTES) finish(reject, new TooLarge());
        else chunks.push(c);
      });
      req.on('end', () => finish(resolve, Buffer.concat(chunks)));
      req.on('close', () => finish(reject, new Gone()));
      req.on('error', () => finish(reject, new Gone()));
    });
  }

  // The request's parameters, or a thrown BadRequest/TooLarge.
  async function paramsOf(req, query) {
    const raw = await readBody(req);
    let text;
    if (req.method === 'POST') {
      const type = String(req.headers['content-type'] ?? '').split(';')[0].trim().toLowerCase();
      if (type !== FORM_TYPE) throw new BadRequest(`a POST takes an ${FORM_TYPE} body`);
      if (query !== null) throw new BadRequest('a POST takes its parameters in the body, not the query string');
      try { text = utf8.decode(raw); } catch { throw new BadRequest('the body is not valid UTF-8'); }
    } else {
      if (raw.length > 0) throw new BadRequest('a GET takes no body');
      text = query ?? '';
    }
    const params = strictForm(text);
    if (!params) throw new BadRequest('the parameters are not valid UTF-8 form encoding');
    return params;
  }

  // One parameter's value, or undefined when absent; a repeated parameter is refused.
  function one(params, name) {
    const all = params.getAll(name);
    if (all.length > 1) throw new BadRequest(`${name} is given more than once`);
    return all[0];
  }
  // A parameter that is absent or one of `list`'s own words.
  function oneOf(params, name, list) {
    const v = one(params, name);
    if (v !== undefined && !list.includes(v)) throw new BadRequest(`${name} is not one of ${list.join(', ')}`);
    return v;
  }
  // `progress=1`: on a reply, that it is a progress reply; on a wait or an inbox, that the asker's `tmx`
  // knows `reply --progress`, so its agent may be told to use it. An older one sends nothing.
  const knowsProgress = (params) => oneOf(params, 'progress', ['1']) !== undefined;
  // `noreply=1`, the same two ways: on a reply, that its sender expects no reply to it; on a wait or an
  // inbox, that the asker's `tmx` knows `reply --no-reply`. Which side may say the first is the hub's rule.
  const knowsNoReply = (params) => oneOf(params, 'noreply', ['1']) !== undefined;
  function sessionOf(params) {
    const s = one(params, 'session');
    if (typeof s !== 'string' || !SESSION_NAME_RE.test(s)) throw new BadRequest('session is not a valid tmux session name');
    return s;
  }
  function threadIdOf(id) {
    if (!THREAD_ID_RE.test(id)) throw new BadRequest('not a thread id');
    return id;
  }
  function threadIdsOf(params) {
    const raw = one(params, 'threads');
    if (typeof raw !== 'string' || raw === '') throw new BadRequest('threads is missing');
    const ids = raw.split(',');
    if (ids.length > MAX_THREAD_IDS) throw new BadRequest(`at most ${MAX_THREAD_IDS} threads`);
    for (const id of ids) threadIdOf(id);
    return ids;
  }
  function fileIdOf(id) {
    if (!FILE_ID_RE.test(id)) throw new BadRequest('not a file id');
    return id;
  }
  // The `files` field of a send or reply: undefined when absent, else 1 to MAX_FILES_PER_MESSAGE
  // distinct file ids.
  function fileIdsOf(params) {
    const raw = one(params, 'files');
    if (raw === undefined) return undefined;
    const ids = raw.split(',');
    if (ids.length > MAX_FILES_PER_MESSAGE || new Set(ids).size !== ids.length || !ids.every((id) => FILE_ID_RE.test(id))) {
      throw new BadRequest('files is not a list of file ids');
    }
    return ids;
  }

  // The answer to an upload refused before its body was read (400, 403, 413, 503): written at once,
  // in the shape measured fact M6 measured (Content-Length, `Connection: close`), and the connection
  // destroyed once that answer has been written (the response's `finish`), never before: `tmx`
  // must be able to read it. The body is left unread, never drained.
  // Measured (M6 in docs/superpowers/specs/2026-12-01-agent-mail-attachments-facts.md): curl reads
  // such an answer, prints it with its status and exits 0, with no send error, both when it talks
  // straight to this socket and through a real ControlMaster forward (`-O forward -R`), where `tmx`
  // printed the refusal from its first attempt every time. Pinned by "M6 through the forward" in
  // test/agentMailForward.integration.test.js. Should that ever stop holding, this function, and
  // nothing else, changes to drain the body (up to the 100 MB ceiling) before closing.
  function refuseUnread(req, res, status, text) {
    if (res.headersSent || res.destroyed) return;
    const socket = req.socket;
    res.once('finish', () => socket?.destroy());
    const body = textBody(text);
    answer(res, status, body, { 'Content-Length': Buffer.byteLength(body), Connection: 'close' });
  }

  // POST /v1/files (header: Files). Nothing before `hub.stageFile` awaits, and the hub decides
  // everything before it reads the stream, so every refusal leaves the body unread.
  async function upload(req, res, query) {
    const problem = uploadProblem(req, query);
    if (problem) return refuseUnread(req, res, 400, `bad request: ${problem}`);
    const size = Number(req.headers['content-length']);
    if (size > maxFileBytes) return refuseUnread(req, res, 413, `too large: a file is at most ${maxFileBytes / MB} MB`);
    if (closing) return refuseUnread(req, res, 503, 'busy: the mail service is shutting down');
    if (uploading.size >= maxUploads) return refuseUnread(req, res, 503, 'busy: too many files are being uploaded, try again later');
    const me = { boxId, session: req.headers['x-mail-session'] };
    let release;
    const settled = new Promise((resolve) => { release = resolve; });
    uploading.add(settled);
    // The socket's own idle timer: no byte read (or written) for uploadIdleMs destroys the request,
    // which ends the hub's stream and so the upload. Cleared once the hub has answered, so it never
    // reaches a later request on the same keep-alive connection.
    req.setTimeout(uploadIdleMs, () => req.destroy());
    let out;
    try {
      out = await hub.stageFile(me, { name: req.headers['x-mail-name'], size }, req);
    } catch (e) {
      // Logged and answered as onRequest answers any other failure, and closed: the body may be unread.
      console.error(`[tmuxifier] agent mail listener: ${e.message}`);
      return refuseUnread(req, res, 500, 'internal error');
    } finally {
      req.socket?.setTimeout(0);
      uploading.delete(settled);
      release();
    }
    if (out.ok) return answer(res, 200, out.text);
    return refuseUnread(req, res, 403, out.text);
  }

  // GET /v1/files/<id> after the grant (header: Files). Throws, so the request is a logged 500,
  // when a header value fails its rule or the bytes on disk are not the catalogue's; nothing has
  // been written then.
  async function download(req, res, fileId, out) {
    if (!isFileName(out.name)) throw new Error(`file ${fileId}: its name does not pass the file name rule`);
    if (!Number.isSafeInteger(out.size) || out.size < 0) throw new Error(`file ${fileId}: its size is not a whole number`);
    if (typeof out.sha256 !== 'string' || !SHA256_RE.test(out.sha256)) throw new Error(`file ${fileId}: its sha256 is not 64 lowercase hex digits`);
    let fh;
    try {
      fh = await fsp.open(out.path, 'r');
    } catch (e) {
      // Removed between the grant and the open (for space, or its thread pruned).
      if (e.code === 'ENOENT') return answer(res, 403, refusalText('file-removed', { reason: 'missing' }));
      throw e;
    }
    try {
      const st = await fh.stat();
      if (!st.isFile() || st.size !== out.size) throw new Error(`file ${fileId}: the bytes on disk are not the ${out.size} its catalogue entry names`);
    } catch (e) {
      await fh.close();
      throw e;
    }
    if (res.destroyed) {
      await fh.close();
      return;
    }
    res.writeHead(200, {
      'Content-Type': OCTET_TYPE,
      'Content-Length': out.size,
      'X-Mail-Name': out.name,
      'X-Mail-Sha256': out.sha256,
      'Cache-Control': 'no-store',
    });
    // The fetch is recorded (`done()`) once every byte of the file has been handed to the socket,
    // counted as the socket confirms each write, whichever of the response's `finish` and `close`
    // comes first. `finish` alone is not enough: a client that reads the whole body and closes at
    // once can end the response with `close` and no `finish`. Its EOF reaches the server after the
    // last byte left but before the file's read stream has read its own end, the server ends the
    // connection, and `res.end()` is never reached (measured with curl: 40 fetches in a row were
    // recorded 21 to 34 times). A write counts only when its callback reports no error on a socket
    // not yet destroyed (Node before 26 reports a write cancelled by the destroy as a success), so
    // a client that leaves before the last byte was handed over, or a read that fails, records
    // nothing; `recorded` makes it once.
    const socket = req.socket;
    const stream = fh.createReadStream(); // closes the file when it ends or is destroyed
    let confirmed = 0;
    let recorded = false;
    const record = () => {
      if (recorded || confirmed !== out.size) return;
      recorded = true;
      try {
        out.done();
      } catch (e) {
        console.error(`[tmuxifier] agent mail listener: logging the fetch of ${fileId} failed: ${e.message}`);
      }
    };
    stream.on('data', (chunk) => {
      const n = chunk.length;
      const more = res.write(chunk, (e) => {
        if (e || socket.destroyed) return;
        confirmed += n;
        record();
      });
      if (!more) stream.pause();
    });
    res.on('drain', () => stream.resume());
    stream.once('end', () => res.end());
    res.once('finish', record); // an empty file has no write to confirm
    // A client that leaves stops the read; a read error after the headers destroys the response,
    // and with it the connection, so the client sees a short body.
    res.once('close', () => stream.destroy());
    stream.once('error', (e) => {
      console.error(`[tmuxifier] agent mail listener: sending ${fileId} failed: ${e.message}`);
      res.destroy();
    });
  }

  // Runs a held hub call: the signal aborts only when the client goes before the answer.
  async function holdFor(res, run) {
    if (held.size >= maxHeld) return answer(res, 503, 'busy: too many held requests, try again later');
    const ac = new AbortController();
    let ended;
    const entry = { ac, ended: new Promise((r) => { ended = r; }) };
    held.add(entry);
    // Attached only while the hub call is pending: it is taken off (below) in the same run of
    // microtasks that writes the answer, before any socket event can fire, so a completed
    // response never aborts.
    const onClose = () => ac.abort();
    res.on('close', onClose);
    try {
      await run(ac.signal);
    } finally {
      res.off('close', onClose);
      held.delete(entry);
      ended();
    }
  }

  async function dispatch(req, res) {
    const [pathname, query] = splitTarget(req.url ?? '');
    const r = route(req.method, pathname);
    if (!r) return answer(res, 404, 'not found');
    if (r.name === 'upload') return upload(req, res, query); // before paramsOf: it never buffers
    const params = await paramsOf(req, query);
    if (closing) return answer(res, 503, 'busy: the mail service is shutting down', { Connection: 'close' });
    let id;
    if (r.id !== undefined) id = r.name === 'download' ? fileIdOf(r.id) : threadIdOf(r.id);
    const caller = () => ({ boxId, session: sessionOf(params) });
    const text = (out) => answer(res, out.ok ? 200 : 403, out.text);
    switch (r.name) {
      case 'ping': {
        const n = one(params, 'n');
        if (n !== undefined) {
          if (!NONCE_RE.test(n)) throw new BadRequest('n is not 16 lowercase hex digits');
          nonces.push(n);
          if (nonces.length > NONCES_KEPT) nonces.shift();
        }
        return answer(res, 200, 'ok');
      }
      case 'who': return text(await hub.who(caller()));
      case 'send': {
        const me = caller();
        const fresh = one(params, 'fresh');
        if (fresh !== undefined && fresh !== '' && !PROJECT_NAME_RE.test(fresh)) throw new BadRequest('fresh is not a project name');
        const model = oneOf(params, 'model', AGENT_MODELS);
        const effort = oneOf(params, 'effort', AGENT_EFFORTS);
        const files = fileIdsOf(params);
        return text(await hub.send(me, one(params, 'to') ?? '', one(params, 'body') ?? '', { fresh, model, effort, files }));
      }
      case 'reply': {
        const me = caller();
        const progress = knowsProgress(params);
        const noReply = knowsNoReply(params);
        const files = fileIdsOf(params);
        return text(await hub.reply(me, id, one(params, 'body') ?? '', { files, progress, noReply }));
      }
      case 'download': {
        const me = caller();
        const out = await hub.fetchFile(me, id);
        return out.ok ? download(req, res, id, out) : text(out);
      }
      case 'read': return text(await hub.read(caller(), id));
      case 'inbox': return text(await hub.inbox(caller(), { delegates: knowsProgress(params), knowsNoReply: knowsNoReply(params) }));
      case 'ack': {
        const me = caller();
        const m = one(params, 'm');
        if (typeof m !== 'string' || !MSG_ID_RE.test(m)) throw new BadRequest('m is not a message id');
        return (await hub.ack(me, m)) ? answer(res, 200, 'ok') : answer(res, 404, 'not found: no message with that id is waiting for this session to confirm');
      }
      case 'wait': {
        const me = caller();
        const pane = one(params, 'pane');
        if (typeof pane !== 'string' || !PANE_RE.test(pane)) throw new BadRequest('pane is not a tmux pane id');
        const knows = { delegates: knowsProgress(params), knowsNoReply: knowsNoReply(params) };
        return holdFor(res, async (signal) => {
          const out = await hub.waitMail(me, pane, signal, knows);
          if (out.idle) answer(res, 204, '');
          else answer(res, 200, out.text);
        });
      }
      case 'waiting': {
        const me = caller();
        const pane = one(params, 'pane');
        if (typeof pane !== 'string' || !PANE_RE.test(pane)) throw new BadRequest('pane is not a tmux pane id');
        const out = await hub.waiting(me, pane);
        return out.waiting ? answer(res, 200, waitingHookOutput(out.text)) : answer(res, 204, '');
      }
      case 'replies': {
        const me = caller();
        const ids = threadIdsOf(params);
        const t = one(params, 'timeout');
        if (typeof t !== 'string' || !TIMEOUT_RE.test(t)) throw new BadRequest('timeout is not a whole number of seconds');
        return holdFor(res, async (signal) => {
          const out = await hub.waitReplies(me, ids, Number(t) * 1000, signal);
          answer(res, 200, out.text, out.got ? {} : { 'X-Mail': 'none' });
        });
      }
      default: return answer(res, 404, 'not found');
    }
  }

  async function onRequest(req, res) {
    lastAt = Date.now();
    if (closing) return answer(res, 503, 'busy: the mail service is shutting down', { Connection: 'close' });
    if (open >= maxOpen) return answer(res, 503, 'busy: too many requests, try again later');
    open += 1;
    res.once('close', () => { open -= 1; });
    try {
      await dispatch(req, res);
    } catch (e) {
      if (e instanceof BadRequest) answer(res, 400, `bad request: ${e.message}`);
      else if (e instanceof TooLarge) answer(res, 413, `request too large: a message is at most ${MAX_BODY_BYTES} bytes`, { Connection: 'close' });
      else if (e instanceof Gone) res.destroy();
      else {
        console.error(`[tmuxifier] agent mail listener: ${e.message}`);
        answer(res, 500, 'internal error');
      }
    }
  }

  async function listen() {
    if (Buffer.byteLength(socketPath) > MAX_SOCKET_PATH_BYTES) throw new Error('socket path too long');
    if (server) throw new Error('already listening');
    const dir = path.dirname(socketPath);
    if (fs.mkdirSync(dir, { recursive: true, mode: 0o700 }) !== undefined) fs.chmodSync(dir, 0o700); // umask-proof
    try {
      if (!fs.lstatSync(socketPath).isDirectory()) fs.unlinkSync(socketPath); // stale
    } catch (e) {
      if (e.code !== 'ENOENT') throw e;
    }
    const s = http.createServer((req, res) => { void onRequest(req, res); });
    s.maxConnections = maxOpen * 2; // idle keep-alive sockets included; beyond this they are refused
    await new Promise((resolve, reject) => {
      s.once('error', reject);
      s.listen(socketPath, () => { s.off('error', reject); resolve(); });
    });
    fs.chmodSync(socketPath, 0o600);
    const st = fs.lstatSync(socketPath);
    bound = { dev: st.dev, ino: st.ino };
    server = s;
  }

  function close() {
    if (closed) return closed;
    closing = true;
    closed = (async () => {
      if (!server) return;
      const done = new Promise((resolve) => server.close(() => resolve()));
      const ending = [...held];
      for (const e of ending) e.ac.abort();
      await Promise.all(ending.map((e) => e.ended));
      server.closeAllConnections();
      // A cut-off upload's stream has failed; this waits for the hub to clean up after it.
      await Promise.all([...uploading]);
      await done;
      try {
        const st = fs.lstatSync(socketPath);
        if (bound && st.dev === bound.dev && st.ino === bound.ino) fs.unlinkSync(socketPath);
      } catch (e) {
        if (e.code !== 'ENOENT') throw e;
      }
    })();
    return closed;
  }

  return {
    listen,
    close,
    lastRequestAt: () => lastAt,
    sawNonce: (n) => typeof n === 'string' && nonces.includes(n),
  };
}
