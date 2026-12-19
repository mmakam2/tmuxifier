// The DOM half of saved stage layouts: the manager, a window over the stage that the sidebar's
// Layouts key opens. A save row (the name field and the view's one commit key, which saves the
// stage as it is now), a status line, and a grid of cards in the order the server lists them.
// A card shows the layout's name, its chips (ON STAGE, the boxes gone), a small preview of its
// split and a meta line; its select key brings the layout onto the stage, ✎ turns it into a
// small form (rename, replace with the current stage, cancel, save) and ✕ deletes it on a second
// press (arming.ts). The first card, when there is one, is the Previous stage: what the last select
// or the logo replaced, as this browser tab keeps it (`hooks.previous`). It has no ✎ or ✕, and its
// select key puts that stage back (`hooks.onSelectPrevious`).
//
// What a card says comes from the pure half (layoutsView.ts: `cardOf`, `previewOf`, `unreadLine`);
// what the stage is, from the hooks main.ts passes in. The list is fetched on open and after every
// write; a select fetches it again and acts on that id's record from the fresh list, so a layout
// another browser deleted or changed is never brought back from a stale copy. While a select or a
// write is out, the keys that would start a second one are disabled. Nothing here writes to the
// stage or to a box: a select is `hooks.onSelect(record)`, after the window has closed, and a
// replaced stage or a layout deleted or found gone is `hooks.onLayoutChanged(id)` (a rename is not),
// which ends the notices a select of it left in the panes' headers. A rename alone is
// `hooks.onLayoutRenamed(listed, answer)`: its answer has a new `updatedAt`, which those notices'
// keys must carry from then on.
//
// Layout names, box labels, sessions and window names are text another browser or a box wrote:
// every one is set with `textContent` (or as an attribute value), never as markup. Pinned end to
// end by test/e2e/layouts.spec.ts.
import { layoutsApi, type Layout, type LayoutDraft, type LayoutPane, type LayoutShape } from './layouts';
import { cardOf, LAYOUT_NAME_MAX, previewOf, previousMeta, unreadLine, type PreviewNode } from './layoutsView';
import { boxOfInstance, panesOf, type PaneNode } from './stageLayout';
import { el, openModal } from './dom';
import { registerModal } from './modalRegistry';
import { armReduce, ARM_MS, IDLE, type ArmEvent, type ArmState } from './arming';
import { statusOf } from './http';

/** The Previous stage card's arrangement: the stage tree of pane ids, the session each of its
 *  panes shows (its override, else the box's own), the layout it was replaced by (null for the
 *  logo click), and whether it was replaced by going back to the Previous stage. */
export interface PreviousCard { root: PaneNode; sessions: Record<string, string>; before: string | null; back: boolean }

export interface LayoutsHooks {
  /** The boxes in Tmuxifier now, for the cards' labels and the boxes that are gone. */
  boxes(): { id: string; label: string }[];
  /** What a save of the stage sends; null for an empty stage. */
  stageDraft(): LayoutDraft | null;
  /** Whether the layout is the one on the stage (its ON STAGE chip). */
  matches(layout: Layout): boolean;
  /** The Previous stage card, null when there is none. */
  previous(): PreviousCard | null;
  /** Brings the layout onto the stage. Called after the manager has closed. */
  onSelect(layout: Layout): void;
  /** Brings the Previous stage back. */
  onSelectPrevious(): void;
  /** The layout's stage was replaced, or the layout was deleted or found gone (a rename is not
   *  reported): what a select of it left on the stage no longer describes it. */
  onLayoutChanged(id: string): void;
  /** A rename alone was saved: `before` is the record the manager listed, `after` the answer. The
   *  stamp moved, so what holds `before`'s stamp takes `after`'s (or ends, if the stage changed
   *  meanwhile). */
  onLayoutRenamed(before: Layout, after: Layout): void;
  /** Says something once the manager has closed and its status line is gone. */
  toast(message: string, kind?: 'info' | 'error'): void;
}

const GONE = 'That layout no longer exists.';
const NOT_SELECTABLE = 'None of its boxes is in Tmuxifier any more.';

const messageOf = (e: unknown): string => (e as Error)?.message || 'failed';
const ratio = (r: number | undefined): number => (typeof r === 'number' && Number.isFinite(r) && r > 0 ? r : 1);

function textEl<K extends keyof HTMLElementTagNameMap>(tag: K, cls: string, text: string): HTMLElementTagNameMap[K] {
  const node = el(tag, { class: cls });
  node.textContent = text;
  return node;
}

