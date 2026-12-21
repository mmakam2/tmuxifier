import { api, type Box, type PveBoxLink } from './api';
import { pve, type PveBoxGuest, type PveGuestKind, type PveNodeGuest } from './proxmox';
import { kindLabel } from './proxmoxGuests';
import { el, field } from './dom';

type Draft = { mode: 'unlinked' } | { mode: 'linked'; hostId: string; node: string; vmid: number; kind: PveGuestKind };

// The <select>'s option value/draft round-trip, pulled out as pure functions so
// the riskiest new mechanism in this module — encoding/decoding kind alongside
// vmid, since vmid alone no longer identifies a guest — is testable outside a
// DOM closure. An unrecognized (or absent) kind token decodes to 'lxc' rather
// than throwing: the only caller that can produce one is parseGuestOption('')
// (no option selected), and that must fail closed downstream via an unusable
// vmid, not via an exception here.
export function guestOptionValue(item: { kind: PveGuestKind; vmid: number }): string {
  return `${item.kind}:${item.vmid}`;
}

export function parseGuestOption(value: string): { kind: PveGuestKind; vmid: number } {
  const [kind, vmid] = value.split(':');
  return { kind: kind === 'qemu' ? 'qemu' : 'lxc', vmid: Number(vmid) };
}

// A template can be cloned from, never linked to: linking to one and then
// hitting Deprovision from the Guests tab would destroy the template every
// future clone depends on. It gets the same shown-but-unselectable treatment
// a guest already linked to another box gets — hiding it outright would just
// be a vmid that mysteriously vanished from the list.
export function guestOptionDisabled(item: { template: boolean; linkedBoxId: string | null }, boxId?: string): boolean {
  return item.template || (!!item.linkedBoxId && item.linkedBoxId !== boxId);
}

export function guestOptionLabel(item: PveNodeGuest, boxId?: string): string {
  const templateSuffix = item.template ? ' | TEMPLATE' : '';
  const linkedSuffix = item.linkedBoxId && item.linkedBoxId !== boxId ? ' | linked' : '';
  return `${item.vmid} | ${kindLabel(item.kind)} | ${item.name} | ${item.state}${templateSuffix}${linkedSuffix}`;
}

export function associationMutation(current: PveBoxLink | undefined, draft: Draft) {
  if (draft.mode === 'unlinked') return current ? { kind: 'unlink' as const } : null;
  if (!draft.hostId || !draft.node || !Number.isInteger(draft.vmid) || draft.vmid < 100) throw new Error('select a Proxmox guest');
  if (current && current.hostId === draft.hostId && current.node === draft.node && current.vmid === draft.vmid && current.kind === draft.kind) return null;
  return { kind: 'link' as const, link: { hostId: draft.hostId, node: draft.node, vmid: draft.vmid, kind: draft.kind } };
}

// Linked boxes always show the section (a stale link must stay visible so it
// can be unlinked); unlinked boxes only see it once a host profile exists.
export function associationSectionVisible(hostCount: number, linked: boolean) {
  return linked || hostCount > 0;
}

// The summary line of a linked box. `link` is the stored link; `guest` is the
// cluster's reading of it (absent until the server has answered). The node is
// the reading's only for a guest read as running or stopped: that is this
// guest, wherever it is now, even when the stored link has not been moved yet
// (a running lifecycle job holds it). A mismatch reading describes another
// guest wearing the vmid, and missing/unknown carry no node of their own.
export function associationSummary(link: PveBoxLink, guest?: Pick<PveBoxGuest['guest'], 'hostName' | 'node' | 'containerName' | 'state'> | null): string {
  const found = !!guest && (guest.state === 'running' || guest.state === 'stopped');
  const base = `${guest?.hostName ?? link.hostId} | ${found ? guest.node : link.node} | ${kindLabel(link.kind)} | VMID ${link.vmid}`;
  if (!guest) return base;
  return `${base} | ${guest.containerName ?? (guest.state === 'missing' ? 'missing' : 'unknown')} | ${guest.state}`;
}

// How often an open summary asks again. A guest migrated while the modal is
// open shows its new node within this long of the cluster reporting it.
const REREAD_MS = 10_000;

