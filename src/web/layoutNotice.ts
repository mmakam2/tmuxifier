// The notice a pane's header shows when a selected layout could not be brought back in full
// (layoutsView.ts's `Notice`: its session, its window or some of its splits are no longer on the
// box): a lit chip that opens a small popover with one sentence, the key that creates the missing
// thing (none for a worker's session) and a dismiss. This is the DOM half only. The words are
// `noticeChip`, `noticeSentence` and `noticeKey`, and a session or window name in them came from a
// box, so every one is set with `textContent` (and the chip's title and name as properties). main.ts
// decides what the key does and when a notice ends; this builds the parts and keeps the popover's
// rules:
//   - the chip sits alone in a box (`.pane-notice-box`) that style.css sizes from the header and
//     queries: where too few letters of the chip would fit, the same button is drawn as a marker
//     ("!"). Its name (`aria-label`) and title are the whole chip text in both forms, and the text
//     stays in it. The popover is outside that box, so the box's size never sizes the popover;
//   - what else the header gives up beside it is the header's own fit (headerFit.ts), as for a
//     header with no notice;
//   - the chip opens and closes the popover (`aria-expanded`). Escape closes it only while the focus is on
//     the chip or in the popover, and gives the focus back to the chip: the one key listener is on
//     this notice's own element, so a key typed in a terminal never reaches it. The popover takes
//     the focus (`tabindex="-1"`: never by Tab), so a press on its sentence leaves the focus in it
//     and Escape from there closes it;
//   - a press outside it closes it and still reaches what was pressed: the listener is a
//     `pointerdown` in the capture phase, which sees a part that stops its own clicks (the session
//     picker does) and never stops or prevents the event. Focus moving out of it closes it too,
//     except to nowhere (a key that went disabled, or a part that was removed);
//   - it sits under the chip, hung from the right edge of the header's keys and no wider than the
//     header (style.css), absolutely placed above the terminal, so neither a notice nor its popover
//     resizes a terminal, and while it is closed it covers nothing. Nothing moves the focus into
//     it: the operator's own click or key does;
//   - the key is disabled from its press until the promise `onKey` returns settles, and while the
//     caller says this notice's create is out (`pending`, then `setPending`): a view built again
//     while a press of the one before it is out draws its key disabled. A press while either holds,
//     or after `destroy()`, does nothing, also one that gets past the disabled state.
// Pinned by test/e2e/layouts.spec.ts (the notice tests).
import { noticeChip, noticeKey, noticeSentence, type Notice } from './layoutsView';

export interface LayoutNoticeActions {
  /** What the key does. Without it, or for a notice whose `noticeKey` is null, no key is drawn. */
  onKey?: () => Promise<void>;
  onDismiss(): void;
  /** Whether this notice's create is already out, from a press of a view this one replaces. */
  pending?: boolean;
}

export interface LayoutNoticeView {
  el: HTMLElement;
  /** Puts the notice in a header's notice slot. */
  mount(slot: HTMLElement): void;
  /** Whether this notice's create is out: the key is disabled while it is. */
  setPending(out: boolean): void;
  destroy(): void;
}

export function buildLayoutNotice(n: Notice, actions: LayoutNoticeActions): LayoutNoticeView {
  const el = document.createElement('span');
  el.className = 'pane-notice-wrap';

  const chip = document.createElement('button');
  chip.type = 'button';
  chip.className = 'pane-notice';
  chip.textContent = noticeChip(n);
  // The chip cuts a long session name short, or is drawn as a marker; its title and its name,
  // properties set as text, give it whole (the marker's "!" is no part of the name).
  chip.title = noticeChip(n);
  chip.ariaLabel = noticeChip(n);
  chip.setAttribute('aria-haspopup', 'dialog');
  chip.setAttribute('aria-expanded', 'false');
  const box = document.createElement('span');
  box.className = 'pane-notice-box';
  box.append(chip);

  const pop = document.createElement('div');
  pop.className = 'pane-notice-pop';
  pop.setAttribute('role', 'dialog');
  pop.setAttribute('aria-label', noticeChip(n));
  pop.tabIndex = -1;
  pop.hidden = true;

  const text = document.createElement('p');
  text.className = 'pane-notice-text';
  text.textContent = noticeSentence(n);

  const dismiss = document.createElement('button');
  dismiss.type = 'button';
  dismiss.className = 'pane-notice-dismiss';
  dismiss.setAttribute('aria-label', 'Dismiss');
  dismiss.title = 'Dismiss';
  dismiss.textContent = '✕';

  let alive = true;
  let open = false;
  // `out`: this view's own press is out; `pending`: the caller's word that a press is out.
  let out = false;
  let pending = actions.pending === true;
  let key: HTMLButtonElement | null = null;
  const paintKey = () => { if (key && alive) key.disabled = out || pending; };

  const keys = document.createElement('div');
  keys.className = 'pane-notice-keys';
  const spec = noticeKey(n);
  if (spec && actions.onKey) {
    const onKey = actions.onKey;
    key = document.createElement('button');
    key.type = 'button';
    key.className = 'pane-notice-key';
    key.textContent = spec.label;
    paintKey();
    key.addEventListener('click', () => {
      if (!alive || out || pending) return;
      out = true;
      paintKey();
      // A rejection is the caller's to report (it has, by then): the key only comes back.
      void onKey().catch(() => {}).finally(() => {
        out = false;
        paintKey();
      });
    });
    keys.append(key);
  }
  keys.append(dismiss);
  pop.append(text, keys);
  el.append(box, pop);

  const onDocDown = (e: Event) => {
    if (open && !el.contains(e.target as Node)) close(false);
  };
  function openPop() {
    if (open || !alive) return;
    open = true;
    pop.hidden = false;
    chip.setAttribute('aria-expanded', 'true');
    document.addEventListener('pointerdown', onDocDown, true);
  }
  function close(focusChip: boolean) {
    if (!open) return;
    open = false;
    pop.hidden = true;
    chip.setAttribute('aria-expanded', 'false');
    document.removeEventListener('pointerdown', onDocDown, true);
    if (focusChip && alive) chip.focus();
  }

  chip.addEventListener('click', () => { if (open) close(false); else openPop(); });
  dismiss.addEventListener('click', () => { if (alive) actions.onDismiss(); });
  el.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape' || !open) return;
    e.stopPropagation();
    close(true);
  });
  el.addEventListener('focusout', (e) => {
    const next = (e as FocusEvent).relatedTarget as Node | null;
    if (next == null || el.contains(next)) return;
    close(false);
  });

  // The header fits itself again when this goes in or comes out (headerFit.ts).
  const mount = (slot: HTMLElement) => slot.replaceChildren(el);

  const destroy = () => {
    alive = false;
    close(false);
  };
  const setPending = (p: boolean) => {
    pending = p;
    paintKey();
  };
  return { el, mount, setPending, destroy };
}