function button(cls: string, label: string, text: string, attrs: Record<string, string> = {}): HTMLButtonElement {
  const b = el('button', { type: 'button', class: cls, 'aria-label': label, ...attrs });
  b.textContent = text;
  return b;
}

// tmux's own splits of a cell's window: nested boxes in proportion, a dashed line between siblings.
function shapeEl(shape: LayoutShape): HTMLElement {
  if (shape === true) return el('span', { class: 'layout-shape-pane' });
  const box = el('span', { class: `layout-shape layout-shape-${shape.dir}` });
  shape.children.forEach((child, i) => {
    if (i > 0) box.append(el('span', { class: 'layout-cell-split' }));
    const part = shapeEl(child);
    part.style.flex = `${ratio(shape.sizes[i])} 1 0`;
    box.append(part);
  });
  return box;
}

function previewNodeEl(node: PreviewNode): HTMLElement {
  if (node.kind === 'split') {
    const split = el('span', { class: `layout-prev-split layout-prev-${node.orientation}` });
    node.children.forEach((child, i) => {
      const part = previewNodeEl(child);
      part.style.flex = `${ratio(node.ratios[i])} 1 0`;
      split.append(part);
    });
    return split;
  }
  const cell = el('span', { class: node.gone ? 'layout-cell gone' : 'layout-cell', 'data-slot': node.slot });
  if (node.shape != null && node.shape !== true) {
    const layer = el('span', { class: 'layout-cell-shape' });
    layer.append(shapeEl(node.shape));
    cell.append(layer);
  }
  cell.append(textEl('span', 'layout-cell-title', node.title), textEl('span', 'layout-cell-sub', node.sub));
  return cell;
}

function previewEl(node: PreviewNode): HTMLElement {
  const prev = el('span', { class: 'layout-prev' });
  prev.append(previewNodeEl(node));
  return prev;
}

interface EditState { id: string; name: string; from: string; stage: LayoutDraft | null }

