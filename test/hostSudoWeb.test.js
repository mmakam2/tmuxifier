import { test, expect, afterEach } from 'vitest';
import {
  canClaim, sudoRequestOptions, nextPromptState, promptView, askedFrom, commandText, asPending, hostSudoApi,
  CANCELLED_NOTE, FAILED_NOTE, NO_WEBAUTHN_NOTE, WAITING_NOTE, CAVEAT, RECHECK_MS, ARM_MS, mayActivate, focusGuardActive,
} from '../src/web/hostSudo.ts';
import { createHostSudoPrompt } from '../src/web/hostSudoPrompt.ts';
import { onUnauthorized } from '../src/web/http.ts';
import { bytesToB64u } from '../src/web/passkeys.ts';

// The browser half of the host's passkey-approved sudo. Vitest has no DOM, so this file holds the
// pure half (state, options, text, the fetch layer) and the paths of check() that end before the
// prompt is drawn. What the prompt looks like and how it takes focus is the Playwright spec's.

const b64u = (...bytes) => bytesToB64u(new Uint8Array(bytes).buffer);

const pending = {
  id: 'req-1',
  challenge: b64u(1, 2, 3, 4),
  rpId: 'tmuxifier.example.com',
  credentialIds: [b64u(9, 8, 7), b64u(250, 251)],
  command: 'sudo systemctl restart nginx',
  tty: 'pts/3',
  expiresInMs: 48000,
};
const other = { ...pending, id: 'req-2', command: 'sudo id' };

test('canClaim needs visible and focused', () => {
  expect(canClaim({ visibilityState: 'visible', hasFocus: () => true })).toBe(true);
  expect(canClaim({ visibilityState: 'visible', hasFocus: () => false })).toBe(false);
  expect(canClaim({ visibilityState: 'hidden', hasFocus: () => true })).toBe(false);
});

test('sudoRequestOptions lists exactly the given credentials and requires verification', () => {
  const o = sudoRequestOptions(pending);
  expect(o.rpId).toBe('tmuxifier.example.com');
  expect(o.userVerification).toBe('required');
  expect([...new Uint8Array(o.challenge)]).toEqual([1, 2, 3, 4]);
  expect(o.allowCredentials.map((c) => c.type)).toEqual(['public-key', 'public-key']);
  expect(o.allowCredentials.map((c) => [...new Uint8Array(c.id)])).toEqual([[9, 8, 7], [250, 251]]);
  expect(o.timeout).toBe(48000);
});

test('the timeout is the time the request has left, at most 60 s and at least 1 s', () => {
  expect(sudoRequestOptions({ ...pending, expiresInMs: 90000 }).timeout).toBe(60000);
  expect(sudoRequestOptions({ ...pending, expiresInMs: 60000 }).timeout).toBe(60000);
  expect(sudoRequestOptions({ ...pending, expiresInMs: 1200 }).timeout).toBe(1200);
  expect(sudoRequestOptions({ ...pending, expiresInMs: 300 }).timeout).toBe(1000);
  expect(sudoRequestOptions({ ...pending, expiresInMs: 0 }).timeout).toBe(1000);
  expect(sudoRequestOptions({ ...pending, expiresInMs: -5 }).timeout).toBe(1000);
  expect(sudoRequestOptions({ ...pending, expiresInMs: Number.NaN }).timeout).toBe(1000);
});

test('a pending request opens the prompt ready, with an empty note', () => {
  expect(nextPromptState({ kind: 'closed' }, { type: 'pending', pending }))
    .toEqual({ kind: 'ready', pending, note: '' });
});

test('approve moves ready to approving', () => {
  expect(nextPromptState({ kind: 'ready', pending, note: '' }, { type: 'approve' }))
    .toEqual({ kind: 'approving', pending });
});

test('a note from an earlier try is dropped once the passkey is asked for again', () => {
  const s = nextPromptState({ kind: 'ready', pending, note: CANCELLED_NOTE }, { type: 'approve' });
  expect(s).toEqual({ kind: 'approving', pending });
  expect('note' in s).toBe(false);
});

test('a cancelled passkey returns the prompt to ready', () => {
  const s = nextPromptState({ kind: 'approving', pending }, { type: 'cancelled' });
  expect(s).toEqual({ kind: 'ready', pending, note: 'No passkey was used. Try again, or deny to get the password prompt.' });
  expect(CANCELLED_NOTE).toBe('No passkey was used. Try again, or deny to get the password prompt.');
});

test('a failed send returns the prompt to ready with its own note', () => {
  const s = nextPromptState({ kind: 'approving', pending }, { type: 'failed' });
  expect(s).toEqual({ kind: 'ready', pending, note: 'Could not send the approval. Try again, or deny to get the password prompt.' });
  expect(FAILED_NOTE).toBe('Could not send the approval. Try again, or deny to get the password prompt.');
});

test('cancelled and failed mean nothing to a prompt that is not waiting for a passkey', () => {
  const ready = { kind: 'ready', pending, note: '' };
  for (const type of ['cancelled', 'failed']) {
    expect(nextPromptState(ready, { type })).toBe(ready);
    expect(nextPromptState({ kind: 'closed' }, { type })).toEqual({ kind: 'closed' });
  }
});

test('a 409 closes without an error', () => {
  expect(nextPromptState({ kind: 'approving', pending }, { type: 'gone' })).toEqual({ kind: 'closed' });
  expect(nextPromptState({ kind: 'ready', pending, note: '' }, { type: 'gone' })).toEqual({ kind: 'closed' });
});

test('pending:null closes an open prompt', () => {
  expect(nextPromptState({ kind: 'ready', pending, note: '' }, { type: 'pending', pending: null })).toEqual({ kind: 'closed' });
  expect(nextPromptState({ kind: 'approving', pending }, { type: 'pending', pending: null })).toEqual({ kind: 'closed' });
  expect(nextPromptState({ kind: 'closed' }, { type: 'pending', pending: null })).toEqual({ kind: 'closed' });
});

