// Fetch layer for agent messaging (design 6.11/6.12), in the mold of
// fleetScripts.ts. Every call goes through http.ts so an expired session reaches
// the central 401 seam. The routes are browser-session only; the server answers
// 404 `agent messaging is off` when TMUXIFIER_AGENT_MAIL disables them.
//
// The types mirror what server.js returns (Task 10's "response shapes as built").
// Everything in a thread, a refusal or a file entry is box output: render it as
// text only. A file's bytes are never fetched here: mailFileHref is a link.
import { jsonFetch, jsonBody } from './http';

export interface MailPolicy {
  send: boolean;
  sendTo: string[];
  receive: boolean;
  receiveFrom: string[];
}

/** PUT body: the policy plus the ids whose counterpart entry the server also writes. */
/** Per list, the ids whose counterpart entry the save also writes on that box:
 *  `sendTo` ids gain this box in their receiveFrom, `receiveFrom` ids in their sendTo. */
export interface MailMirror { sendTo: string[]; receiveFrom: string[] }
export interface MailPolicyUpdate extends MailPolicy { mirror: MailMirror }

/** The four codes agentMailPolicy.mayStart returns. */
export type MailPairCode = 'send-off' | 'not-in-send-list' | 'receive-off' | 'not-in-receive-list';
export type MailPairResult = { ok: true } | { ok: false; code: MailPairCode };

/** One other box named in this box's lists: `send` is this box → it, `receive` is it → this box;
 *  null when that list does not name it. */
export interface MailPair {
  boxId: string;
  send: MailPairResult | null;
  receive: MailPairResult | null;
}

export type MailForwardState = 'off' | 'down' | 'error' | 'up';
/**
 * `shares a connection with <label>`: an earlier box in the list holds this box's ssh connection.
 * `connection not resolved`: this box's ssh connection could not be resolved, so it runs nothing.
 * `waiting for <label>'s connection to resolve`, `waiting for <a> and <b>'s connections to resolve`,
 * `waiting for <a>, <b> and N more's connections to resolve`: no forward starts until every box
 * resolves; the reason names the boxes that do not. Labels are the operator's text: render as text.
 */
export type MailForwardError = 'socket path too long' | 'bad home' | 'forward failed' | 'not verified' | 'listen failed'
  | 'connection not resolved'
  | `waiting for ${string}'s connection to resolve` | `waiting for ${string}'s connections to resolve`
  | `shares a connection with ${string}`;
export interface MailStatus {
  state: MailForwardState;
  /** null = not known yet. */
  installed: boolean | null;
  /** Agent sessions on the box with a waiter connected. */
  listening: number;
  /** Present only when state is 'error'. */
  error?: MailForwardError;
}

/** GET and PUT /api/boxes/:id/mail. */
export interface MailBoxView {
  policy: MailPolicy;
  pairs: MailPair[];
  status: MailStatus;
}

export interface MailParticipant { boxId: string; session: string }
/** `worker closed`: Tmuxifier closed the idle worker the thread was addressed to; `worker ended`: that
 *  worker ended some other way. */
export type MailCloseReason = 'operator' | 'permission withdrawn' | 'box removed' | 'storage limit' | 'worker did not start'
  | 'worker closed' | 'worker ended';
export type MailThreadState = 'open' | 'closed';
/** Whether a thread is still going, as the server judges it (agentMailWatch.js `threadPhase`): a closed
 *  one is finished, and so is one whose newest message is a report its lead has had for two hours. */
export type MailThreadPhase = 'active' | 'finished';
export type MailMessageState = 'queued' | 'handed' | 'delivered' | 'dropped';

/** One row of GET /api/mail/threads. */
export interface MailThreadSummary {
  id: string;
  starter: MailParticipant;
  peer: MailParticipant;
  state: MailThreadState;
  /** null while open. */
  reason: MailCloseReason | null;
  createdAt: number;
  activeAt: number;
  /** Messages held (notes are not counted). */
  count: number;
  /** Older messages trimmed from the thread. */
  dropped: number;
  /** A ready-made phrase from the server; shown as it is, a report's with its age after it. */
  status: string;
  phase: MailThreadPhase;
  /** When the lead received the report that is the thread's newest message; null when it is not one. */
  reportedAt: number | null;
}

/** The label the host gave a file from its first bytes (never the sender's claim). */
export type MailFileType = 'image/png' | 'image/jpeg' | 'image/gif' | 'image/webp' | 'pdf' | 'gzip' | 'zip' | 'text' | 'binary';

/** One file a message carries (GET /api/mail/threads/:id). The name is the sender's and passed
 *  the host's file name rule; render it as text like everything else here. */
