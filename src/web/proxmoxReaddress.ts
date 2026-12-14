// The Re-address dialog: move a linked guest, an LXC container or a VM, to
// another NetBox-managed VLAN/IP. Split like proxmoxGuests.ts — the pure text
// builders are unit-tested, the DOM half is validated on the live app (vitest
// has no DOM). The dialog only chooses a VLAN and starts the lifecycle job;
// every rule about what happens next lives server-side in proxmoxLifecycle.js.
// What differs by kind is what the operator is told: a running container is
// re-plugged live, a running VM is restarted (its tmux sessions and agents end
// and it comes back with new SSH host keys), a stopped guest of either kind
// takes the change at its next start. The job sends the state those words were
// chosen from as `expectState`, so a guest that changed state while the dialog
// sat open is refused by the server instead of being handled under the wrong
// words.
import { pve, type PveGuestKind, type PveGuestNet, type PveGuestState, type PveLinkedGuest } from './proxmox';
import { nbx, type NetboxVlan } from './netbox';
import { el, err, field, openModal } from './dom';
import { registerModal } from './modalRegistry';

export function vlanOptionLabel(v: NetboxVlan): string {
  const base = `${v.vid} · ${v.name || 'unnamed'} · ${v.prefix}`;
  return v.allocatable ? base : `${base} — ${v.reason ?? 'not allocatable'}`;
}

export function currentNetLine(net: PveGuestNet): string {
  const parts = [net.bridge ?? '?', net.vlan == null ? 'untagged' : `VLAN ${net.vlan}`, net.ip ?? 'dhcp'];
  if (net.gateway) parts.push(`gw ${net.gateway}`);
  return parts.join(' · ');
}

export function readdressNoun(kind: PveGuestKind): 'VM' | 'container' {
  return kind === 'qemu' ? 'VM' : 'container';
}

// What the operator is told will happen to the guest. The dialog opens only for
// a running or a stopped guest, so anything but 'running' reads as stopped.
export function readdressWarning(kind: PveGuestKind, state: PveGuestState): string {
  if (kind === 'qemu') {
    return state === 'running'
      ? 'Proxmox restarts this VM to apply the new VLAN tag and address: every tmux session and agent on it ends. It comes back with new SSH host keys, so other machines that connect to it will warn about a changed key. The old address is released to NetBox once the VM is at the new one.'
      : 'The new VLAN tag and address are written to the VM and take effect at its next start, when it also generates new SSH host keys. The old address is released to NetBox.';
  }
  return state === 'running'
    ? 'Proxmox re-plugs eth0 live with the new VLAN tag and address. Open terminals on this box drop and reconnect at the new address once SSH answers there. The old address is released to NetBox.'
    : 'The new VLAN tag and address are written to the container config and take effect at its next start. The old address is released to NetBox.';
}

// The button says so when pressing it restarts the guest.
export function readdressSubmitLabel(kind: PveGuestKind, state: PveGuestState): string {
  return kind === 'qemu' && state === 'running' ? 'Restart and re-address' : 'Re-address';
}

