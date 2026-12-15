// The DOM half of the host-sudo approval prompt (state, text and routes are hostSudo.ts, which
// has the whole story). A small modal that appears in a tab that is visible and focused, shows
// what asked, and on "Approve with passkey" runs the WebAuthn ceremony and posts the result. The
// helper that asked decides whether the signature is good.
//
// THE PROMPT EXISTS ONLY FOR A REQUEST THIS TAB CLAIMED. check() fetches what is pending and
// draws nothing until the tab was visible and focused (canClaim) and claim() answered yes. A tab
// that is showing request A and learns the pending one is now B closes A first and goes through
// the same steps for B: it never shows B unclaimed. The server's claim is not exclusive (it
// answers yes for the pending request whether or not another tab claimed it first), so two tabs
// that are each visible and focused, on two machines, can both show the same request; the first
// answer or denial ends it, and the other tab's prompt closes at its next check. At most one
// prompt exists per tab: there is one `state` and one `surface`.
//
// A FEATURE THAT IS OFF. A 404 from the read means the feature is off: check() then stops asking,
// so an off feature costs one request, not one per focus or nudge, until reset() says it may have
// changed. main.ts calls reset() when the live link reconnects, which a server restart always
// causes, and a restart is how the feature is turned on. close() (logout) also clears it.
//
// WHAT COUNTS AS AN ANSWER. The prompt appears while the operator is typing into the terminal, and
// a browser clicks whichever button has focus on an Enter keydown (auto-repeat included) and on a
// Space press. So focus never goes to a button by the prompt's own doing: it goes to the panel on
// open and on every return to ready, and the operator reaches a button with Tab (panel, the command
// box, Deny, Approve) or the pointer.
// A click then counts (mayActivate, hostSudo.ts) only after ARM_MS from the prompt opening or
// returning to ready, and a keyboard click only when a non-repeat Enter/Space keydown began on that
// same button: the page gathers those facts, this flow decides. There is no form (so no submit),
// no default button, and Escape and a click on the backdrop do nothing: the prompt ends when the
// request does, or when one of its two buttons is used. While it is ready a focusin guard sends
// focus back to the panel, since the terminal behind would otherwise take it whenever the stage
// repaints and what the operator types would reach the sudo prompt the request came from. The
// guard rests while the prompt is approving (focusGuardActive, hostSudo.ts), the whole ceremony:
// while the passkey is asked for and then while the answer is posted. A password manager may
// draw its passkey sheet inside the page, and the guard would pull focus away from it. When the
// ceremony ends without an answer the prompt is ready again and the repaint puts focus on the
// panel.
//
// ENDING. close() is for logout and is idempotent. An ended prompt drops a late result: every
// prompt carries a token, and a passkey that finishes (or a post that returns) after the prompt
// closed or another took its place is neither shown nor sent. The answer is posted under the id
// of the request the ceremony was made for, captured when Approve was pressed. The ceremony itself
// is aborted (an AbortController per ceremony) wherever the prompt ends, so the system sheet does
// not outlive its request and hold the authenticator against the next one, and its timeout is the
// time the request has left, counted from when this tab read it.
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
  CAVEAT, HEADING, RECHECK_MS, canClaim, hostSudoApi, mayActivate, nextPromptState, promptView, sudoRequestOptions,
  type ActivationFacts, type HostSudoApi, type PromptEvent, type PromptState, type PromptView, type SudoPending,
} from './hostSudo';

/** What a drawn prompt gives back: repaint it for a new view, or take it away. */
export interface PromptSurface {
  paint(v: PromptView): void;
  dispose(): void;
}

/** What the drawn prompt calls: its two buttons, and `dismiss` for the logout teardown. */
export interface PromptActions {
  approve(facts: ActivationFacts): void;
  deny(facts: ActivationFacts): void;
  dismiss(): void;
}

export interface HostSudoPromptDeps {
  api: HostSudoApi;
  /** True while the page is visible and focused: the only time a request may be claimed. */
  canClaim(): boolean;
  /**
   * navigator.credentials.get for a public key; a rejection and null both mean "no passkey was
   * used". Aborting the signal withdraws the system sheet.
   */
  assert(options: PublicKeyCredentialRequestOptions, signal: AbortSignal): Promise<Credential | null>;
  hasWebAuthn(): boolean;
  /** Milliseconds, any monotonic-enough clock: arming and the ceremony's time left are read from it. */
  now(): number;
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
    assert: (publicKey, signal) => navigator.credentials.get({ publicKey, signal }),
    hasWebAuthn,
    now: () => Date.now(),
    every: (fn, ms) => { const h = setInterval(fn, ms); return () => clearInterval(h); },
    mountView: mountPromptSurface,
  };
}