test('a different id replaces the request, and the same id changes nothing', () => {
  expect(nextPromptState({ kind: 'ready', pending, note: CANCELLED_NOTE }, { type: 'pending', pending: other }))
    .toEqual({ kind: 'ready', pending: other, note: '' });
  expect(nextPromptState({ kind: 'approving', pending }, { type: 'pending', pending: other }))
    .toEqual({ kind: 'ready', pending: other, note: '' });
  // The same request seen again by the 2 s re-check keeps the note and keeps waiting for the passkey.
  const ready = { kind: 'ready', pending, note: CANCELLED_NOTE };
  expect(nextPromptState(ready, { type: 'pending', pending: { ...pending, expiresInMs: 100 } })).toBe(ready);
  const approving = { kind: 'approving', pending };
  expect(nextPromptState(approving, { type: 'pending', pending: { ...pending, expiresInMs: 100 } })).toBe(approving);
});

test('answered and deny close', () => {
  for (const s of [{ kind: 'ready', pending, note: '' }, { kind: 'approving', pending }]) {
    expect(nextPromptState(s, { type: 'answered' })).toEqual({ kind: 'closed' });
    expect(nextPromptState(s, { type: 'deny' })).toEqual({ kind: 'closed' });
  }
});

test('nothing but a pending request opens a closed prompt, and approve is not repeated', () => {
  const closed = { kind: 'closed' };
  for (const type of ['approve', 'cancelled', 'failed', 'answered', 'gone', 'deny']) {
    expect(nextPromptState(closed, { type })).toEqual({ kind: 'closed' });
  }
  const approving = { kind: 'approving', pending };
  expect(nextPromptState(approving, { type: 'approve' })).toBe(approving);
});

test('an empty tty and an empty command have their own text', () => {
  expect(askedFrom('pts/3')).toBe('asked from pts/3');
  expect(askedFrom('')).toBe('asked from an unknown terminal');
  expect(askedFrom('   ')).toBe('asked from an unknown terminal');
  expect(commandText('sudo id')).toBe('sudo id');
  expect(commandText('')).toBe('sudo');
  expect(commandText('  ')).toBe('sudo');
  // A command the host cut ends in an ellipsis and is shown as it is.
  expect(commandText('sudo tar czf /tmp/a.tgz /etc/…')).toBe('sudo tar czf /tmp/a.tgz /etc/…');
});

test('the focus guard holds while the prompt is ready and rests while the passkey is asked for', () => {
  // While navigator.credentials.get runs, a password manager may draw its passkey sheet inside the
  // page: the guard must not pull focus away from it. Back to ready, it holds again.
  expect(focusGuardActive({ kind: 'ready', pending, note: '' })).toBe(true);
  expect(focusGuardActive({ kind: 'ready', pending, note: CANCELLED_NOTE })).toBe(true);
  expect(focusGuardActive({ kind: 'approving', pending })).toBe(false);
  expect(focusGuardActive({ kind: 'closed' })).toBe(false);
  // Through the state machine: approve rests it, a cancelled or failed try restores it.
  const ready = { kind: 'ready', pending, note: '' };
  const approving = nextPromptState(ready, { type: 'approve' });
  expect(focusGuardActive(approving)).toBe(false);
  expect(focusGuardActive(nextPromptState(approving, { type: 'cancelled' }))).toBe(true);
  expect(focusGuardActive(nextPromptState(approving, { type: 'failed' }))).toBe(true);
});

test('what the prompt shows follows the state', () => {
  expect(promptView({ kind: 'closed' }, true)).toBe(null);
  expect(promptView({ kind: 'ready', pending, note: '' }, true)).toEqual({
    command: 'sudo systemctl restart nginx', asked: 'asked from pts/3', note: '', canApprove: true, canDeny: true, guardFocus: true,
  });
  expect(promptView({ kind: 'ready', pending, note: CANCELLED_NOTE }, true)).toMatchObject({ note: CANCELLED_NOTE, canApprove: true, canDeny: true, guardFocus: true });
  expect(promptView({ kind: 'approving', pending }, true)).toMatchObject({ note: WAITING_NOTE, canApprove: false, canDeny: false, guardFocus: false });
  expect(promptView({ kind: 'ready', pending, note: '' }, false)).toMatchObject({ guardFocus: true });
  expect(WAITING_NOTE).toBe('Waiting for your passkey…');
  expect(promptView({ kind: 'ready', pending: { ...pending, command: '', tty: '' }, note: '' }, true))
    .toMatchObject({ command: 'sudo', asked: 'asked from an unknown terminal' });
});

test('a browser without WebAuthn can still deny', () => {
  expect(promptView({ kind: 'ready', pending, note: '' }, false)).toMatchObject({
    note: NO_WEBAUTHN_NOTE, canApprove: false, canDeny: true,
  });
  expect(NO_WEBAUTHN_NOTE).toBe('This browser cannot use passkeys here. Deny to get the password prompt.');
});

test('mayActivate: nothing activates inside the arming window, a pointer click included', () => {
  expect(ARM_MS).toBe(700);
  for (const viaKeyboard of [false, true]) {
    for (const keydownOnThisButton of [false, true]) {
      expect(mayActivate({ now: 1000, armedAt: 1000, viaKeyboard, keydownOnThisButton })).toBe(false);
      expect(mayActivate({ now: 1000 + ARM_MS - 1, armedAt: 1000, viaKeyboard, keydownOnThisButton })).toBe(false);
      // A clock that went backwards is no reason to activate.
      expect(mayActivate({ now: 500, armedAt: 1000, viaKeyboard, keydownOnThisButton })).toBe(false);
    }
  }
});

test('mayActivate: after the window a pointer click activates, a keyboard click only after its own key press', () => {
  const at = { now: 1000 + ARM_MS, armedAt: 1000 };
  expect(mayActivate({ ...at, viaKeyboard: false, keydownOnThisButton: false })).toBe(true);
  expect(mayActivate({ ...at, viaKeyboard: true, keydownOnThisButton: true })).toBe(true);
  // A click from the keyboard with no non-repeat Enter/Space keydown that began on this button:
  // typed ahead into the terminal, a repeat, or a key pressed on the other button.
  expect(mayActivate({ ...at, viaKeyboard: true, keydownOnThisButton: false })).toBe(false);
  expect(mayActivate({ now: 99999, armedAt: 1000, viaKeyboard: true, keydownOnThisButton: false })).toBe(false);
});