export function openLayoutsManager(hooks: LayoutsHooks): { close(): void } {
  let list: Layout[] = [];
  let loaded = false;
  let closed = false;
  let busy = false;
  // The card whose edit form is open: the name typed so far, the name the form started from, and
  // the stage a Replace took (null until Replace is pressed; nothing is written before Save).
  let editing: EditState | null = null;
  let arm: ArmState = IDLE;
  let armTimer: number | null = null;
  const delKeys = new Map<string, HTMLButtonElement>();
  const selectable = new WeakMap<HTMLButtonElement, boolean>();

  const labelOf = (boxId: string): string | null => hooks.boxes().find((b) => b.id === boxId)?.label ?? null;

  const modal = el('div', { class: 'modal layouts-modal' });
  const closeKey = button('pve-close', 'Close layouts', '✕', { title: 'Close' });
  const head = el('div', { class: 'pve-head' }, [textEl('h2', '', 'Layouts'), closeKey]);
  const nameInput = el('input', {
    type: 'text', class: 'layouts-name', 'aria-label': 'Layout name', placeholder: 'Name this stage…',
    autocomplete: 'off', spellcheck: 'false', maxlength: String(LAYOUT_NAME_MAX),
  });
  const saveKey = el('button', { type: 'submit', class: 'layouts-save-key' });
  saveKey.textContent = 'Save';
  const saveRow = el('form', { class: 'layouts-save' }, [nameInput, saveKey]);
  const line = el('p', { class: 'layouts-line', role: 'status' });
  const grid = el('div', { class: 'layouts-grid' });
  modal.append(head, saveRow, line, grid);

  const { close } = openModal({
    modal,
    onClose: () => { closed = true; unregister(); clearArmTimer(); },
  });
  // Body-mounted, so the logout teardown must be able to close it.
  const unregister = registerModal(close);
  closeKey.addEventListener('click', close);

  function say(text: string, error = false) {
    line.textContent = text;
    line.classList.toggle('err', error);
  }
  // What a request that settles after the window closed still has to say goes to a toast.
  function report(text: string, error = false) {
    if (closed) { if (text) hooks.toast(text, error ? 'error' : 'info'); return; }
    say(text, error);
  }
  const unreadNames = (layout: Layout, slots: string[]): string[] =>
    [...new Set(slots.map((slot) => layout.panes[slot]?.boxName ?? slot))];

  // The disabled state of every key, from `busy`, the stage and the name field. Kept in place, so a
  // focused field or an armed key is never rebuilt under the operator.
  function syncKeys() {
    const empty = hooks.stageDraft() === null;
    saveKey.disabled = busy || empty || nameInput.value.trim() === '';
    for (const b of grid.querySelectorAll<HTMLButtonElement>('.layout-pick')) b.disabled = busy || !selectable.get(b);
    for (const b of grid.querySelectorAll<HTMLButtonElement>('.layout-del, .layout-commit')) b.disabled = busy;
    for (const b of grid.querySelectorAll<HTMLButtonElement>('.layout-replace')) b.disabled = empty;
  }
  function setBusy(on: boolean) {
    busy = on;
    if (!closed) syncKeys();
  }
  // A key that held the focus can be disabled or rebuilt by a request; the focus then goes back to
  // the name field rather than out of the window, where the Tab trap could not reach it.
  function keepFocus(target?: HTMLElement | null) {
    if (closed) return;
    if (target && document.contains(target) && !(target as HTMLButtonElement).disabled) { target.focus(); return; }
    if (!modal.contains(document.activeElement) || document.activeElement === modal) nameInput.focus();
  }

  function clearArmTimer() {
    if (armTimer !== null) { window.clearTimeout(armTimer); armTimer = null; }
  }
  function paintDel(btn: HTMLButtonElement, name: string, armed: boolean) {
    btn.classList.toggle('armed', armed);
    btn.textContent = armed ? 'Delete?' : '✕';
    btn.setAttribute('aria-label', armed ? `Confirm delete ${name}` : `Delete ${name}`);
    btn.title = armed ? 'Click again to delete' : 'Delete';
  }
  function armDispatch(event: ArmEvent) {
    const out = armReduce(arm, event);
    arm = out.state;
    clearArmTimer();
    if (arm.armed !== null) armTimer = window.setTimeout(() => armDispatch({ type: 'timeout' }), ARM_MS);
    for (const [id, btn] of delKeys) paintDel(btn, list.find((l) => l.id === id)?.name ?? '', arm.armed === id);
    if (out.fire !== null) void removeLayout(out.fire);
  }
  // Any click that is not on a delete key disarms the one that is armed.
  modal.addEventListener('click', (e) => {
    if (arm.armed !== null && !(e.target as Element | null)?.closest?.('.layout-del')) armDispatch({ type: 'dismiss' });
  });

  function draftAsLayout(draft: Pick<LayoutDraft, 'root' | 'panes'>): Pick<Layout, 'root' | 'panes'> {
    const panes: Record<string, LayoutPane> = {};
    for (const [slot, p] of Object.entries(draft.panes)) {
      panes[slot] = { box: p.box, boxName: labelOf(p.box) ?? p.box, session: p.session, window: null, splits: null };
    }
    return { root: draft.root, panes };
  }

  function viewCard(card: HTMLElement, layout: Layout) {
    const model = cardOf(layout, hooks.boxes(), Date.now());
    const onStage = hooks.matches(layout);
    card.classList.toggle('on-stage', onStage);
    const pick = el('button', { type: 'button', class: 'layout-pick', 'aria-label': `Open layout ${layout.name}` });
    selectable.set(pick, model.selectable);
    if (!model.selectable) pick.title = NOT_SELECTABLE;
    const top = el('span', { class: 'layout-card-head' }, [textEl('span', 'layout-name', layout.name)]);
    if (onStage) top.append(textEl('span', 'layout-chip on-stage', 'ON STAGE'));
    const gone = model.goneBoxes.length;
    if (gone > 0) top.append(textEl('span', 'layout-chip gone', `${gone} ${gone === 1 ? 'BOX' : 'BOXES'} GONE`));
    pick.append(top, previewEl(previewOf(layout, labelOf)), textEl('span', 'layout-meta', model.meta));
    pick.addEventListener('click', () => { void select(layout.id); });

    const edit = button('layout-edit', `Edit ${layout.name}`, '✎', { title: 'Edit' });
    edit.addEventListener('click', () => {
      // One form at a time: another card's open form goes back to its card, unsaved.
      const before = editing?.id;
      editing = { id: layout.id, name: layout.name, from: layout.name, stage: null };
      if (before !== undefined && before !== layout.id) redrawCard(before);
      const rename = redrawCard(layout.id)?.querySelector<HTMLInputElement>('.layout-rename');
      rename?.focus();
      rename?.select();
    });
    const del = el('button', { type: 'button', class: 'layout-del' });
    delKeys.set(layout.id, del);
    paintDel(del, layout.name, arm.armed === layout.id);
    del.addEventListener('click', () => armDispatch({ type: 'click', id: layout.id, armable: true }));
    del.addEventListener('blur', () => { if (arm.armed === layout.id) armDispatch({ type: 'dismiss' }); });
    card.append(pick, el('span', { class: 'layout-keys' }, [edit, del]));
  }

  function editCard(card: HTMLElement, layout: Layout, state: EditState) {
    card.classList.add('editing');
    const form = el('form', { class: 'layout-edit-form' });
    const rename = el('input', {
      type: 'text', class: 'layout-rename', 'aria-label': `Rename ${layout.name}`, autocomplete: 'off', spellcheck: 'false',
      maxlength: String(LAYOUT_NAME_MAX),
    });
    rename.value = state.name;
    rename.addEventListener('input', () => { state.name = rename.value; });
    let prev = previewEl(previewOf(state.stage ? draftAsLayout(state.stage) : layout, labelOf));
    const replace = el('button', { type: 'button', class: 'layout-replace' });
    replace.textContent = 'Replace with current stage';
    replace.addEventListener('click', () => {
      const draft = hooks.stageDraft();
      if (draft === null) return;
      state.stage = draft;
      const next = previewEl(previewOf(draftAsLayout(draft), labelOf));
      prev.replaceWith(next);
      prev = next;
    });
    const cancel = el('button', { type: 'button', class: 'layout-cancel' });
    cancel.textContent = 'Cancel';
    cancel.addEventListener('click', () => {
      editing = null;
      keepFocus(redrawCard(layout.id)?.querySelector<HTMLElement>('.layout-edit'));
    });
    const commit = el('button', { type: 'submit', class: 'layout-commit' });
    commit.textContent = 'Save';
    form.addEventListener('submit', (e) => { e.preventDefault(); void commitEdit(layout, state); });
    form.append(rename, prev, el('span', { class: 'layout-edit-keys' }, [replace, cancel, commit]));
    card.append(form);
  }

  // The Previous stage: its cells name each pane's box and session, and its one key puts it back.
  function previousCardEl(prev: PreviousCard): HTMLElement {
    const card = el('div', { class: 'layout-card previous' });
    const pick = el('button', { type: 'button', class: 'layout-pick', 'aria-label': 'Open previous stage' });
    selectable.set(pick, true);
    const iids = panesOf(prev.root);
    const panes: LayoutDraft['panes'] = {};
    for (const iid of iids) panes[iid] = { box: boxOfInstance(iid), session: prev.sessions[iid] ?? '' };
    pick.append(
      el('span', { class: 'layout-card-head' }, [textEl('span', 'layout-name', 'Previous stage')]),
      previewEl(previewOf(draftAsLayout({ root: prev.root, panes }), labelOf)),
      textEl('span', 'layout-meta', previousMeta(iids.length, prev.before, prev.back)),
    );
    pick.addEventListener('click', selectPrevious);
    card.append(pick);
    return card;
  }
  // Read once: the card is this tab's own, so a reload of the list never rebuilds it, and a key
  // that has the focus keeps it. Shown before the list is in, and whether or not it comes.
  const previous = hooks.previous();
  const previousCard = previous ? previousCardEl(previous) : null;

  function cardEl(layout: Layout): HTMLElement {
    const card = el('div', { class: 'layout-card', 'data-layout-id': layout.id });
    if (editing?.id === layout.id) editCard(card, layout, editing);
    else viewCard(card, layout);
    return card;
  }
  // Rebuilds one card in place (an edit form opening or closing), and returns it.
  function redrawCard(id: string): HTMLElement | null {
    const layout = list.find((l) => l.id === id);
    const old = [...grid.querySelectorAll<HTMLElement>('.layout-card')].find((c) => c.dataset.layoutId === id);
    if (!layout || !old) return null;
    delKeys.delete(id);
    const card = cardEl(layout);
    old.replaceWith(card);
    syncKeys();
    return card;
  }

  function render() {
    delKeys.clear();
    arm = IDLE;
    clearArmTimer();
    if (editing && !list.some((l) => l.id === editing?.id)) editing = null;
    for (const node of [...grid.children]) if (node !== previousCard) node.remove();
    if (list.length === 0) grid.append(textEl('p', 'layouts-empty', 'No saved layouts yet. Name the stage above and save it.'));
    else grid.append(...list.map(cardEl));
    syncKeys();
  }

  async function reload(): Promise<boolean> {
    let fresh: Layout[];
    try {
      fresh = await layoutsApi.list();
    } catch (e) {
      report(messageOf(e), true);
      return false;
    }
    if (closed) return false;
    list = fresh;
    loaded = true;
    render();
    return true;
  }

  async function saveStage() {
    const draft = hooks.stageDraft();
    const name = nameInput.value;
    if (busy || draft === null || name.trim() === '') return;
    say('');
    setBusy(true);
    try {
      const saved = await layoutsApi.save(name, draft);
      if (!closed) nameInput.value = '';
      const listed = await reload();
      // A failed reload keeps its own error on the line; a closed window takes the note as a toast.
      if (saved.unread.length > 0 && (listed || closed)) report(unreadLine(unreadNames(saved.layout, saved.unread)));
    } catch (e) {
      report(messageOf(e), true);
    } finally {
      setBusy(false);
      keepFocus(nameInput);
    }
  }

  async function commitEdit(layout: Layout, state: EditState) {
    if (busy) return;
    const patch: { name?: string; stage?: LayoutDraft } = {};
    // Only what this form changed. The name is compared with the one the form started from, not
    // with `layout`: a reload rebuilds an open form from the fresh record, and a name another
    // browser gave meanwhile is not written back.
    if (state.name !== state.from) patch.name = state.name;
    if (state.stage) patch.stage = state.stage;
    if (patch.name === undefined && patch.stage === undefined) {
      editing = null;
      keepFocus(redrawCard(layout.id)?.querySelector<HTMLElement>('.layout-edit'));
      return;
    }
    say('');
    setBusy(true);
    try {
      const saved = await layoutsApi.update(layout.id, patch);
      if (patch.stage) hooks.onLayoutChanged(layout.id);
      else hooks.onLayoutRenamed(layout, saved.layout);
      editing = null;
      const listed = await reload();
      if (saved.unread.length > 0 && (listed || closed)) report(unreadLine(unreadNames(saved.layout, saved.unread)));
      keepFocus([...grid.querySelectorAll<HTMLElement>('.layout-card')].find((c) => c.dataset.layoutId === layout.id)?.querySelector<HTMLElement>('.layout-edit'));
    } catch (e) {
      if (statusOf(e) === 404) {
        hooks.onLayoutChanged(layout.id);
        editing = null;
        await reload();
        report(GONE, true);
      } else {
        report(messageOf(e), true);
      }
      keepFocus(grid.querySelector<HTMLElement>('.layout-card.editing .layout-rename'));
    } finally {
      setBusy(false);
    }
  }

  async function removeLayout(id: string) {
    if (busy) return;
    say('');
    setBusy(true);
    try {
      await layoutsApi.remove(id);
      hooks.onLayoutChanged(id);
      await reload();
    } catch (e) {
      if (statusOf(e) === 404) hooks.onLayoutChanged(id);
      report(messageOf(e), true);
    } finally {
      setBusy(false);
      keepFocus();
    }
  }

  // The list is fetched again, and the record of that id from it is what is selected.
  async function select(id: string) {
    if (busy) return;
    say('');
    setBusy(true);
    let fresh: Layout[];
    try {
      fresh = await layoutsApi.list();
    } catch (e) {
      setBusy(false);
      report(messageOf(e), true);
      keepFocus();
      return;
    }
    if (closed) return;
    const record = fresh.find((l) => l.id === id);
    if (!record) {
      list = fresh;
      setBusy(false);
      render();
      say(GONE, true);
      keepFocus();
      return;
    }
    // Closed first, so the stage the select paints keeps the focus it gives its pane.
    close();
    hooks.onSelect(record);
  }

  // Nothing to fetch: the Previous stage is this tab's own, and main.ts reads it again to apply it.
  function selectPrevious() {
    if (busy) return;
    close();
    hooks.onSelectPrevious();
  }

  nameInput.addEventListener('input', () => syncKeys());
  saveRow.addEventListener('submit', (e) => { e.preventDefault(); void saveStage(); });

  if (previousCard) grid.append(previousCard);
  syncKeys();
  // With panes on the stage the window opens in the name field; otherwise on the first card's
  // select key once the list is in (until then openModal's first focusable, the close key).
  if (hooks.stageDraft() !== null) nameInput.focus();
  void reload().then(() => {
    if (closed || !loaded || hooks.stageDraft() !== null) return;
    const active = document.activeElement;
    if (active !== closeKey && active !== modal && modal.contains(active)) return;
    const first = [...grid.querySelectorAll<HTMLButtonElement>('.layout-pick')].find((b) => !b.disabled);
    (first ?? nameInput).focus();
  });

  return { close };
}
