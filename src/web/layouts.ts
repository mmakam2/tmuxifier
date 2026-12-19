// Fetch layer and types for saved stage layouts, in the mold of fleetScripts.ts. Every call goes
// through http.ts so an expired session reaches the central 401 seam. The routes are browser-session
// only; the pure half (the draft of a stage, the test of whether a layout is the one on the stage,
// the plan of a select) is layoutsView.ts.
//
// The types mirror what server.js answers (layoutStore.js `publicLayout`). A box name, a session, a
// window name and a layout name are text a box or another browser wrote: render them as text only.
// The window's arrangement string never reaches the browser: `splits.shape` is its parsed form.
import { jsonFetch, jsonBody } from './http';
import type { PaneNode } from './stageLayout';

/** A window's split arrangement as the server parses it: `true` is one pane, else a split whose
 *  `sizes` are each child's share (four decimals). */
export type LayoutShape = true | { dir: 'row' | 'column'; sizes: number[]; children: LayoutShape[] };

/** One saved pane: where it was and what the box showed at save. `window` is null when the box could
 *  not be read then. `splits` is null then too, and also when the window was read but its stored
 *  arrangement was unusable (`window` is set): either way nothing is recorded about its splits. */
export interface LayoutPane {
  box: string; boxName: string; session: string;
  window: { index: number; name: string } | null;
  splits: { panes: number; shape: LayoutShape | null } | null;
}

/** A saved layout. `root` is a split tree whose leaves are slot keys (`p1`..`p4`), and `panes` says
 *  what each slot holds. The stamps are ISO strings. */
export interface Layout {
  id: string; name: string; createdAt: string; updatedAt: string;
  root: PaneNode; focused: string; panes: Record<string, LayoutPane>;
}

/** What a save sends: the tree of slots, the focused slot, and each slot's box and session. Never
 *  a window or a split: the server reads those off the box. */
export interface LayoutDraft {
  root: PaneNode; focused: string; panes: Record<string, { box: string; session: string }>;
}

/** A save's answer: the layout as stored, and the slots whose box could not be read. */
export interface LayoutSaved { layout: Layout; unread: string[] }

/** What a create asks the box for: the saved session, the saved window, or the saved splits. */
export type LayoutCreateKind = 'session' | 'window' | 'splits';

export const layoutsApi = {
  list() { return jsonFetch<Layout[]>('/api/layouts'); },
  save(name: string, draft: LayoutDraft) {
    return jsonFetch<LayoutSaved>('/api/layouts', jsonBody('POST', { name, ...draft }));
  },
  update(id: string, patch: { name?: string; stage?: LayoutDraft }) {
    return jsonFetch<LayoutSaved>(`/api/layouts/${encodeURIComponent(id)}`, jsonBody('PATCH', patch));
  },
  remove(id: string) {
    return jsonFetch<{ ok: boolean }>(`/api/layouts/${encodeURIComponent(id)}`, { method: 'DELETE' });
  },
  /** `stamp` is the layout's `updatedAt` as this tab read it: the server only compares it, and
   *  answers 409 `layout changed` when the layout was rewritten since. */
  create(id: string, slot: string, what: LayoutCreateKind, stamp: string) {
    return jsonFetch<{ ok: boolean; what: LayoutCreateKind }>(
      `/api/layouts/${encodeURIComponent(id)}/panes/${encodeURIComponent(slot)}/create`,
      jsonBody('POST', { what, stamp }),
    );
  },
};