test('the caveat says the text is the asker\'s own words', () => {
  expect(CAVEAT).toBe('Shown as the request states it. Approving gives root to whatever asked.');
  expect(RECHECK_MS).toBe(2000);
});

test('asPending keeps a well-formed request and refuses anything else', () => {
  expect(asPending(pending)).toEqual(pending);
  expect(asPending(null)).toBe(null);
  expect(asPending(undefined)).toBe(null);
  expect(asPending('x')).toBe(null);
  expect(asPending({ ...pending, id: 7 })).toBe(null);
  expect(asPending({ ...pending, id: '' })).toBe(null);
  expect(asPending({ ...pending, challenge: undefined })).toBe(null);
  expect(asPending({ ...pending, credentialIds: 'abc' })).toBe(null);
  expect(asPending({ ...pending, credentialIds: [1] })).toBe(null);
  expect(asPending({ ...pending, expiresInMs: '5' })).toBe(null);
  expect(asPending({ ...pending, expiresInMs: Number.POSITIVE_INFINITY })).toBe(null);
  // command and tty may be empty, never missing.
  expect(asPending({ ...pending, command: '', tty: '' })).toMatchObject({ command: '', tty: '' });
  expect(asPending({ ...pending, command: null })).toBe(null);
  // Only the seven fields are carried.
  expect(Object.keys(asPending({ ...pending, extra: 'x' })).sort()).toEqual(Object.keys(pending).sort());
});

// ---- the fetch layer, against a stub installed on globalThis ----

const realFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = realFetch; onUnauthorized(null); });

function stubFetch(...responses) {
  const calls = [];
  globalThis.fetch = async (url, opts) => {
    calls.push({ url, opts, body: opts?.body ? JSON.parse(opts.body) : undefined });
    const r = responses.length > 1 ? responses.shift() : responses[0];
    if (r instanceof Error) throw r;
    return r;
  };
  return calls;
}
const ok = (body) => ({ ok: true, status: 200, statusText: 'OK', json: async () => body });
const fail = (status, error) => ({ ok: false, status, statusText: `S${status}`, json: async () => ({ error }) });

test('hostSudoApi.pending reads the pending request, or null', async () => {
  const calls = stubFetch(ok({ pending }));
  await expect(hostSudoApi.pending()).resolves.toEqual(pending);
  expect(calls[0].url).toBe('/api/host-sudo');
  stubFetch(ok({ pending: null }));
  await expect(hostSudoApi.pending()).resolves.toBe(null);
  // A body this client does not understand is no request at all.
  stubFetch(ok({ pending: { id: 'x' } }));
  await expect(hostSudoApi.pending()).resolves.toBe(null);
  stubFetch(ok({}));
  await expect(hostSudoApi.pending()).resolves.toBe(null);
});

test('hostSudoApi maps 409 to false and lets a 404 through', async () => {
  const calls = stubFetch(ok({ ok: true }));
  await expect(hostSudoApi.claim('req-1')).resolves.toBe(true);
  expect(calls[0].url).toBe('/api/host-sudo/claim');
  expect(calls[0].opts.method).toBe('POST');
  expect(calls[0].body).toEqual({ id: 'req-1' });

  stubFetch(fail(409, 'gone'));
  await expect(hostSudoApi.claim('req-1')).resolves.toBe(false);
  await expect(hostSudoApi.deny('req-1')).resolves.toBe(false);
  await expect(hostSudoApi.answer('req-1', { id: 'c', type: 'public-key', response: { clientDataJSON: 'a', authenticatorData: 'b', signature: 'c', userHandle: null } })).resolves.toBe(false);

  stubFetch(fail(404, 'not found'));
  const err = await hostSudoApi.pending().catch((e) => e);
  expect(err.status).toBe(404);
  await expect(hostSudoApi.claim('req-1')).rejects.toMatchObject({ status: 404 });
});

test('hostSudoApi.deny posts the id with deny:true', async () => {
  const calls = stubFetch(ok({ ok: true }));
  await expect(hostSudoApi.deny('req-1')).resolves.toBe(true);
  expect(calls[0].url).toBe('/api/host-sudo/answer');
  expect(calls[0].body).toEqual({ id: 'req-1', deny: true });
});

test('hostSudoApi.answer sends the credential id and the three response strings, nothing else', async () => {
  const calls = stubFetch(ok({ ok: true }));
  const assertion = { id: 'cred-1', type: 'public-key', response: { clientDataJSON: 'cd', authenticatorData: 'ad', signature: 'sg', userHandle: 'uh' } };
  await expect(hostSudoApi.answer('req-1', assertion)).resolves.toBe(true);
  expect(calls[0].url).toBe('/api/host-sudo/answer');
  expect(calls[0].body).toEqual({ id: 'req-1', credentialId: 'cred-1', response: { clientDataJSON: 'cd', authenticatorData: 'ad', signature: 'sg' } });
});

test('hostSudoApi lets a 400, a 5xx and a network error through for the caller to tell apart', async () => {
  const assertion = { id: 'c', type: 'public-key', response: { clientDataJSON: 'a', authenticatorData: 'b', signature: 'c', userHandle: null } };
  stubFetch(fail(400, 'bad request'));
  await expect(hostSudoApi.answer('req-1', assertion)).rejects.toMatchObject({ status: 400 });
  stubFetch(fail(503, 'down'));
  await expect(hostSudoApi.answer('req-1', assertion)).rejects.toMatchObject({ status: 503 });
  stubFetch(new TypeError('Failed to fetch'));
  await expect(hostSudoApi.answer('req-1', assertion)).rejects.toThrow('Failed to fetch');
});

