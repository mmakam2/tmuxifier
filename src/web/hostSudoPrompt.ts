// The DOM half of the host-sudo approval prompt (state, text and routes are hostSudo.ts, which
// has the whole story). A small modal that appears in a tab that is visible and focused, shows
// what asked, and on "Approve with passkey" runs the WebAuthn ceremony and posts the result. The
// helper that asked decides whether the signature is good.
//
// THE PROMPT EXISTS ONLY FOR A REQUEST THIS TAB CLAIMED. check() fetches what is pending and
// draws nothing until the tab was visible and focused (canClaim) and claim() answered yes. A tab
// that is showing request A and learns the pending one is now B closes A first and goes through
// the same steps for B: it never shows B unclaimed, and a request another tab holds never opens
// here. At most one prompt exists: there is one `state` and one `surface`.
//
// WHAT COUNTS AS AN ANSWER. Only a click on a button, or Enter/Space on the focused button, which
// the browser turns into the same click. There is no key handler here, no form (so no submit),
// no default button on Enter, and Escape and a click on the backdrop do nothing: the prompt ends
// when the request does, or when one of its two buttons is used. While it is open a focusin guard
// keeps focus inside it. The terminal behind would otherwise take focus back whenever the stage
// repaints, and what the operator types would reach the sudo prompt the request came from.
//
// ENDING. close() is for logout and is idempotent. An ended prompt drops a late result: every
// prompt carries a token, and a passkey that finishes (or a post that returns) after the prompt
// closed or another took its place is neither shown nor sent. The answer is posted under the id
// of the request the ceremony was made for, captured when Approve was pressed.
//
// TWO HALVES. createHostSudoPrompt holds the flow and touches no page: what it draws goes through
// `deps.mountView`, so the flow is tested with a surface that draws nothing. mountPromptSurface is
// the real one, the only code here that builds elements; the Playwright spec drives it. The
// command, the terminal name and every note reach the page through textContent only.
import { el, openModal } from './dom';
import { statusOf } from './http';
import { registerModal } from './modalRegistry';
import { hasWebAuthn, serializeAssertion } from './passkeys';
import {
  CAVEAT, HEADING, RECHECK_MS, canClaim, hostSudoApi, nextPromptState, promptView, sudoRequestOptions,
  type HostSudoApi, type PromptEvent, type PromptState, type PromptView, type SudoPending,
} from './hostSudo';

/** What a drawn prompt gives back: repaint it for a new view, or take it away. */
export interface PromptSurface {
  paint(v: PromptView): void;
  dispose(): void;
}

/** What the drawn prompt calls: its two buttons, and `dismiss` for the logout teardown. */
export interface PromptActions {
  approve(): void;
  deny(): void;
  dismiss(): void;
}

export interface HostSudoPromptDeps {
  api: HostSudoApi;
  /** True while the page is visible and focused: the only time a request may be claimed. */
  canClaim(): boolean;
  /** navigator.credentials.get for a public key; a rejection and null both mean "no passkey was used". */
  assert(options: PublicKeyCredentialRequestOptions): Promise<Credential | null>;
  hasWebAuthn(): boolean;
  /** Runs fn every `ms` until the returned function is called. */
  every(fn: () => void, ms: number): () => void;
  /** Draws the prompt for a claimed request. */
  mountView(first: PromptView, actions: PromptActions): PromptSurface;
}

/** The real browser's answers to the deps. */
export function browserHostSudoDeps(): HostSudoPromptDeps {
  return {
    api: hostSudoApi,
    canClaim: () => canClaim(document),
    assert: (publicKey) => navigator.credentials.get({ publicKey }),
    hasWebAuthn,
    every: (fn, ms) => { const h = setInterval(fn, ms); return () => clearInterval(h); },
    mountView: mountPromptSurface,
  };
}

