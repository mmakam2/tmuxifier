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
//   - once mounted (`mount`), it fits its header (`fitNoticedHeader`): the title, the dot and the
//     state chip are taken away only when they do not fit, tried in that header as laid out. It
//     fits again when the header's width changes (a ResizeObserver), when anything in the header
//     changes (a MutationObserver on its parts' classes, `hidden` and text, never on its own
//     `data-*` marks), and when the theme, the mode or a font does. `destroy()` ends both
//     observers and takes its marks off the header, which then lays out as one with no notice;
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
  /** Puts the notice in a header's notice slot and fits that header (fitNoticedHeader), from now
   *  until destroy(). */
  mount(slot: HTMLElement): void;
  /** Whether this notice's create is out: the key is disabled while it is. */
  setPending(out: boolean): void;
  destroy(): void;
}

// A part counts as past an edge from 0.01px: parts are laid out in steps of a 64th of a pixel or
// finer, and two edges that meet differ by no more than the rounding of their conversion to CSS
// pixels, far below this.
const OVER = 0.01;

// Whether a header holds more than it has room for, judged by its drawn parts, never by its groups'
// boxes (the identity is held to its max-content width, which the browser can round a 64th of a
// pixel under what it holds): a key or chip of the actions past the header's content edge or out of
// its group on the left, or a part of the identity past the first drawn part of the actions less
// the header's gap. A part that cannot shrink overflows rather than shrinking: the trigger
// (style.css holds it at its width while the dot or the state chip is drawn), the dot, the
// lifecycle keys and every key and chip in the actions.
function overFull(header: HTMLElement): boolean {
  const id = header.querySelector<HTMLElement>('.pane-header-id');
  const acts = header.querySelector<HTMLElement>('.pane-header-actions');
  if (!id || !acts) return false;
  const drawn = (group: HTMLElement) =>
    [...group.children].filter((part) => part.getClientRects().length > 0).map((part) => part.getBoundingClientRect());
  const style = getComputedStyle(header);
  const room = header.getBoundingClientRect().right - parseFloat(style.paddingRight) - parseFloat(style.borderRightWidth);
  const gap = parseFloat(style.columnGap) || 0;
  const a = acts.getBoundingClientRect();
  const keys = drawn(acts);
  if (keys.some((k) => k.left < a.left - OVER || k.right > room + OVER)) return true;
  const start = keys.length ? Math.min(...keys.map((k) => k.left)) : a.left;
  return drawn(id).some((p) => p.right > start - gap + OVER);
}

// What a header with a notice gives up, decided by fit, never by an assumed width. In order of what
// it keeps longest: the state chip is drawn if the header has room for it with the title and the
// dot given up; then the dot, if there is room for it with the title given up and the chip as
// decided; then, only while the dot is drawn (the title gives way first), the title, cut by its
// ellipsis down to its 1em floor (style.css), if there is room for what is left with it. Each is
// tried in the header as it is laid out, with its real trigger, chip, address and lifecycle keys,
// and what does not fit is marked on the header (`data-notice-away`) for style.css to take away;
// while anything is, the notice is held to its marker. If the header is still over-full with all
// three given up, nothing more is taken: the trigger is then cut by its own ellipsis. A run reads
// only the header as it is laid out with the marks it tries, never the marks it found, so the same
// header and width give the same answer every time; and it is made in one task, so nothing in
// between is painted.
function fitNoticedHeader(header: HTMLElement): void {
  const away = (parts: string[]) => {
    if (parts.length) header.dataset.noticeAway = parts.join(' ');
    else delete header.dataset.noticeAway;
  };
  away(['title', 'dot']);
  const chip = overFull(header) ? ['chip'] : [];
  away(['title', ...chip]);
  const dot = overFull(header) ? ['dot'] : [];
  let title = ['title'];
  if (!dot.length) {
    away(chip);
    if (!overFull(header)) title = [];
  }
  away([...title, ...dot, ...chip]);
}

function unfit(header: HTMLElement): void {
  delete header.dataset.noticeAway;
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

  // The header this notice is mounted in, fitted again whenever its width or anything in it
  // changes, and whenever the theme, the mode or a font does: all of those change what fits.
  let header: HTMLElement | null = null;
  let resize: ResizeObserver | null = null;
  let change: MutationObserver | null = null;
  const refit = () => { if (alive && header) fitNoticedHeader(header); };
  const mount = (slot: HTMLElement) => {
    slot.replaceChildren(el);
    header = slot.closest<HTMLElement>('.pane-header');
    if (!header || !alive) return;
    let width = -1;
    resize = new ResizeObserver(([entry]) => {
      const w = entry.contentRect.width;
      if (w !== width) { width = w; refit(); }
    });
    resize.observe(header);
    // Its own marks are `data-*` attributes, which this does not watch.
    change = new MutationObserver(refit);
    change.observe(header, { subtree: true, childList: true, characterData: true, attributes: true, attributeFilter: ['class', 'hidden'] });
    change.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme', 'data-mode'] });
    document.fonts.addEventListener('loadingdone', refit);
    refit();
  };

  const destroy = () => {
    alive = false;
    close(false);
    resize?.disconnect();
    change?.disconnect();
    document.fonts.removeEventListener('loadingdone', refit);
    if (header) unfit(header);
  };
  const setPending = (p: boolean) => {
    pending = p;
    paintKey();
  };
  return { el, mount, setPending, destroy };
}
