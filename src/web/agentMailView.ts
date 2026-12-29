// Pure view model for agent messaging: every word the Edit Box section and the
// Messages drawer show the operator. No DOM here (vitest has none), so the
// wording is unit-tested in test/agentMailView.test.js and the DOM halves only
// place these strings with textContent.
//
// Box ids from the server are looked up, never trusted to be current: a box
// removed since reads "removed box". Server phrases (a thread's status, a
// refusal's reason) are already worded for people and pass through unchanged,
// except that a status says `waiting` where agents read `queued` (operatorStatus).
// A note (an entry Tmuxifier added about the peer, stored as a kind with no body)
// is worded here by `noteLine`, a copy of the server's, pinned equal by the test.
import { mailFileHref } from './agentMail';
import type {
  MailFile, MailFileEntry, MailMessage, MailPair, MailPairResult, MailParticipant, MailPolicy, MailRefusal, MailStatus,
  MailMirror, MailThread, MailThreadPhase, MailThreadSummary,
} from './agentMail';

export interface MailBoxRef { id: string; label: string }

export function nameOf(boxId: string, boxes: readonly MailBoxRef[]): string {
  return boxes.find((b) => b.id === boxId)?.label ?? 'removed box';
}

// What an "add box" dropdown offers: every other box that is not in that list
// yet, alphabetically by label. Case is ignored and digits compare as numbers
// (box2 before box10), so the order is the one an operator scans for, not the
// order boxes were created in. Returns a new array: the caller's list is the
// page's shared box list.
const byLabel = new Intl.Collator(undefined, { sensitivity: 'base', numeric: true });
export function addableBoxes<B extends MailBoxRef>(boxes: readonly B[], selfId: string, listed: readonly string[]): B[] {
  return boxes
    .filter((b) => b.id !== selfId && !listed.includes(b.id))
    .sort((a, b) => byLabel.compare(a.label, b.label) || (a.label < b.label ? -1 : a.label > b.label ? 1 : 0));
}

export function participant(p: MailParticipant, boxes: readonly MailBoxRef[]): string {
  return `${nameOf(p.boxId, boxes)}/${p.session}`;
}

// Why a pair is not complete, naming the box whose setting is missing.
// sender/receiver are labels: for a `send` half the sender is this box, for a
// `receive` half the other box.
function missing(code: string, sender: string, receiver: string): string | null {
  switch (code) {
    case 'send-off': return `${sender}'s send switch is off`;
    case 'not-in-send-list': return `${sender}'s send list does not include ${receiver}`;
    case 'receive-off': return `${receiver}'s receive switch is off`;
    case 'not-in-receive-list': return `${receiver}'s receive list does not include ${sender}`;
    default: return null; // a code this bundle does not know (a newer server)
  }
}

function half(word: 'send' | 'receive', r: MailPairResult, sender: string, receiver: string): string {
  if (r.ok) return `${word} ✓`;
  const why = missing(r.code, sender, receiver);
  return why ? `${word}: waiting, ${why}` : `${word}: waiting`;
}

/** `billing   send ✓   receive ✓`, `search   send: waiting, search's receive switch is off`. */
export function pairLine(pair: MailPair, boxes: readonly MailBoxRef[], selfLabel: string): string {
  const other = nameOf(pair.boxId, boxes);
  const parts = [other];
  if (pair.send) parts.push(half('send', pair.send, selfLabel, other));
  if (pair.receive) parts.push(half('receive', pair.receive, other, selfLabel));
  return parts.join('   ');
}

const sessions = (n: number) => (n === 0 ? 'no sessions' : n === 1 ? '1 session' : `${n} sessions`);

/** The box's messaging status as one line. */
export function statusLine(status: MailStatus): string {
  switch (status.state) {
    case 'off': return 'Messaging is off';
    case 'down': return 'Socket not connected: box unreachable';
    case 'error': return status.error ? `Socket not connected: ${status.error}` : 'Socket not connected';
    case 'up': {
      if (status.installed === false) return 'Tools not installed: run setup on this box';
      const listening = `${sessions(Number(status.listening) || 0)} listening`;
      return status.installed === true
        ? `Tools installed · socket connected · ${listening}`
        : `Socket connected · ${listening}`;
    }
    default: return 'Messaging status unknown';
  }
}