export function openReaddressDialog(guest: PveLinkedGuest, deps: { showLifecycleJob: (id: string) => void }) {
  // The Guests tab offers Re-address only for these two states. Narrowing here
  // is what lets `expectState` be sent as the state the texts below describe.
  const state = guest.state;
  if (state !== 'running' && state !== 'stopped') return;
  const noun = readdressNoun(guest.kind);
  const modal = el('form', { class: 'modal pve-readdress-modal' });
  const now = el('div', { class: 'pve-sub' }, [`Reading the ${noun} interface…`]);
  const select = el('select', { class: 'pve-vlan-select', disabled: true }) as HTMLSelectElement;
  select.append(el('option', { value: '' }, ['Loading NetBox VLANs…']));
  const preview = el('div', { class: 'pve-sub' });
  const submit = el('button', { type: 'submit', class: 'pve-primary', disabled: true }, [readdressSubmitLabel(guest.kind, state)]);
  const errorLine = el('div', { class: 'pve-err' });
  // Body-mounted, so teardown must be able to reach it: an expiring session
  // otherwise leaves a live Re-address button over the login screen.
  const { close } = openModal({ modal, onClose: () => unregister() });
  const unregister = registerModal(close);

  // Non-binding next-free preview from the existing next-ip route; a stale
  // response for a VLAN the user has already moved off is dropped.
  let previewGen = 0;
  const refreshPreview = async () => {
    const gen = ++previewGen;
    const vid = Number(select.value);
    if (!vid) { preview.textContent = ''; return; }
    preview.textContent = 'Looking up the next free address…';
    const res = await nbx.nextIp(vid).catch((e: unknown) => ({ ok: false as const, error: e instanceof Error ? e.message : 'lookup failed' }));
    if (gen !== previewGen) return;
    preview.textContent = res.ok ? `Next free: ${res.address} in ${res.prefix} (non-binding — allocated when the job runs)` : `Preview unavailable: ${res.error}`;
  };
  select.addEventListener('change', () => { submit.disabled = !select.value; void refreshPreview(); });

  modal.addEventListener('submit', async (event) => {
    event.preventDefault();
    const vlan = Number(select.value);
    if (!vlan) return;
    submit.disabled = true; errorLine.textContent = '';
    try {
      const job = await pve.createLifecycleJob({ boxId: guest.boxId, action: 'readdress', vlan, expectState: state });
      close();
      deps.showLifecycleJob(job.id);
    } catch (error) {
      errorLine.textContent = error instanceof Error ? error.message : 'Re-address failed';
      submit.disabled = !select.value;
    }
  });

  modal.append(
    el('h2', {}, [`Re-address ${noun}`]),
    // Inlined rather than importing kindLabel from proxmoxGuests.ts, which
    // imports this module: that would be a cycle.
    el('div', {}, [`${guest.boxLabel} | ${guest.kind === 'qemu' ? 'VM' : 'CT'} | ${guest.hostName ?? guest.hostId} | ${guest.node} | VMID ${guest.vmid}`]),
    now,
    field('Move to VLAN', select),
    preview,
    el('p', { class: 'pve-warning' }, [readdressWarning(guest.kind, state)]),
    errorLine,
    el('div', { class: 'modal-actions' }, [el('button', { type: 'button', onclick: close }, ['Cancel']), submit]),
  );

  void (async () => {
    const [net, vlans] = await Promise.allSettled([pve.guestNet(guest.boxId), nbx.vlans()]);
    if (net.status === 'fulfilled') now.textContent = `Now: ${currentNetLine(net.value)}`;
    else {
      now.replaceWith(err(net.reason instanceof Error ? net.reason.message : `Could not read the ${noun} interface`));
      select.replaceChildren(el('option', { value: '' }, ['Unavailable']));
      return;
    }
    if (vlans.status === 'rejected') { select.replaceChildren(el('option', { value: '' }, ['NetBox unavailable'])); errorLine.textContent = vlans.reason instanceof Error ? vlans.reason.message : 'Could not load VLANs'; return; }
    if (!vlans.value.ok) { select.replaceChildren(el('option', { value: '' }, ['NetBox unavailable'])); errorLine.textContent = vlans.value.error; return; }
    select.replaceChildren(el('option', { value: '' }, ['Choose a VLAN…']));
    for (const v of vlans.value.vlans) {
      const opt = el('option', { value: String(v.vid) }, [vlanOptionLabel(v)]) as HTMLOptionElement;
      if (!v.allocatable) opt.disabled = true;
      select.append(opt);
    }
    if (vlans.value.vlans.length === 0) { errorLine.textContent = 'NetBox has no IPv4 prefix with a VLAN to allocate from.'; return; }
    select.disabled = false;
    select.focus();
  })();
}