export function createHostSudoPrompt(deps: HostSudoPromptDeps): { check(): Promise<void>; close(): void } {
  let state: PromptState = { kind: 'closed' };
  let surface: PromptSurface | null = null;
  let stopTimer: (() => void) | null = null;
  let token = 0;            // one per prompt: bumped when one opens and when one closes
  let epoch = 0;            // bumped by close(): a read that began before it is dropped
  let off = false;          // the feature answered 404: stop asking until close()
  let settledId: string | null = null; // the request this tab just answered or denied: not offered again
  let running: Promise<void> | null = null;
  let again = false;

  const actions: PromptActions = {
    approve: () => { void approve(); },
    deny: () => { void deny(); },
    dismiss: () => teardown(),
  };

  function teardown(): void {
    token += 1;
    state = { kind: 'closed' };
    stopTimer?.();
    stopTimer = null;
    const s = surface;
    surface = null;
    s?.dispose();
  }

  function apply(e: PromptEvent): void {
    state = nextPromptState(state, e);
    if (state.kind === 'closed') { teardown(); return; }
    const v = promptView(state, deps.hasWebAuthn());
    if (!v) return;
    if (surface) surface.paint(v); else surface = deps.mountView(v, actions);
  }

  /** The prompt for a request this tab has claimed. */
  function open(p: SudoPending): void {
    token += 1;
    try {
      apply({ type: 'pending', pending: p });
      stopTimer = deps.every(() => { void check(); }, RECHECK_MS);
    } catch {
      teardown(); // a prompt that could not be drawn is no prompt; the helper falls back on its own
    }
  }

  async function approve(): Promise<void> {
    if (state.kind !== 'ready' || !deps.hasWebAuthn()) return;
    const p = state.pending;
    const mine = token;
    apply({ type: 'approve' });
    // No await before this call: some browsers want the passkey request inside the click's own turn.
    let cred: Credential | null = null;
    try { cred = await deps.assert(sudoRequestOptions(p)); } catch { cred = null; }
    if (mine !== token) return; // the prompt ended while the passkey sheet was up: drop what it gave
    if (cred === null) { apply({ type: 'cancelled' }); return; }
    let event: PromptEvent;
    try {
      const answered = await deps.api.answer(p.id, serializeAssertion(cred as PublicKeyCredential));
      if (answered) settledId = p.id;
      event = { type: answered ? 'answered' : 'gone' };
    } catch (e) {
      // 400: the server refused the fields and the request is still pending, as for a cancelled passkey.
      // Anything else (network, 5xx) says the approval did not get through; the request may still be pending.
      event = { type: statusOf(e) === 400 ? 'cancelled' : 'failed' };
    }
    if (mine !== token) return;
    apply(event);
  }

  async function deny(): Promise<void> {
    if (state.kind !== 'ready') return;
    const p = state.pending;
    const mine = epoch;
    settledId = p.id;
    apply({ type: 'deny' });
    try {
      await deps.api.deny(p.id);
    } catch {
      // The server did not hear it, so the request is still pending: let the next check offer it again.
      if (settledId === p.id) settledId = null;
      if (mine === epoch) void check();
    }
  }

  // One read at a time. A nudge, a focus event and the re-check timer can overlap; the ones that
  // arrive while a read runs are folded into one more afterwards.
  async function checkOnce(): Promise<void> {
    const mine = epoch;
    let p: SudoPending | null;
    try {
      p = await deps.api.pending();
    } catch (e) {
      if (mine !== epoch) return;
      if (statusOf(e) === 404) { off = true; teardown(); } // the feature is off: stop asking
      return; // a 401 went through http.ts's seam; anything else is the next check's to repair
    }
    if (mine !== epoch) return;
    if (p === null) { if (state.kind !== 'closed') apply({ type: 'pending', pending: null }); return; }
    if (state.kind !== 'closed' && state.pending.id === p.id) return; // this tab already holds it
    if (p.id === settledId) return; // this tab just answered it; the server has not yet let it go
    if (state.kind !== 'closed') teardown(); // another request now: the first prompt does not stay up
    if (!deps.canClaim()) return;
    let claimed: boolean;
    try { claimed = await deps.api.claim(p.id); } catch { return; }
    if (mine !== epoch || !claimed) return;
    open(p);
  }

  function check(): Promise<void> {
    if (off) return Promise.resolve();
    if (running) { again = true; return running; }
    running = (async () => {
      do {
        again = false;
        try { await checkOnce(); } catch { /* check() never throws */ }
      } while (again && !off);
    })().finally(() => { running = null; });
    return running;
  }

  function close(): void {
    epoch += 1;
    off = false;
    settledId = null;
    again = false;
    teardown();
  }

  return { check, close };
}

/** The real prompt: a body-mounted modal. Nothing but its two buttons ends it. */
export function mountPromptSurface(first: PromptView, on: PromptActions): PromptSurface {
  const title = el('h2', { id: 'hsp-title' }, [HEADING]);
  const command = el('div', { class: 'hsp-command', id: 'hsp-command' });
  const asked = el('p', { class: 'hsp-asked', id: 'hsp-asked' });
  const caveat = el('p', { class: 'hsp-caveat', id: 'hsp-caveat' }, [CAVEAT]);
  const note = el('p', { class: 'hsp-note', role: 'status', 'aria-live': 'polite' });
  const denyBtn = el('button', { type: 'button', class: 'hsp-deny', onclick: () => on.deny() }, ['Deny']);
  const approveBtn = el('button', { type: 'button', class: 'hsp-approve', onclick: () => on.approve() }, ['Approve with passkey']);
  const modal = el('div', {
    class: 'modal hsp-modal', 'aria-labelledby': 'hsp-title', 'aria-describedby': 'hsp-command hsp-asked hsp-caveat',
  }, [title, command, asked, caveat, note, el('div', { class: 'modal-actions' }, [denyBtn, approveBtn])]);

  const set = (v: PromptView): void => {
    command.textContent = v.command;
    asked.textContent = v.asked;
    note.textContent = v.note;
    denyBtn.disabled = !v.canDeny;
    approveBtn.disabled = !v.canApprove;
  };
  // Where focus belongs: Approve, or Deny when Approve is off, or the dialog itself when both are.
  const home = (): HTMLElement => (!approveBtn.disabled ? approveBtn : !denyBtn.disabled ? denyBtn : modal);
  set(first);

  // Escape and the backdrop do nothing. registerModal: logout tears this down with the other
  // body-mounted modals, through `dismiss`, which is idempotent.
  const { backdrop, close: closeModal } = openModal({
    modal, closeOnEscape: false, closeOnBackdrop: false, onClose: () => unregister(),
  });
  const unregister = registerModal(on.dismiss);
  modal.setAttribute('role', 'alertdialog'); // openModal says `dialog`; this one asks a question that must be answered
  home().focus();

  const onFocusIn = (e: FocusEvent): void => {
    if (e.target instanceof Node && !backdrop.contains(e.target)) home().focus();
  };
  document.addEventListener('focusin', onFocusIn);

  return {
    paint(v) {
      // A button about to go disabled gives its focus to the dialog first, so a key press never
      // lands on the page behind; and focus returns to its home when the buttons come back.
      const had = document.activeElement;
      if (had === approveBtn && !v.canApprove) modal.focus();
      if (had === denyBtn && !v.canDeny) modal.focus();
      set(v);
      const now = document.activeElement;
      if (!(now instanceof Node) || !modal.contains(now) || now === modal) home().focus();
    },
    dispose() {
      document.removeEventListener('focusin', onFocusIn);
      closeModal();
    },
  };
}