test('a 401 reaches the shared seam', async () => {
  let fired = 0;
  onUnauthorized(() => { fired += 1; });
  stubFetch(fail(401, 'unauthorized'));
  await expect(hostSudoApi.pending()).rejects.toMatchObject({ status: 401 });
  expect(fired).toBe(1);
});

// ---- the prompt's flow, with a surface that draws nothing ----
//
// createHostSudoPrompt takes the page's part through `deps.mountView`, so everything it decides is
// tested here against the real state machine, the real `serializeAssertion` and the real request
// builder; only the page, the passkey and the server's answers are stood in for. What the real
// surface looks like and how it holds focus is for the Playwright spec.

const tick = () => new Promise((r) => setTimeout(r, 0));
const deferred = () => {
  let resolve; let reject;
  const promise = new Promise((a, b) => { resolve = a; reject = b; });
  return { promise, resolve, reject };
};
const httpErr = (status) => Object.assign(new Error(`HTTP ${status}`), { status });
const bytes = (...b) => new Uint8Array(b).buffer;
// A pointer click, the facts the page gathers for it.
const CLICK = { viaKeyboard: false, keydownOnThisButton: false };
const credential = (id = 'cred-1') => ({
  id, type: 'public-key',
  response: { clientDataJSON: bytes(1), authenticatorData: bytes(2), signature: bytes(3), userHandle: null },
});

/**
 * A prompt over scripted answers. Change `h.pending` and the like between steps; every call is
 * logged. A value that is a promise (`claimOk`, `answerOk`, `readHeld`) holds that call open.
 */
function harness(over = {}) {
  const h = {
    pending, canClaim: true, claimOk: true, webauthn: true, readHeld: null, now: 10000,
    pendingError: null, claimError: null, answerError: null, denyError: null, answerOk: true, denyOk: true,
    assertImpl: async () => credential(),
    log: { pendings: 0, claims: [], answers: [], denies: [], asserts: [], signals: [], overlap: 0 },
    mounts: [], timers: [],
    ...over,
  };
  let inFlight = 0;
  const deps = {
    api: {
      async pending() {
        h.log.pendings += 1;
        inFlight += 1; h.log.overlap = Math.max(h.log.overlap, inFlight);
        try {
          const snapshot = h.pending;
          if (h.readHeld) await h.readHeld;
          // An error, or a function that gives each read its own (null: the read succeeds).
          const err = typeof h.pendingError === 'function' ? h.pendingError() : h.pendingError;
          if (err) throw err;
          return snapshot;
        } finally { inFlight -= 1; }
      },
      async claim(id) { h.log.claims.push(id); if (h.claimError) throw h.claimError; return h.claimOk; },
      async answer(id, a) { h.log.answers.push([id, a]); if (h.answerError) throw h.answerError; return h.answerOk; },
      async deny(id) { h.log.denies.push(id); if (h.denyError) throw h.denyError; return h.denyOk; },
    },
    canClaim: () => h.canClaim,
    assert: (options, signal) => { h.log.asserts.push(options); h.log.signals.push(signal); return h.assertImpl(options, signal); },
    now: () => h.now,
    hasWebAuthn: () => h.webauthn,
    every: (fn, ms) => { const t = { fn, ms, stopped: false }; h.timers.push(t); return () => { t.stopped = true; }; },
    mountView: (first, actions) => {
      const s = { first, actions, paints: [], disposed: false };
      h.mounts.push(s);
      return { paint: (v) => { s.paints.push(v); }, dispose: () => { s.disposed = true; } };
    },
  };
  h.prompt = createHostSudoPrompt(deps);
  /** What the latest prompt shows now. */
  h.shown = (s = h.mounts.at(-1)) => s.paints.at(-1) ?? s.first;
  /** The re-check timer of the latest prompt fires once. */
  h.recheck = async () => { h.timers.at(-1).fn(); await tick(); };
  /** The prompt is open for `pending`, as after a successful claim, and by default already armed (ARM_MS later). */
  h.open = async ({ armed = true } = {}) => {
    await h.prompt.check();
    expect(h.mounts).toHaveLength(1);
    if (armed) h.now += ARM_MS;
    return h.mounts[0];
  };
  return h;
}

// ---- which requests may open it ----

test('a request this tab can claim opens the prompt, ready, and starts the 2 s re-check', async () => {
  const h = harness();
  await h.prompt.check();
  expect(h.log.claims).toEqual(['req-1']);
  expect(h.mounts).toHaveLength(1);
  expect(h.mounts[0].first).toEqual({
    command: 'sudo systemctl restart nginx', asked: 'asked from pts/3', note: '', canApprove: true, canDeny: true, guardFocus: true,
  });
  expect(h.timers.map((t) => [t.ms, t.stopped])).toEqual([[2000, false]]);
});

test('the surface is told to rest the focus guard while the passkey is asked for, and to hold it again after', async () => {
  for (const over of [{ assertImpl: async () => null }, { answerError: httpErr(503) }]) {
    const held = deferred();
    const h = harness({ ...over, assertImpl: () => held.promise });
    const s = await h.open();
    expect(s.first.guardFocus).toBe(true);
    s.actions.approve(CLICK);
    // The ceremony is in flight: the view the surface was given says the guard rests.
    expect(h.shown()).toMatchObject({ note: WAITING_NOTE, guardFocus: false });
    held.resolve(over.answerError ? credential() : null);
    await tick();
    // Back to ready (cancelled or failed): the guard holds again.
    expect(h.shown()).toMatchObject({ canApprove: true, guardFocus: true });
    expect(s.disposed).toBe(false);
  }
});

test('a request this tab cannot claim shows nothing', async () => {
  const h = harness({ canClaim: false });
  await h.prompt.check();
  expect(h.log.pendings).toBe(1);
  expect(h.log.claims).toEqual([]);
  expect(h.mounts).toEqual([]);
  expect(h.timers).toEqual([]);
});

