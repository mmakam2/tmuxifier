// The pure half of the host-sudo approval prompt: what is pending, what the prompt says and which
// state it is in, the WebAuthn request built from a pending request, and the three routes behind
// it. The DOM half is hostSudoPrompt.ts; everything here runs under Vitest without a DOM.
//
// WHAT THE PROMPT IS. When the operator runs `sudo` in the Host Shell, a root-run helper asks the
// server to have a passkey sign a nonce, and the server holds that as one pending request. This
// tab claims it, shows what asked, and on Approve runs the WebAuthn ceremony and posts the result.
// The helper, not this tab and not the server, decides whether the signature is good: nothing here
// verifies anything, and the server only relays.
//
// WHAT IT DOES NOT PROVE. `command` and `tty` are what the asker said. A process running as the
// service user can ask with text of its choosing, so the prompt shows them as the request's own
// words (CAVEAT says so) and an approval is root for whatever asked. The text comes from the
// host: it is only ever put on the page with textContent.
//
// Every fetch goes through http.ts, so a 401 reaches the shared login seam.
import { jsonFetch, jsonBody, statusOf } from './http';
import { b64uToBytes, type serializeAssertion } from './passkeys';

export interface SudoPending {
  id: string;
  challenge: string;      // base64url, the nonce the passkey signs
  rpId: string;
  credentialIds: string[]; // base64url
  command: string;
  tty: string;
  expiresInMs: number;
}

/** What `serializeAssertion` returns; only the credential id and three response strings are sent. */
export type SerializedAssertion = ReturnType<typeof serializeAssertion>;

/** A tab may claim a request only while the operator can see it: visible and focused. */
export function canClaim(doc: { visibilityState: string; hasFocus(): boolean }): boolean {
  return doc.visibilityState === 'visible' && doc.hasFocus();
}

/** How often an open prompt asks the server whether its request is still pending. */
export const RECHECK_MS = 2000;

/**
 * After the prompt opens, and after it returns to ready from a cancelled or failed try, nothing
 * activates for this long. The operator is usually typing into the terminal when it appears, and
 * the browser turns a stray Enter (or a Space) into a click on whichever button has focus.
 */
export const ARM_MS = 700;

/** What the page knows about one activation of a button. */
export interface ActivationFacts {
  /** The click came from the keyboard (`event.detail === 0`), not a pointer. */
  viaKeyboard: boolean;
  /** An Enter or Space keydown that was not a repeat began on this same button while it had focus. */
  keydownOnThisButton: boolean;
}

/**
 * Whether a click on Approve or Deny counts. Never inside the arming window (a pointer click
 * included: a click aimed at the terminal can land on a button that just appeared under the
 * pointer). After it, a pointer click counts; a click from the keyboard counts only when its own
 * non-repeat key press began on that button, so a key typed ahead into the terminal, an
 * auto-repeat, or a key pressed on the other button never does.
 */
export function mayActivate(f: ActivationFacts & { now: number; armedAt: number }): boolean {
  if (!(f.now - f.armedAt >= ARM_MS)) return false;
  return f.viaKeyboard ? f.keydownOnThisButton : true;
}
const LONGEST_MS = 60000; // the helper's own deadline
const SHORTEST_MS = 1000;

/** The WebAuthn request for a pending request: exactly its credentials, verification required. */
export function sudoRequestOptions(p: SudoPending): PublicKeyCredentialRequestOptions {
  const left = Number.isFinite(p.expiresInMs) ? p.expiresInMs : 0;
  return {
    challenge: b64uToBytes(p.challenge) as BufferSource,
    rpId: p.rpId,
    allowCredentials: p.credentialIds.map((id) => ({ type: 'public-key' as const, id: b64uToBytes(id) as BufferSource })),
    userVerification: 'required',
    timeout: Math.max(SHORTEST_MS, Math.min(left, LONGEST_MS)),
  };
}

// ---- what the prompt says ----

export const HEADING = 'Approve sudo on this host?';
export const CAVEAT = 'Shown as the request states it. Approving gives root to whatever asked.';
export const CANCELLED_NOTE = 'No passkey was used. Try again, or deny to get the password prompt.';
export const FAILED_NOTE = 'Could not send the approval. Try again, or deny to get the password prompt.';
export const NO_WEBAUTHN_NOTE = 'This browser cannot use passkeys here. Deny to get the password prompt.';
export const WAITING_NOTE = 'Waiting for your passkey…';

/** The line under the command. An empty terminal name is said, not left blank. */
export function askedFrom(tty: string): string {
  return tty.trim() === '' ? 'asked from an unknown terminal' : `asked from ${tty}`;
}

/** The command as the prompt shows it. An empty one is `sudo` alone. A command the host cut ends in `…` and is shown as is. */
export function commandText(command: string): string {
  return command.trim() === '' ? 'sudo' : command;
}

// ---- the prompt's state ----

export type PromptState =
  | { kind: 'closed' }
  | { kind: 'ready'; pending: SudoPending; note: string }
  | { kind: 'approving'; pending: SudoPending };

export type PromptEvent =
  | { type: 'pending'; pending: SudoPending | null }
  | { type: 'approve' }
  | { type: 'cancelled' }   // no passkey was used, or the server refused the answer (the request is still pending)
  | { type: 'failed' }      // the approval could not be sent (network, 5xx); the request is still pending
  | { type: 'answered' }
  | { type: 'gone' }        // 409: the request ended
  | { type: 'deny' };