/** Coarse age of a millisecond timestamp: `just now`, `2 min ago`, `1 h ago`, `3 d ago`. */
export function relAge(at: number, now: number): string {
  const s = Math.max(0, Math.floor((now - at) / 1000));
  if (s < 60) return 'just now';
  const m = Math.floor(s / 60); if (m < 60) return `${m} min ago`;
  const h = Math.floor(m / 60); if (h < 24) return `${h} h ago`;
  return `${Math.floor(h / 24)} d ago`;
}

const CLOSED: Record<string, string> = {
  'operator': 'closed by you', 'permission withdrawn': 'closed: permission withdrawn', 'box removed': 'closed: box removed',
  'storage limit': 'closed: storage limit', 'worker did not start': 'closed: the new agent did not start',
  'worker closed': 'closed: the worker was closed after sitting idle', 'worker ended': 'closed: the worker has ended',
};

function threadState(state: string, reason: string | null | undefined): string {
  if (state === 'open') return 'open';
  return reason && Object.hasOwn(CLOSED, reason) ? CLOSED[reason] : 'closed';
}

/** A server status phrase as the operator reads it. The phrases are written for
 *  agents (`queued: billing/main is working`, agentMailText.js); the drawer says
 *  `waiting` where they say `queued`, as the per-message states do. Only that
 *  leading word changes; test/agentMailView.test.js builds every server phrase. */
export function operatorStatus(phrase: string): string {
  return /^queued(?=$|:)/.test(phrase) ? `waiting${phrase.slice('queued'.length)}` : phrase;
}

export interface MailThreadRow { title: string; meta: string; state: string; status: string }

export function threadRow(t: MailThreadSummary, boxes: readonly MailBoxRef[], now: number): MailThreadRow {
  const count = `${t.count} ${t.count === 1 ? 'message' : 'messages'}`;
  const older = t.dropped > 0 ? `, ${t.dropped} older dropped` : '';
  return {
    title: `${participant(t.starter, boxes)} → ${participant(t.peer, boxes)}`,
    meta: `${count}${older} · ${relAge(t.activeAt, now)}`,
    state: threadState(t.state, t.reason),
    status: operatorStatus(t.status) + (t.reportedAt == null ? '' : ` ${relAge(t.reportedAt, now)}`),
  };
}

export interface MailThreadGroup { key: MailThreadPhase; heading: string; threads: MailThreadSummary[] }

/** The Threads list in its two groups, those still going first, each in the order given (newest
 *  activity first). An empty group is left out: no heading over nothing. */
export function groupThreads(threads: readonly MailThreadSummary[]): MailThreadGroup[] {
  const group = (key: MailThreadPhase, name: string, members: MailThreadSummary[]) => ({ key, heading: `${name} (${members.length})`, threads: members });
  return [
    group('active', 'In progress', threads.filter((t) => t.phase !== 'finished')),
    group('finished', 'Finished', threads.filter((t) => t.phase === 'finished')),
  ].filter((g) => g.threads.length > 0);
}

export interface MailThreadHead { title: string; state: string; dropped: string | null }

/** The thread view's head: who talks to whom, the thread's state as in the list,
 *  and how many older messages the store trimmed (null when none). */
export function threadHead(t: Pick<MailThread, 'starter' | 'peer' | 'state' | 'reason' | 'dropped'>, boxes: readonly MailBoxRef[]): MailThreadHead {
  const n = Number(t.dropped) || 0;
  return {
    title: `${participant(t.starter, boxes)} → ${participant(t.peer, boxes)}`,
    state: threadState(t.state, t.reason),
    dropped: n > 0 ? `${n} older ${n === 1 ? 'message is' : 'messages are'} no longer kept` : null,
  };
}