test('a claim that is refused or fails shows nothing, and check() never throws', async () => {
  const refused = harness({ claimOk: false });
  await refused.prompt.check();
  expect(refused.log.claims).toEqual(['req-1']);
  expect(refused.mounts).toEqual([]);
  const failed = harness({ claimError: httpErr(500) });
  await expect(failed.prompt.check()).resolves.toBeUndefined();
  expect(failed.mounts).toEqual([]);
  expect(failed.timers).toEqual([]);
});

test('nothing pending shows nothing, and a failed read changes nothing', async () => {
  const h = harness({ pending: null });
  await h.prompt.check();
  h.pendingError = new TypeError('Failed to fetch');
  await expect(h.prompt.check()).resolves.toBeUndefined();
  h.pendingError = httpErr(503);
  await expect(h.prompt.check()).resolves.toBeUndefined();
  expect(h.log.pendings).toBe(3);
  expect(h.log.claims).toEqual([]);
  expect(h.mounts).toEqual([]);
});

test('after one 404 check() stops asking until reset(), and asks again after it: a pending request then opens the prompt', async () => {
  // The feature off: a focus, a nudge or a reconnect would each ask, and only the first does.
  const h = harness({ pendingError: httpErr(404) });
  await h.prompt.check();
  await h.prompt.check();
  await h.prompt.check();
  expect(h.log.pendings).toBe(1);
  // The server restarted with the feature on (main.ts calls reset() when the live link
  // reconnects). reset() itself asks nothing; the next check() does.
  h.pendingError = null;
  h.prompt.reset();
  expect(h.log.pendings).toBe(1);
  await h.prompt.check();
  expect(h.log.pendings).toBe(2);
  expect(h.log.claims).toEqual(['req-1']);
  expect(h.mounts).toHaveLength(1);
  expect(h.mounts[0].first).toMatchObject({ command: 'sudo systemctl restart nginx' });
});

test('a reset() on a feature that is still off costs one more read, then it stops asking again', async () => {
  const h = harness({ pendingError: httpErr(404) });
  await h.prompt.check();
  h.prompt.reset();
  await h.prompt.check();
  await h.prompt.check();
  expect(h.log.pendings).toBe(2);
  expect(h.mounts).toEqual([]);
});

test('a 404 to a read that began before reset() does not stop the asking', async () => {
  // The read in flight was answered by the server as it was; the reset says it may have changed.
  const held = deferred();
  const errors = [httpErr(404)];
  const h = harness({ readHeld: held.promise, pendingError: () => errors.shift() ?? null });
  const run = h.prompt.check();
  await tick();
  h.prompt.reset();
  const again = h.prompt.check(); // folded into one more read after the one in flight
  held.resolve();
  await run;
  await again;
  expect(h.log.pendings).toBe(2);
  expect(h.mounts).toHaveLength(1);
  // ... and that second read was not a 404, so the feature stays on.
  await h.prompt.check();
  expect(h.log.pendings).toBe(3);
});

test('close() also lets a later login ask again after a 404', async () => {
  const h = harness({ pendingError: httpErr(404) });
  await h.prompt.check();
  await h.prompt.check();
  expect(h.log.pendings).toBe(1);
  h.prompt.close();
  await h.prompt.check();
  expect(h.log.pendings).toBe(2);
});

test('check() asks one at a time and folds the rest into one more', async () => {
  const h = harness({ pending: null, readHeld: new Promise((r) => setTimeout(r, 5)) });
  await Promise.all([h.prompt.check(), h.prompt.check(), h.prompt.check(), h.prompt.check()]);
  expect(h.log.overlap).toBe(1);
  expect(h.log.pendings).toBe(2);
  await h.prompt.check();
  expect(h.log.pendings).toBe(3);
});

test('a read that ends after close() opens nothing', async () => {
  const held = deferred();
  const h = harness({ readHeld: held.promise });
  const run = h.prompt.check();
  h.prompt.close();
  held.resolve();
  await run;
  expect(h.log.claims).toEqual([]);
  expect(h.mounts).toEqual([]);
});

test('a claim that ends after close() opens nothing', async () => {
  const held = deferred();
  const h = harness({ claimOk: held.promise });
  const run = h.prompt.check();
  await tick();
  expect(h.log.claims).toEqual(['req-1']);
  h.prompt.close();
  held.resolve(true);
  await run;
  expect(h.mounts).toEqual([]);
  expect(h.timers).toEqual([]);
});

test('close() and check() on a prompt that was never opened are harmless', async () => {
  const h = harness({ pending: null });
  expect(() => { h.prompt.close(); h.prompt.close(); }).not.toThrow();
  await expect(h.prompt.check()).resolves.toBeUndefined();
});

// ---- a request replaced or ended while the prompt is up ----

test('another request replaces the prompt, and is shown only once this tab has claimed it', async () => {
  const h = harness();
  const first = await h.open();
  h.pending = other;
  await h.recheck();
  expect(first.disposed).toBe(true);
  expect(h.timers[0].stopped).toBe(true);
  expect(h.log.claims).toEqual(['req-1', 'req-2']);
  expect(h.mounts).toHaveLength(2);
  expect(h.mounts[1].first).toMatchObject({ command: 'sudo id', note: '' });
  expect(h.mounts[1].disposed).toBe(false);
  expect(h.timers[1].stopped).toBe(false);
});

test('another request this tab cannot claim closes the old prompt and shows nothing', async () => {
  const h = harness();
  const first = await h.open();
  h.pending = other;
  h.canClaim = false;
  await h.recheck();
  expect(first.disposed).toBe(true);
  expect(h.log.claims).toEqual(['req-1']);
  expect(h.mounts).toHaveLength(1);
  // Back to the front, the next check claims it.
  h.canClaim = true;
  await h.prompt.check();
  expect(h.log.claims).toEqual(['req-1', 'req-2']);
  expect(h.mounts).toHaveLength(2);
});

test('another request whose claim is refused leaves nothing on screen', async () => {
  const h = harness();
  const first = await h.open();
  h.pending = other;
  h.claimOk = false;
  await h.recheck();
  expect(first.disposed).toBe(true);
  expect(h.mounts).toHaveLength(1);
});