export function createHostSudoPrompt(deps: HostSudoPromptDeps): { check(): Promise<void>; reset(): void; close(): void } {
  let state: PromptState = { kind: 'closed' };
  let surface: PromptSurface | null = null;
  let stopTimer: (() => void) | null = null;
  let token = 0;            // one per prompt: bumped when one opens and when one closes
  let epoch = 0;            // bumped by close(): a read that began before it is dropped
  let off = false;          // the feature answered 404: stop asking until reset() or close()
  let offGen = 0;           // bumped by reset(): a 404 to a read that began before it does not set `off`
  let settledId: string | null = null; // the request this tab just answered or denied: not offered again
  let armedAt = 0;          // when the prompt last became ready: nothing activates for ARM_MS after
  let deadlineAt = 0;       // when the open request runs out, by this tab's clock from when it read it
  let ceremony: AbortController | null = null; // the passkey request in flight, if any
  let running: Promise<void> | null = null;
  let again = false;

  const actions: PromptActions = {
    approve: (facts) => { void approve(facts); },
    deny: (facts) => { void deny(facts); },
    dismiss: () => teardown(),
  };

  const may = (facts: ActivationFacts): boolean => mayActivate({ now: deps.now(), armedAt, ...facts });

  function teardown(): void {
    token += 1;
    state = { kind: 'closed' };
    stopTimer?.();
    stopTimer = null;
    ceremony?.abort(); // the system sheet goes with the prompt it was opened for
    ceremony = null;
    const s = surface;
    surface = null;
    s?.dispose();
  }

  function apply(e: PromptEvent): void {
    const was = state.kind;
    state = nextPromptState(state, e);
    if (state.kind === 'closed') { teardown(); return; }
    if (state.kind === 'ready' && was !== 'ready') armedAt = deps.now();
    const v = promptView(state, deps.hasWebAuthn());
    if (!v) return;
    if (surface) surface.paint(v); else surface = deps.mountView(v, actions);
  }

  /** The prompt for a request this tab has claimed; `readAt` is when this tab read it. */
  function open(p: SudoPending, readAt: number): void {
    token += 1;
    deadlineAt = readAt + p.expiresInMs;
    try {
      apply({ type: 'pending', pending: p });
      stopTimer = deps.every(() => { void check(); }, RECHECK_MS);
    } catch {
      teardown(); // a prompt that could not be drawn is no prompt; the helper falls back on its own
    }
  }

  async function approve(facts: ActivationFacts): Promise<void> {
    if (state.kind !== 'ready' || !deps.hasWebAuthn() || !may(facts)) return;
    const p = state.pending;
    const mine = token;
    apply({ type: 'approve' });
    const ac = new AbortController();
    ceremony = ac;
    // No await before this call: some browsers want the passkey request inside the click's own turn.
    let cred: Credential | null = null;
    try {
      cred = await deps.assert(sudoRequestOptions({ ...p, expiresInMs: deadlineAt - deps.now() }), ac.signal);
    } catch { cred = null; }
    if (ceremony === ac) ceremony = null;
    if (mine !== token || ac.signal.aborted) return; // the prompt ended while the passkey sheet was up: drop what it gave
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

  async function deny(facts: ActivationFacts): Promise<void> {
    if (state.kind !== 'ready' || !may(facts)) return;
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
    const gen = offGen;
    let p: SudoPending | null;
    try {
      p = await deps.api.pending();
    } catch (e) {
      if (mine !== epoch) return;
      // The feature is off: stop asking. Unless reset() came while this read was out: the server
      // that answered it may be the one before a restart, and the next read decides.
      if (statusOf(e) === 404 && gen === offGen) { off = true; teardown(); }
      return; // a 401 went through http.ts's seam; anything else is the next check's to repair
    }
    if (mine !== epoch) return;
    const readAt = deps.now();
    if (p === null) { if (state.kind !== 'closed') apply({ type: 'pending', pending: null }); return; }
    if (state.kind !== 'closed' && state.pending.id === p.id) return; // this tab already holds it
    if (p.id === settledId) return; // this tab just answered it; the server has not yet let it go
    if (state.kind !== 'closed') teardown(); // another request now: the first prompt does not stay up
    if (!deps.canClaim()) return;
    let claimed: boolean;
    try { claimed = await deps.api.claim(p.id); } catch { return; }
    if (mine !== epoch || !claimed) return;
    open(p, readAt);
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

  /**
   * The feature may have been turned on since a 404 stopped the asking (main.ts calls this when
   * the live link reconnects: a server restart always reconnects it). Forgets the 404 and asks
   * nothing by itself; the next check() reads again, and a 404 then stops it again. An open
   * prompt is left as it is.
   */
  function reset(): void {
    offGen += 1;
    off = false;
  }

  function close(): void {
    epoch += 1;
    offGen += 1;
    off = false;
    settledId = null;
    again = false;
    teardown();
  }

  return { check, reset, close };
}

/**
 * The real prompt: a body-mounted modal. Nothing but its two buttons ends it, and focus never goes
 * to a button by this code's own doing: it sits on the panel (open, every return to ready, and
 * whenever the page behind tries to take it), and the operator reaches a button with Tab or the
 * pointer. The surface only gathers the facts of an activation for the flow to judge.
 */
export function mountPromptSurface(first: PromptView, on: PromptActions): PromptSurface {
  const title = el('h2', { id: 'hsp-title' }, [HEADING]);
  // A Tab stop always, so the order is the same in every browser and for every command: panel, this
  // box, Deny, Approve. A long command scrolls inside it, and a keyboard user has to be able to read
  // all of it before approving (Chromium makes a scroller focusable only when it overflows, which
  // would change the order with the command's length). No key on it does anything but the browser's
  // own scrolling: it has no handler, and the focus ring is the global `[tabindex]:focus-visible` one.
  // The text sits in a span of its own because the dialog's description names that span: a
  // described-by target that has an `aria-label` contributes the label, not its text.
  const commandText = el('span', { id: 'hsp-command-text' });
  const command = el('div', { class: 'hsp-command', id: 'hsp-command', tabindex: '0', role: 'group', 'aria-label': 'Command' }, [commandText]);
  const asked = el('p', { class: 'hsp-asked', id: 'hsp-asked' });
  const caveat = el('p', { class: 'hsp-caveat', id: 'hsp-caveat' }, [CAVEAT]);
  const note = el('p', { class: 'hsp-note', role: 'status', 'aria-live': 'polite' });

  // The button an Enter or Space keydown that was not a repeat began on. The click a keyboard press
  // produces follows that keydown (Enter at once, Space on release); a repeat, any other key or
  // leaving the button withdraws it, so only a press that began here can act.
  let keyBeganOn: HTMLElement | null = null;
  const button = (cls: string, label: string, act: (facts: ActivationFacts) => void): HTMLButtonElement => {
    const btn: HTMLButtonElement = el('button', { type: 'button', class: cls }, [label]);
    btn.addEventListener('keydown', (e) => {
      keyBeganOn = (e.key === 'Enter' || e.key === ' ') && !e.repeat ? btn : null;
    });
    btn.addEventListener('blur', () => { if (keyBeganOn === btn) keyBeganOn = null; });
    btn.addEventListener('click', (e) => {
      const facts: ActivationFacts = { viaKeyboard: e.detail === 0, keydownOnThisButton: keyBeganOn === btn };
      keyBeganOn = null;
      act(facts);
    });
    return btn;
  };
  const denyBtn = button('hsp-deny', 'Deny', (f) => on.deny(f));
  const approveBtn = button('hsp-approve', 'Approve with passkey', (f) => on.approve(f));
  const modal = el('div', {
    class: 'modal hsp-modal', 'aria-labelledby': 'hsp-title', 'aria-describedby': 'hsp-command-text hsp-asked hsp-caveat',
  }, [title, command, asked, caveat, note, el('div', { class: 'modal-actions' }, [denyBtn, approveBtn])]);

  // Whether the focusin guard below acts: the flow says so with each view (focusGuardActive).
  let guardFocus = first.guardFocus;
  const set = (v: PromptView): void => {
    commandText.textContent = v.command;
    asked.textContent = v.asked;
    note.textContent = v.note;
    denyBtn.disabled = !v.canDeny;
    approveBtn.disabled = !v.canApprove;
    guardFocus = v.guardFocus;
  };
  set(first);

  // Escape and the backdrop do nothing. registerModal: logout tears this down with the other
  // body-mounted modals, through `dismiss`, which is idempotent.
  const { backdrop, close: closeModal } = openModal({
    modal, closeOnEscape: false, closeOnBackdrop: false, onClose: () => unregister(),
  });
  const unregister = registerModal(on.dismiss);
  modal.setAttribute('role', 'alertdialog'); // openModal says `dialog`; this one asks a question that must be answered
  // openModal focused the first focusable element inside the dialog (the command box); take focus
  // to the panel in the same turn, before any key typed into the terminal can reach it.
  modal.focus();

  // While the prompt is ready, focus that goes outside it (the terminal behind, when the stage
  // repaints) comes back to the panel. It rests while the prompt is approving, through the passkey
  // request and then the answer's post, so a passkey sheet a password manager draws inside the
  // page keeps the focus it takes.
  const onFocusIn = (e: FocusEvent): void => {
    if (!guardFocus) return;
    if (e.target instanceof Node && !backdrop.contains(e.target)) modal.focus();
  };
  document.addEventListener('focusin', onFocusIn);

  return {
    paint(v) {
      // Every repaint is a change of state (waiting for the passkey, or back to ready): focus is
      // on the panel after it, never on a button that has just come back. Going to the passkey,
      // that happens before the ceremony starts; back to ready, it takes focus back from wherever
      // the ceremony left it.
      set(v);
      keyBeganOn = null;
      modal.focus();
    },
    dispose() {
      document.removeEventListener('focusin', onFocusIn);
      closeModal();
    },
  };
}