// The Messages drawer's empty states and its one-line failures.
export const MAIL_NO_THREADS = 'No messages yet.';
export const MAIL_NO_REFUSALS = 'Nothing refused.';
export const MAIL_NO_FILES = 'No files shared yet.';
const oneLine = (s: string) => s.replace(/\s+/g, ' ').trim();
export function messagesLoadError(message: string): string { return `Messages could not be loaded: ${oneLine(message)}`; }
export function stopFailedLine(message: string): string { return `Could not stop this thread: ${oneLine(message)}`; }

const MESSAGE_STATE: Record<string, string> = { queued: 'waiting', handed: 'handed over', delivered: 'delivered', dropped: 'dropped' };

const pad = (n: number) => String(n).padStart(2, '0');
/** Local `YYYY-MM-DD HH:MM`. */
function clock(at: number): string {
  const d = new Date(at);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

// The one line a note shows, by kind: the server's `noteLine` (agentMailText.js), copied because the
// bundle does not import server code. `who` is the peer, `<box label>/<session>`.
const NOTE_LINE: Record<string, (who: string, started: boolean) => string> = {
  'turn-ended': (who, started) => (started ? `${who} said it had started, then ended its turn without a report` : `${who} ended its turn without replying`),
  'agent-gone': (who) => `${who} is no longer running an agent`,
};

/** A note's line about `who`; a kind this bundle does not know (a newer server) gets a neutral one. */
export function noteLine(note: string, who: string, started = false): string {
  return Object.hasOwn(NOTE_LINE, note) ? NOTE_LINE[note](who, started) : `a status note about ${who}`;
}

/** The sender a note row names: Tmuxifier wrote it, not the peer it is about. */
export const NOTE_WHO = 'Tmuxifier';

export interface MailMessageRow { who: string; when: string; state: string; body: string; ask?: string }

/** What the message's work was asked to run on, in the words `tmx read` uses (agentMailText.js). */
function askLine({ model, effort, via }: NonNullable<MailMessage['ask']>): string {
  return `${via === 'launch' ? 'runs on' : 'asked for'} ${[model, effort && `${effort} effort`].filter(Boolean).join(', ')}`;
}

/** A message its lead marked as expecting no reply, that its receiver has: a note is never about one.
 *  (The server's `noReplyTaken`, agentMailWatch.js.) */
const noReplyTaken = (m: MailMessage): boolean => m.from === 'starter' && m.noReply === true && m.state === 'delivered';

/** Had the other agent said, since the message the note is about, that its report was still to come?
 *  (The server's `startedBefore`.) */
function startedBefore(messages: readonly MailMessage[], note: MailMessage): boolean {
  for (let i = messages.indexOf(note) - 1; i >= 0; i--) {
    if (messages[i].progress === true) return true;
    if (messages[i].from === 'starter' && !noReplyTaken(messages[i])) return false;
  }
  return false;
}

export function messageRow(m: MailMessage, thread: Pick<MailThread, 'starter' | 'peer'> & Partial<Pick<MailThread, 'messages'>>, boxes: readonly MailBoxRef[]): MailMessageRow {
  const side = m.from === 'peer' ? thread.peer : thread.starter;
  const note = m.kind === 'note';
  return {
    who: note ? NOTE_WHO : participant(side, boxes),
    when: clock(m.at),
    state: (Object.hasOwn(MESSAGE_STATE, m.state) ? MESSAGE_STATE[m.state] : String(m.state)) + (m.progress ? ', report to come' : '') + (m.noReply === true ? ', no reply expected' : ''),
    body: note ? noteLine(String(m.note), participant(thread.peer, boxes), startedBefore(thread.messages ?? [], m)) : m.body,
    ...(m.ask ? { ask: askLine(m.ask) } : {}),
  };
}

export interface MailRefusalRow { when: string; who: string; target: string; reason: string }

export function refusalRow(r: MailRefusal, boxes: readonly MailBoxRef[], now: number): MailRefusalRow {
  return { when: relAge(r.at, now), who: participant(r.from, boxes), target: r.target, reason: r.reason };
}

// --- Attached files (attachments design 5.7) ---
// A file's name, type and digest come from the box that sent it (the name passed the host's
// file name rule, the type is the host's own label): shown as they are, as text. A removed
// file keeps its row and says why; only a file whose bytes are still held, and whose id has
// the shape of a file id, offers a download. The thread view also says who fetched each file
// and when (the store keeps the newest 20 fetches and counts them all).

/** The mail store's file id: `f-` and 8 characters of its look-alike-free alphabet. */
const FILE_ID_RE = /^f-[a-hj-km-np-z2-9]{8}$/;

/** The download link for a file id, or null for anything that is not one (no link is built). */
export function fileHref(id: string): string | null {
  return FILE_ID_RE.test(id) ? mailFileHref(id) : null;
}

/** The status line's tone: removed bytes, at least one fetch, or neither (''). */
export type MailFileTone = '' | 'fetched' | 'removed';
function fileTone(e: { removed?: string | null; fetchCount: number }): MailFileTone {
  if (e.removed) return 'removed';
  return Number(e.fetchCount) > 0 ? 'fetched' : '';
}

/** A file size as the agents read it: the server's `fmtSize` (agentMailText.js), the same rule
 *  in both runtimes, pinned equal by test/agentMailView.test.js. */
export function fmtSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1048576) return `${Math.ceil(bytes / 1024)} KB`;
  const mb = bytes / 1048576;
  const tenths = Math.round(mb * 10) / 10;
  return tenths < 10 ? `${tenths.toFixed(1)} MB` : `${Math.round(mb)} MB`;
}