test('the same request seen again changes nothing on screen, and keeps its note', async () => {
  const h = harness({ assertImpl: async () => null });
  const s = await h.open();
  s.actions.approve(CLICK);
  await tick();
  s.paints.length = 0;
  await h.recheck();
  await h.recheck();
  expect(h.mounts).toHaveLength(1);
  expect(s.paints).toEqual([]);
  expect(h.log.claims).toEqual(['req-1']);
  expect(s.disposed).toBe(false);
});

test('a request that ends closes the prompt and stops the re-check', async () => {
  const h = harness();
  const s = await h.open();
  h.pending = null;
  await h.recheck();
  expect(s.disposed).toBe(true);
  expect(h.timers[0].stopped).toBe(true);
});

test('a feature that turns out to be off closes the prompt and stops asking', async () => {
  const h = harness();
  const s = await h.open();
  h.pendingError = httpErr(404);
  await h.recheck();
  expect(s.disposed).toBe(true);
  const reads = h.log.pendings;
  await h.prompt.check();
  expect(h.log.pendings).toBe(reads);
});

test('logout (close) takes the prompt down and stops its timer, and the dismiss the page registers does the same', async () => {
  const h = harness();
  const s = await h.open();
  h.prompt.close();
  expect(s.disposed).toBe(true);
  expect(h.timers[0].stopped).toBe(true);
  const h2 = harness();
  const s2 = await h2.open();
  s2.actions.dismiss();
  expect(s2.disposed).toBe(true);
  expect(h2.timers[0].stopped).toBe(true);
  s2.actions.dismiss();
  h2.prompt.close();
});

// ---- Approve ----

test('Approve asks for the request\'s own passkeys and posts the answer under its id', async () => {
  const h = harness();
  const s = await h.open();
  s.actions.approve(CLICK);
  // The passkey request is made inside the click's own turn (Safari requires the user gesture), so
  // it is already made here, before anything has been awaited.
  expect(h.log.asserts).toHaveLength(1);
  expect(h.shown()).toMatchObject({ note: WAITING_NOTE, canApprove: false, canDeny: false });
  await tick();
  expect(h.log.asserts).toHaveLength(1);
  expect(h.log.asserts[0]).toMatchObject({ rpId: 'tmuxifier.example.com', userVerification: 'required', timeout: 48000 - ARM_MS });
  expect(h.log.asserts[0].allowCredentials).toHaveLength(2);
  expect(h.log.answers).toEqual([['req-1', {
    id: 'cred-1', type: 'public-key',
    response: { clientDataJSON: 'AQ', authenticatorData: 'Ag', signature: 'Aw', userHandle: null },
  }]]);
  expect(s.disposed).toBe(true);
  expect(h.timers[0].stopped).toBe(true);
});

test('Approve twice, or Deny while waiting for the passkey, does nothing more', async () => {
  const held = deferred();
  const h = harness({ assertImpl: () => held.promise });
  const s = await h.open();
  s.actions.approve(CLICK);
  s.actions.approve(CLICK);
  s.actions.deny(CLICK);
  await tick();
  expect(h.log.asserts).toHaveLength(1);
  expect(h.log.denies).toEqual([]);
  expect(s.disposed).toBe(false);
  held.resolve(credential());
  await tick();
  expect(h.log.answers).toHaveLength(1);
});

test('no passkey used (a rejection or nothing) returns the prompt to ready with the note', async () => {
  for (const assertImpl of [async () => null, async () => { throw new DOMException('cancelled', 'NotAllowedError'); }]) {
    const h = harness({ assertImpl });
    const s = await h.open();
    s.actions.approve(CLICK);
    await tick();
    expect(h.shown()).toEqual(expect.objectContaining({ note: CANCELLED_NOTE, canApprove: true, canDeny: true }));
    expect(h.log.answers).toEqual([]);
    expect(s.disposed).toBe(false);
    // And it can be tried again.
    h.assertImpl = async () => credential('cred-2');
    h.now += ARM_MS;
    s.actions.approve(CLICK);
    await tick();
    expect(h.log.answers.map(([id, a]) => [id, a.id])).toEqual([['req-1', 'cred-2']]);
  }
});

test('a request the server refuses the fields of (400) returns to ready like a cancelled passkey', async () => {
  const h = harness({ answerError: httpErr(400) });
  const s = await h.open();
  s.actions.approve(CLICK);
  await tick();
  expect(h.shown()).toMatchObject({ note: CANCELLED_NOTE, canApprove: true });
  expect(s.disposed).toBe(false);
});

test('a send that fails (5xx, network) returns to ready with its own note', async () => {
  for (const answerError of [httpErr(503), new TypeError('Failed to fetch')]) {
    const h = harness({ answerError });
    const s = await h.open();
    s.actions.approve(CLICK);
    await tick();
    expect(h.shown()).toMatchObject({ note: FAILED_NOTE, canApprove: true, canDeny: true });
    expect(s.disposed).toBe(false);
  }
});

test('a 409 on the answer closes the prompt without an error', async () => {
  const h = harness({ answerOk: false });
  const s = await h.open();
  s.actions.approve(CLICK);
  await tick();
  expect(s.disposed).toBe(true);
});

test('a credential the browser cannot serialize is a failed send, not a crash', async () => {
  const h = harness({ assertImpl: async () => ({ id: 'x', type: 'public-key', response: null }) });
  const s = await h.open();
  s.actions.approve(CLICK);
  await tick();
  expect(h.shown()).toMatchObject({ note: FAILED_NOTE });
  expect(h.log.answers).toEqual([]);
});

test('without WebAuthn the prompt opens so it can be denied, and Approve asks for nothing', async () => {
  const h = harness({ webauthn: false });
  const s = await h.open();
  expect(s.first).toMatchObject({ note: NO_WEBAUTHN_NOTE, canApprove: false, canDeny: true });
  s.actions.approve(CLICK);
  await tick();
  expect(h.log.asserts).toEqual([]);
  expect(s.disposed).toBe(false);
  s.actions.deny(CLICK);
  await tick();
  expect(h.log.denies).toEqual(['req-1']);
});