// box is null in add mode: the box doesn't exist yet, so the caller passes the
// freshly created id to commit() after api.addBox resolves. The link/unlink
// calls themselves are unchanged — the server validates the target either way.
//
// The link the box object carries is only where the section starts (issue
// #25): the server moves a link on its own when the guest migrates, and only
// when it next looks. So a linked box's summary asks the server for the link
// and the guest as the cluster has them now (`pve.boxGuest`, which makes the
// server look), and asks again every REREAD_MS for as long as the summary is
// what the section shows. `current` follows each answer, so Save compares the
// operator's choice with the link as it stands, never with the copy the modal
// opened on. Once the operator has opened the picker or pressed Unlink the
// section is theirs: an answer still updates `current`, and paints nothing.
// The caller ends the re-reads with destroy(); a section that has left the
// page ends them by itself.
//
// `guestStopped()` is whether the guest Save would leave the box linked to was last read as
// stopped (the summary's own reading, or the picker's selected row); `onReading` runs when that
// answer may have changed without the operator doing anything.
export function createProxmoxAssociationEditor(box: Box | null, onReading: () => void = () => {}) {
  let current = box?.proxmox;
  const draftOf = (link: PveBoxLink | undefined): Draft => (link
    ? { mode: 'linked', hostId: link.hostId, node: link.node, vmid: link.vmid, kind: link.kind }
    : { mode: 'unlinked' });
  let draft: Draft = draftOf(current);
  let view: 'summary' | 'picker' | 'unlinking' = 'summary';
  let details: HTMLElement | null = null;
  let reading: Promise<void> | null = null;
  let guestState: string | null = null;   // of the linked guest, as last read
  let pickerRows: PveNodeGuest[] = [];    // the guests the picker offers
  let timer: ReturnType<typeof setInterval> | null = null;
  const section = el('section', { class: 'box-pve-association' });
  const message = el('div', { class: 'pve-err' });
  const host = el('select') as HTMLSelectElement;
  const node = el('select') as HTMLSelectElement;
  const guest = el('select') as HTMLSelectElement;
  const showError = (error: unknown) => { message.textContent = error instanceof Error ? error.message : 'Could not load Proxmox guests'; };

  async function loadHosts(selected = '') {
    const hosts = await pve.hosts();
    host.replaceChildren(...hosts.map((item) => el('option', { value: item.id }, [item.name])));
    if (selected && !hosts.some((item) => item.id === selected)) {
      host.prepend(el('option', { value: selected }, [`Unavailable host (${selected})`]));
    }
    if (selected) host.value = selected;
    await loadNodes(draft.mode === 'linked' ? draft.node : '');
  }
  async function loadNodes(selected = '') {
    const nodes = await pve.nodes(host.value);
    node.replaceChildren(...nodes.map((item) => el('option', { value: item.node }, [item.node])));
    if (selected) node.value = selected;
    await loadGuests(draft.mode === 'linked' ? draft.vmid : 0);
  }
  async function loadGuests(selected = 0) {
    const rows = await pve.nodeGuests(host.value, node.value);
    pickerRows = rows;
    guest.replaceChildren(...rows.map((item: PveNodeGuest) => el('option', {
      value: guestOptionValue(item),
      disabled: guestOptionDisabled(item, box?.id),
    }, [guestOptionLabel(item, box?.id)])));
    if (selected) {
      // Fail closed: when the stored vmid is no longer among the fetched rows
      // (the guest was destroyed/recreated — exactly the mismatch case that
      // routes an operator here via "Edit link"), explicitly clear the value
      // rather than leaving the browser's default first-option selection in
      // place. Leaving it would let syncDraft silently build a draft pointing
      // at an arbitrary, unrelated guest, and Save would re-link to it.
      const match = rows.find((item) => item.vmid === selected);
      guest.value = match ? guestOptionValue(match) : '';
    }
    syncDraft();
    onReading();
  }
  const syncDraft = () => {
    const parsed = parseGuestOption(guest.value);
    draft = { mode: 'linked', hostId: host.value, node: node.value, vmid: parsed.vmid, kind: parsed.kind };
  };
  host.addEventListener('change', () => {
    draft = { mode: 'linked', hostId: host.value, node: '', vmid: 0, kind: 'lxc' };
    node.replaceChildren(); guest.replaceChildren();
    void loadNodes().catch(showError);
  });
  node.addEventListener('change', () => {
    draft = { mode: 'linked', hostId: host.value, node: node.value, vmid: 0, kind: 'lxc' };
    guest.replaceChildren();
    void loadGuests().catch(showError);
  });
  guest.addEventListener('change', syncDraft);

  const stopRereads = () => { if (timer) { clearInterval(timer); timer = null; } };

  // One read at a time: a cluster that is slow to answer is not asked again
  // while the last question is still out.
  function readLink(): Promise<void> {
    if (!box || !current) return Promise.resolve();
    reading ??= pve.boxGuest(box.id)
      .then(({ link, guest }) => {
        if (!link) return;
        current = link;
        guestState = guest.state;
        onReading();
        if (view !== 'summary' || !details) return;
        draft = draftOf(link);
        const text = associationSummary(link, guest);
        if (details.textContent !== text) details.textContent = text;
        message.textContent = guest.error ?? '';
      })
      .catch((error) => { if (view === 'summary') showError(error); })
      .finally(() => { reading = null; });
    return reading;
  }

  function renderSummary() {
    if (!current) {
      section.replaceChildren(el('div', { class: 'pve-eyebrow' }, ['Proxmox association']), el('div', { class: 'pve-sub' }, ['Not linked']), el('button', { type: 'button', class: 'pve-btn', onclick: () => void renderPicker() }, ['Link guest']), message);
      return;
    }
    const line = el('div', {}, [associationSummary(current)]);
    details = line;
    section.replaceChildren(
      el('div', { class: 'pve-eyebrow' }, ['Proxmox association']),
      line,
      el('div', { class: 'pve-inline' }, [
        el('button', { type: 'button', class: 'pve-btn', onclick: () => void renderPicker() }, ['Change association']),
        el('button', { type: 'button', class: 'pve-btn danger', onclick: () => {
          if (confirm('Unlink this box? The Proxmox guest will not be stopped or destroyed.')) {
            view = 'unlinking';
            stopRereads();
            draft = { mode: 'unlinked' };
            section.replaceChildren(el('div', { class: 'pve-eyebrow' }, ['Proxmox association']), el('div', { class: 'pve-sub' }, ['Will unlink when you save']));
          }
        } }, ['Unlink']),
      ]), message,
    );
    void readLink();
    timer = setInterval(() => {
      // Never built into a page, or the modal closed without destroy().
      if (!section.isConnected) { stopRereads(); return; }
      if (!document.hidden) void readLink();
    }, REREAD_MS);
  }
  async function renderPicker() {
    if (view === 'picker') return;
    view = 'picker';
    stopRereads();
    // The picker opens on the link as it stands: a read still out is waited
    // for, so it never pre-selects the node the guest has left.
    if (reading) await reading;
    if (view !== 'picker') return;   // Unlink was pressed while that read was out
    message.textContent = '';
    draft = current
      ? draftOf(current)
      : { mode: 'linked', hostId: '', node: '', vmid: 0, kind: 'lxc' };
    section.replaceChildren(
      el('div', { class: 'pve-eyebrow' }, ['Proxmox association']),
      el('div', { class: 'pve-picker-grid' }, [field('Host', host), field('Node', node), field('Guest', guest)]),
      message,
    );
    await loadHosts(current?.hostId).catch(showError);
  }
  renderSummary();
  // With no hosts and no link the picker could only error — hide the whole
  // section. A fetch failure keeps it hidden (same "never show a dead
  // button" rule as the sidebar Proxmox button in main.ts).
  if (!current) {
    section.hidden = true;
    void pve.hosts()
      .then((hosts) => { section.hidden = !associationSectionVisible(hosts.length, false); })
      .catch(() => {});
  }
  return {
    element: section,
    destroy: stopRereads,
    guestStopped(): boolean {
      if (view === 'summary') return !!current && guestState === 'stopped';
      if (view === 'unlinking' || draft.mode !== 'linked') return false;
      const { vmid, kind } = draft;
      return pickerRows.some((item) => item.vmid === vmid && item.kind === kind && item.state === 'stopped');
    },
    async commit(boxId: string) {
      const mutation = associationMutation(current, draft);
      if (mutation?.kind === 'link') await api.setProxmoxLink(boxId, mutation.link);
      if (mutation?.kind === 'unlink') await api.clearProxmoxLink(boxId);
    },
  };
}