const GIB = 1024 * 1024 * 1024;
/** Attached bytes held against the bound (a whole number of GB by config): below 1 GB the used
 *  part reads as a file size does (`48 KB of 5 GB`, `0 B of 5 GB`), so a few small files never
 *  read as `0.0 GB`; from 1 GB, in GB with one decimal (`1.2 GB of 5 GB`). */
export function usageLine(used: number, limit: number): string {
  const part = used < GIB ? fmtSize(used) : `${(used / GIB).toFixed(1)} GB`;
  return `${part} of ${Math.round(limit / GIB)} GB`;
}

/** `removed: storage limit`, `not fetched`, or `fetched 2026-12-01 14:02` (the newest fetch). */
export function fileStatus(e: { removed: string | null; fetchCount: number; lastFetchAt: number | null }): string {
  if (e.removed) return `removed: ${e.removed}`;
  if (!(Number(e.fetchCount) > 0)) return 'not fetched';
  return e.lastFetchAt == null ? 'fetched' : `fetched ${clock(e.lastFetchAt)}`;
}

export interface MailFileRow { name: string; size: string; type: string; route: string; thread: string; status: string; tone: MailFileTone; canDownload: boolean }

/** A row of the Files tab: `route` is the message's sender → its recipient, `thread` its thread id. */
export function fileRow(e: MailFileEntry, boxes: readonly MailBoxRef[]): MailFileRow {
  return {
    name: e.name,
    size: fmtSize(e.size),
    type: e.type,
    route: `${participant(e.from, boxes)} → ${participant(e.to, boxes)}`,
    thread: e.threadId,
    status: fileStatus(e),
    tone: fileTone(e),
    canDownload: !e.removed && FILE_ID_RE.test(e.id),
  };
}

export interface MailMessageFile {
  id: string; name: string; size: string; type: string; sha256: string; status: string; tone: MailFileTone;
  /** `fetched by <box>/<session> <YYYY-MM-DD HH:MM>`, newest first, then `and <n> earlier` when
   *  the store counted more fetches than it keeps. None for a file never fetched. */
  fetches: string[];
  canDownload: boolean;
}