// ---- a result that arrives for a prompt that has ended ----

test('a passkey that finishes after the request ended is dropped, not posted', async () => {
  const held = deferred();
  const h = harness({ assertImpl: () => held.promise });
  const s = await h.open();
  s.actions.approve(CLICK);
  await tick();
  h.pending = null;
  await h.recheck();
  expect(s.disposed).toBe(true);
  held.resolve(credential());
  await tick();
  expect(h.log.answers).toEqual([]);
});

test('a passkey that finishes after close() is dropped, and so is one for a replaced request', async () => {
  const held = deferred();
  const h = harness({ assertImpl: () => held.promise });
  const s = await h.open();
  s.actions.approve(CLICK);
  await tick();
  h.prompt.close();
  held.resolve(credential());
  await tick();
  expect(h.log.answers).toEqual([]);

  const held2 = deferred();
  const h2 = harness({ assertImpl: () => held2.promise });
  const s2 = await h2.open();
  s2.actions.approve(CLICK);
  await tick();
  h2.pending = other;
  await h2.recheck(); // req-2 replaces req-1, claimed
  expect(h2.mounts).toHaveLength(2);
  held2.resolve(credential());
  await tick();
  expect(h2.log.answers).toEqual([]);
  expect(h2.shown()).toMatchObject({ command: 'sudo id', canApprove: true }); // the new prompt is untouched
});

test('an answer that returns after the prompt ended repaints nothing', async () => {
  const held = deferred();
  const h = harness({ answerOk: held.promise });
  const s = await h.open();
  s.actions.approve(CLICK);
  await tick();
  expect(h.log.answers).toHaveLength(1);
  h.pending = null;
  await h.recheck();
  expect(s.disposed).toBe(true);
  const paints = s.paints.length;
  held.resolve(false);
  await tick();
  expect(s.paints.length).toBe(paints);
  expect(h.mounts).toHaveLength(1);
});

test('an answer that returns after another request took the prompt leaves that prompt alone', async () => {
  const held = deferred();
  const h = harness({ answerOk: held.promise });
  const s = await h.open();
  s.actions.approve(CLICK);
  await tick();
  h.pending = other;
  await h.recheck(); // req-2 replaces req-1, claimed
  expect(h.mounts).toHaveLength(2);
  held.resolve(true); // req-1's answer lands: it must not close req-2's prompt
  await tick();
  expect(h.mounts[1].disposed).toBe(false);
  expect(h.shown()).toMatchObject({ command: 'sudo id', canApprove: true });
});

// ---- arming: a key meant for the terminal must not answer the prompt ----

test('an activation 100 ms after the prompt opens posts nothing and starts no ceremony', async () => {
  const h = harness();
  const s = await h.open({ armed: false });
  h.now += 100;
  s.actions.approve(CLICK);
  s.actions.deny(CLICK);
  expect(h.log.asserts).toEqual([]);
  await tick();
  expect(h.log.denies).toEqual([]);
  expect(s.disposed).toBe(false);
  expect(h.shown()).toMatchObject({ note: '', canApprove: true, canDeny: true });
  h.now += ARM_MS - 100; // armed
  s.actions.approve(CLICK);
  expect(h.log.asserts).toHaveLength(1);
});

test('the same holds after the prompt returns to ready from a cancelled or a failed try', async () => {
  for (const over of [{ assertImpl: async () => null }, { answerError: httpErr(503) }]) {
    const h = harness(over);
    const s = await h.open();
    s.actions.approve(CLICK);
    await tick();
    expect(h.shown()).toMatchObject({ canApprove: true, canDeny: true });
    expect(h.shown().note).not.toBe('');
    expect(h.log.asserts).toHaveLength(1);
    h.now += 100;
    s.actions.approve(CLICK);
    s.actions.deny(CLICK);
    await tick();
    expect(h.log.asserts).toHaveLength(1);
    expect(h.log.denies).toEqual([]);
    expect(s.disposed).toBe(false);
    h.now += ARM_MS - 100;
    s.actions.approve(CLICK);
    expect(h.log.asserts).toHaveLength(2);
  }
});

test('a keyboard click needs its own key press on that button, for Approve and for Deny', async () => {
  const noKey = { viaKeyboard: true, keydownOnThisButton: false };
  const ownKey = { viaKeyboard: true, keydownOnThisButton: true };
  const h = harness();
  const s = await h.open();
  s.actions.approve(noKey); // a key typed into the terminal, a repeat, or a key pressed on Deny
  s.actions.deny(noKey);
  expect(h.log.asserts).toEqual([]);
  await tick();
  expect(h.log.denies).toEqual([]);
  expect(s.disposed).toBe(false);
  s.actions.approve(ownKey);
  expect(h.log.asserts).toHaveLength(1);

  const h2 = harness();
  const s2 = await h2.open();
  s2.actions.deny(ownKey);
  await tick();
  expect(h2.log.denies).toEqual(['req-1']);
});

test('a prompt that replaces another is armed from its own opening', async () => {
  const h = harness();
  const first = await h.open();
  h.pending = other;
  await h.recheck(); // req-2 replaces req-1; its prompt opens at the current time
  const second = h.mounts[1];
  expect(first.disposed).toBe(true);
  h.now += 100;
  second.actions.approve(CLICK);
  expect(h.log.asserts).toEqual([]);
  h.now += ARM_MS;
  second.actions.approve(CLICK);
  expect(h.log.asserts).toHaveLength(1);
});

// ---- the ceremony: aborted with its prompt, timed by what is left ----

test('a ceremony is aborted when its prompt ends: the request gone, another request, logout', async () => {
  const ends = {
    'the request ended': async (h) => { h.pending = null; await h.recheck(); },
    'another request': async (h) => { h.pending = other; await h.recheck(); },
    'close()': async (h) => { h.prompt.close(); },
    'the page tears it down': async (h) => { h.mounts[0].actions.dismiss(); },
  };
  for (const [name, end] of Object.entries(ends)) {
    const held = deferred();
    const h = harness({ assertImpl: () => held.promise });
    const s = await h.open();
    s.actions.approve(CLICK);
    const signal = h.log.signals[0];
    expect(signal, name).toBeInstanceOf(AbortSignal);
    expect(signal.aborted, name).toBe(false);
    await end(h);
    expect(signal.aborted, name).toBe(true);
  }
});