export interface MailFile {
  id: string;
  name: string;
  size: number;
  type: MailFileType;
  sha256: string;
  /** Present only once the bytes are gone: why (`storage limit`, `missing`); the entry stays. */
  removed?: string;
  /** The newest fetches by the agents, oldest first (the operator's downloads are not recorded). */
  fetches: { boxId: string; session: string; at: number }[];
  fetchCount: number;
}

/** The kinds of a note: the other agent ended its turn without replying, or is no longer running. */
export type MailNoteKind = 'turn-ended' | 'agent-gone';

/** A thread entry. `kind: 'note'` is a status line Tmuxifier itself added about the peer, never an
 *  agent's words: it has `note`, `from: 'peer'` and an empty body (the wording is the drawer's). The
 *  thread list's `count` leaves notes out. */
export interface MailMessage {
  id: string;
  kind: 'task' | 'reply' | 'note';
  /** Present only on a note. */
  note?: MailNoteKind;
  from: 'starter' | 'peer';
  body: string;
  at: number;
  state: MailMessageState;
  handedAt?: number;
  handedPane?: string;
  deliveredAt?: number;
  /** When the pane this entry waits for was told, in the middle of a turn, that mail is waiting.
   *  The entry is still `queued`: nothing was delivered. */
  toldAt?: number;
  /** Present only on a first message whose sender said what the work should run on: `launch` is the
   *  agent this message started, `subagent` a request to one that was already running. */
  ask?: { model?: string; effort?: string; via: 'launch' | 'subagent' };
  /** Present only on a reply whose writer said that its report is still to come. */
  progress?: true;
  /** Present only on a later message of the thread's starter that said it expects no reply. */
  noReply?: true;
  /** Present only on a message that carries files. */
  files?: MailFile[];
}

/** One row of GET /api/mail/files (newest first): a file, its message and that message's sides. */
export interface MailFileEntry {
  id: string;
  name: string;
  size: number;
  type: MailFileType;
  sha256: string;
  /** Why the bytes are gone (`storage limit`, `missing`); null while they are held. */
  removed: string | null;
  fetchCount: number;
  /** The newest fetch's time; null when never fetched. */
  lastFetchAt: number | null;
  threadId: string;
  messageId: string;
  /** The message's time. */
  at: number;
  /** The side that sent the message. */
  from: MailParticipant;
  to: MailParticipant;
  state: MailMessageState;
}

/** GET /api/mail/files: attached bytes held, the bound on them, and every file. */
export interface MailFilesView { used: number; limit: number; files: MailFileEntry[] }

/** GET /api/mail/threads/:id: the stored copy as it is. */
export interface MailThread {
  v: number;
  id: string;
  starter: MailParticipant;
  peer: MailParticipant;
  state: MailThreadState;
  createdAt: number;
  activeAt: number;
  dropped: number;
  /** Present only once closed. */
  reason?: MailCloseReason;
  messages: MailMessage[];
}

/** One row of GET /api/mail/refusals (newest first). */
export interface MailRefusal {
  at: number;
  from: MailParticipant;
  /** What the sender typed, control-stripped and cut by the server. */
  target: string;
  /** A ready-made sentence from the server; shown as it is. */
  reason: string;
}

const boxPath = (boxId: string) => `/api/boxes/${encodeURIComponent(boxId)}/mail`;

/** Where a file downloads from. The drawer puts it on an `<a download>`: the browser navigates
 *  there and saves what the server sends as an attachment, so no fetch is made here and no byte
 *  of a file is ever read by the page. */
export function mailFileHref(id: string): string {
  return `/api/mail/files/${encodeURIComponent(id)}`;
}

export const mailApi = {
  async threads() { return (await jsonFetch<{ threads: MailThreadSummary[] }>('/api/mail/threads')).threads; },
  async thread(id: string) { return (await jsonFetch<{ thread: MailThread }>(`/api/mail/threads/${encodeURIComponent(id)}`)).thread; },
  close(id: string) { return jsonFetch<{ ok: true }>(`/api/mail/threads/${encodeURIComponent(id)}/close`, { method: 'POST' }); },
  async refusals() { return (await jsonFetch<{ refusals: MailRefusal[] }>('/api/mail/refusals')).refusals; },
  files(): Promise<MailFilesView> { return jsonFetch<MailFilesView>('/api/mail/files'); },
  boxMail(boxId: string) { return jsonFetch<MailBoxView>(boxPath(boxId)); },
  saveBoxMail(boxId: string, body: MailPolicyUpdate) { return jsonFetch<MailBoxView>(boxPath(boxId), jsonBody('PUT', body)); },
};