/**
 * The next state. `pending` is what the server last reported: null closes an open prompt, the
 * same id changes nothing (so a note and a waiting passkey survive the 2 s re-check) and another
 * id replaces the request. Only a `pending` event opens a closed prompt, and the caller feeds it
 * only for a request this tab has claimed.
 */
export function nextPromptState(s: PromptState, e: PromptEvent): PromptState {
  switch (e.type) {
    case 'pending':
      if (e.pending === null) return { kind: 'closed' };
      if (s.kind !== 'closed' && s.pending.id === e.pending.id) return s;
      return { kind: 'ready', pending: e.pending, note: '' };
    case 'approve':
      return s.kind === 'ready' ? { kind: 'approving', pending: s.pending } : s;
    case 'cancelled':
      return s.kind === 'approving' ? { kind: 'ready', pending: s.pending, note: CANCELLED_NOTE } : s;
    case 'failed':
      return s.kind === 'approving' ? { kind: 'ready', pending: s.pending, note: FAILED_NOTE } : s;
    case 'answered':
    case 'gone':
    case 'deny':
      return { kind: 'closed' };
  }
}

export interface PromptView {
  command: string;
  asked: string;
  note: string;
  canApprove: boolean;
  canDeny: boolean;
  /** Whether the open prompt sends focus that leaves it back to its panel (focusGuardActive). */
  guardFocus: boolean;
}

/**
 * Whether the prompt's focus guard holds: while it is ready, and not while it is `approving`, the
 * whole ceremony: from Approve until navigator.credentials.get and then the answer's POST have
 * returned (or the prompt ends). While it rests, keys typed can reach the terminal behind, and so
 * the waiting `sudo`'s terminal as type-ahead; both buttons are off, so they cannot answer. The
 * guard keeps the terminal behind from taking focus while the operator may still be typing;
 * during the ceremony focus belongs to the passkey sheet, which a password manager may draw
 * inside the page, and pulling it back to the panel would take the sheet's keyboard away. When
 * the ceremony ends without an answer the state is ready again, the guard holds, and the repaint
 * puts focus on the panel.
 */
export function focusGuardActive(s: PromptState): boolean {
  return s.kind === 'ready';
}

/**
 * What the open prompt shows, or null while it is closed. Without WebAuthn the prompt still
 * appears so the operator can deny, with Approve off and the reason in the note.
 */
export function promptView(s: PromptState, webauthn: boolean): PromptView | null {
  if (s.kind === 'closed') return null;
  const base = { command: commandText(s.pending.command), asked: askedFrom(s.pending.tty), guardFocus: focusGuardActive(s) };
  if (s.kind === 'approving') return { ...base, note: WAITING_NOTE, canApprove: false, canDeny: false };
  return { ...base, note: s.note || (webauthn ? '' : NO_WEBAUTHN_NOTE), canApprove: webauthn, canDeny: true };
}

// ---- the routes ----

/** A pending request from the server, or null for anything this client does not understand. */
export function asPending(x: unknown): SudoPending | null {
  if (x === null || typeof x !== 'object') return null;
  const o = x as Record<string, unknown>;
  const { id, challenge, rpId, credentialIds, command, tty, expiresInMs } = o;
  if (typeof id !== 'string' || id === '' || typeof challenge !== 'string' || typeof rpId !== 'string') return null;
  if (!Array.isArray(credentialIds) || !credentialIds.every((c) => typeof c === 'string')) return null;
  if (typeof command !== 'string' || typeof tty !== 'string') return null;
  if (typeof expiresInMs !== 'number' || !Number.isFinite(expiresInMs)) return null;
  return { id, challenge, rpId, credentialIds: [...credentialIds as string[]], command, tty, expiresInMs };
}

// A 409 is the ordinary "that request is over": false, not an error. Anything else, a 404
// included, rejects with the HttpError for the caller to read with statusOf.
async function settled(call: Promise<unknown>): Promise<boolean> {
  try { await call; return true; } catch (e) {
    if (statusOf(e) === 409) return false;
    throw e;
  }
}

export const hostSudoApi = {
  /** The pending request, or null. Rejects with the HttpError on 404 (the feature is off): stop asking. */
  async pending(): Promise<SudoPending | null> {
    const body = await jsonFetch<{ pending?: unknown }>('/api/host-sudo');
    return asPending(body?.pending);
  },
  claim(id: string): Promise<boolean> {
    return settled(jsonFetch('/api/host-sudo/claim', jsonBody('POST', { id })));
  },
  /** Rejects with status 400 when the server refused the fields: the request is still pending. */
  answer(id: string, a: SerializedAssertion): Promise<boolean> {
    const { clientDataJSON, authenticatorData, signature } = a.response;
    return settled(jsonFetch('/api/host-sudo/answer', jsonBody('POST', {
      id, credentialId: a.id, response: { clientDataJSON, authenticatorData, signature },
    })));
  },
  deny(id: string): Promise<boolean> {
    return settled(jsonFetch('/api/host-sudo/answer', jsonBody('POST', { id, deny: true })));
  },
};

export type HostSudoApi = typeof hostSudoApi;