test('an aborted ceremony is dropped silently: no cancelled note, nothing posted', async () => {
  const aborts = (options, signal) => new Promise((_, reject) => {
    signal.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')));
  });
  const h = harness({ assertImpl: aborts });
  const s = await h.open();
  s.actions.approve(CLICK);
  const paints = s.paints.length;
  h.prompt.close();
  await tick();
  expect(s.paints.length).toBe(paints);
  expect(s.disposed).toBe(true);
  expect(h.log.answers).toEqual([]);
});

test('a ceremony that finished is not aborted later, and the next prompt has a signal of its own', async () => {
  const h = harness({ assertImpl: async () => null });
  const s = await h.open();
  s.actions.approve(CLICK);
  await tick();
  h.prompt.close();
  expect(h.log.signals[0].aborted).toBe(false);

  const held = deferred();
  const h2 = harness({ assertImpl: () => held.promise });
  const s2 = await h2.open();
  s2.actions.approve(CLICK);
  h2.pending = other;
  await h2.recheck(); // req-2 replaces req-1
  h2.now += ARM_MS;
  h2.assertImpl = async () => null;
  h2.mounts[1].actions.approve(CLICK);
  expect(h2.log.signals[0].aborted).toBe(true);
  expect(h2.log.signals[1].aborted).toBe(false);
  void s;
});

test('the passkey request gets the time the request has left, not the time it had when it was read', async () => {
  const h = harness({ assertImpl: async () => null });
  const s = await h.open(); // read at 10000 with 48 000 ms left; now 10700
  h.now += 20000; // 20 700 ms since the read
  s.actions.approve(CLICK);
  expect(h.log.asserts[0].timeout).toBe(48000 - 20700);
  await tick();
  h.now += 10000 + ARM_MS; // armed again, 31 400 ms since the read
  s.actions.approve(CLICK);
  expect(h.log.asserts[1].timeout).toBe(48000 - 31400);
  await tick();
  h.now += 60000; // long past it: never below 1 s
  s.actions.approve(CLICK);
  expect(h.log.asserts[2].timeout).toBe(1000);
});

// ---- the wiring that cannot be reached from here ----

test('a Host Shell nudge asks for the prompt at once, ahead of the live queue (read from main.ts)', async () => {
  // main.ts builds the whole app at import, so the wiring is pinned in the source: the helper
  // waits only 3 s for a claim, and the queue can hold a nudge back for longer than that.
  const { readFileSync } = await import('node:fs');
  const src = readFileSync(new URL('../src/web/main.ts', import.meta.url), 'utf8');
  const block = /onBox:\s*\(id\)\s*=>\s*\{([^}]*)\}/.exec(src);
  expect(block, 'startLive wires onBox with a block').not.toBeNull();
  const body = block[1];
  const check = body.indexOf('hostSudoPrompt?.check()');
  expect(body).toMatch(/id === '__local__'/);
  expect(check).toBeGreaterThan(-1);
  expect(body.indexOf('queue.push(id)')).toBeGreaterThan(check);
});

test('a live reconnect tells the prompt the feature may have changed, before the refresh that asks (read from main.ts)', async () => {
  // A server restart always reconnects the live link, and a restart is how the feature is turned
  // on: a tab that read a 404 before must ask again then. The refresh the reconnect queues
  // (liveRefresh(null)) is what asks, so the reset comes first.
  const { readFileSync } = await import('node:fs');
  const src = readFileSync(new URL('../src/web/main.ts', import.meta.url), 'utf8');
  const block = /onReconnect:\s*\(\)\s*=>\s*\{([^}]*)\}/.exec(src);
  expect(block, 'startLive wires onReconnect with a block').not.toBeNull();
  const body = block[1];
  const reset = body.indexOf('hostSudoPrompt?.reset()');
  expect(reset).toBeGreaterThan(-1);
  expect(body.indexOf('queue.pushAll()')).toBeGreaterThan(reset);
  expect(src).toMatch(/if \(ids === null\) void hostSudoPrompt\?\.check\(\);/);
});

// ---- Deny ----

test('Deny posts the denial under the request\'s id and closes', async () => {
  const h = harness();
  const s = await h.open();
  s.actions.deny(CLICK);
  expect(s.disposed).toBe(true);
  await tick();
  expect(h.log.denies).toEqual(['req-1']);
  expect(h.log.answers).toEqual([]);
  expect(h.log.asserts).toEqual([]);
});

test('a request this tab just denied is not offered again while the server still lists it', async () => {
  const h = harness();
  const s = await h.open();
  s.actions.deny(CLICK);
  await tick();
  await h.prompt.check();
  await h.prompt.check();
  expect(h.mounts).toHaveLength(1);
  expect(h.log.claims).toEqual(['req-1']);
});

test('a denial the server did not hear offers the request again', async () => {
  const h = harness({ denyError: new TypeError('Failed to fetch') });
  const s = await h.open();
  s.actions.deny(CLICK);
  await tick();
  await tick();
  expect(s.disposed).toBe(true);
  expect(h.mounts).toHaveLength(2);
  expect(h.log.claims).toEqual(['req-1', 'req-1']);
});

test('an answered request is not offered again either', async () => {
  const h = harness();
  const s = await h.open();
  s.actions.approve(CLICK);
  await tick();
  expect(s.disposed).toBe(true);
  await h.prompt.check();
  expect(h.mounts).toHaveLength(1);
});

test('close() forgets what this tab settled, so a later login can be asked the same id again', async () => {
  const h = harness();
  const s = await h.open();
  s.actions.deny(CLICK);
  await tick();
  h.prompt.close();
  await h.prompt.check();
  expect(h.mounts).toHaveLength(2);
});