// Who fetched a file and when, newest first. The store appends, so its list is oldest first;
// it is sorted by time anyway (equal times keep the later entry first). A removed file keeps
// these lines: they are the trace of who took it before the bytes went.
function fetchLines(f: MailFile, boxes: readonly MailBoxRef[]): string[] {
  const kept = (f.fetches ?? []).map((x, i) => ({ x, i })).sort((a, b) => b.x.at - a.x.at || b.i - a.i);
  const lines = kept.map(({ x }) => `fetched by ${participant(x, boxes)} ${clock(x.at)}`);
  const earlier = (Number(f.fetchCount) || 0) - kept.length;
  if (earlier > 0) lines.push(`and ${earlier} earlier`);
  return lines;
}

/** The files listed under a message's text in the thread view; none for a message without files. */
export function messageFiles(m: MailMessage, boxes: readonly MailBoxRef[]): MailMessageFile[] {
  return (m.files ?? []).map((f) => {
    const lastFetchAt = (f.fetches ?? []).reduce<number | null>((n, x) => (n === null || x.at > n ? x.at : n), null);
    return {
      id: f.id,
      name: f.name,
      size: fmtSize(f.size),
      type: f.type,
      sha256: f.sha256,
      status: fileStatus({ removed: f.removed ?? null, fetchCount: f.fetchCount, lastFetchAt }),
      tone: fileTone(f),
      fetches: fetchLines(f, boxes),
      canDownload: !f.removed && FILE_ID_RE.test(f.id),
    };
  });
}

const sameSet = (a: readonly string[], b: readonly string[]) => {
  const sa = new Set(a);
  const sb = new Set(b);
  return sa.size === sb.size && [...sa].every((x) => sb.has(x));
};

/** Whether saving `b` would change `a`. List order does not count. */
export function policyChanged(a: MailPolicy, b: MailPolicy): boolean {
  return a.send !== b.send || a.receive !== b.receive
    || !sameSet(a.sendTo, b.sendTo) || !sameSet(a.receiveFrom, b.receiveFrom);
}

// The "also write the matching entry" choice, kept per list entry: it follows
// the tick at the moment the box is added to that list, and leaves with the box
// when it is removed. A single set of ids used to outlive a removal, so a box
// added back with the tick off still had its counterpart written.
export type MailListKey = 'sendTo' | 'receiveFrom';
export type MailMirrorMarks = Readonly<Record<MailListKey, readonly string[]>>;
export const NO_MIRROR: MailMirrorMarks = { sendTo: [], receiveFrom: [] };

/** `listed` is that list as the modal opened it: a box already there has no new entry to mirror. */
export function mirrorOnAdd(marks: MailMirrorMarks, list: MailListKey, id: string, at: { tick: boolean; listed: readonly string[] }): MailMirrorMarks {
  const rest = marks[list].filter((x) => x !== id);
  return { ...marks, [list]: at.tick && !at.listed.includes(id) ? [...rest, id] : rest };
}

export function mirrorOnRemove(marks: MailMirrorMarks, list: MailListKey, id: string): MailMirrorMarks {
  return { ...marks, [list]: marks[list].filter((x) => x !== id) };
}

/** The PUT's `mirror`: per list, the ids marked there and still in that list. The
 *  server mirrors each list only from its own key, so an entry added with the tick
 *  off (or already listed when the modal opened) is never mirrored. */
export function mirrorToSend(marks: MailMirrorMarks, draft: Pick<MailPolicy, MailListKey>): MailMirror {
  return {
    sendTo: marks.sendTo.filter((id) => draft.sendTo.includes(id)),
    receiveFrom: marks.receiveFrom.filter((id) => draft.receiveFrom.includes(id)),
  };
}

/** Whether GET /api/ui-config says the server runs agent messaging. Only an
 *  explicit `true` counts: an older server, a malformed value or a failed read is off. */
export function mailEnabledFrom(cfg: unknown): boolean {
  return !!cfg && typeof cfg === 'object' && (cfg as { agentMail?: unknown }).agentMail === true;
}
