import type { PveBoxLink, SetupOptions } from './api';

export interface PveHost {
  id: string; name: string; endpoint: string; tokenId: string; hasToken: boolean;
  verifyMode: 'pin' | 'ca' | 'insecure'; fingerprint256: string | null; defaultNode: string | null; createdAt: string;
}
export interface PveKey { id: string; name: string; hasKey: boolean; createdAt: string; }
export interface PvePresetNet { bridge: string; vlan: number | null; ipMode: 'dhcp' | 'static' | 'auto-static'; cidr: string | null; gateway: string | null; }
export interface PveMount { id: string; storage: string; sizeGiB: number; path: string; backup: boolean; }
// Fields every preset carries, whichever kind it provisions.
interface PvePresetCommon {
  id: string; name: string; hostId: string; node: string | null;
  diskGiB: number; cores: number; memoryMiB: number;
  net: PvePresetNet; dns: { nameserver: string | null; searchdomain: string | null };
  onboot: boolean; startAfterCreate: boolean;
  boxDefaults: { user: string; sessionName: string; tags: string[] }; createdAt: string;
}
export interface PveLxcPreset extends PvePresetCommon {
  kind: 'lxc'; template: string; storage: string; swapMiB: number; unprivileged: boolean;
  features: Record<string, boolean>; mounts: PveMount[];
}
// A VM preset clones a template VM: it names the template, not an OS image, and
// `storage: null` keeps the clone on the template's own storage.
// `ha` (Add to HA): a VM provisioned from the preset is registered as a Proxmox HA
// resource. A preset saved before the field has none, which reads as off.
export interface PveQemuPreset extends PvePresetCommon {
  kind: 'qemu'; templateVmid: number; templateName: string; storage: string | null; ha?: boolean;
}
export type PvePreset = PveLxcPreset | PveQemuPreset;
export interface PveVmTemplate { vmid: number; name: string; node: string; }
// What GET .../vm-templates/:vmid reports about one template; the preset form's notes read it.
export interface PveVmTemplateFacts extends PveVmTemplate {
  cpu: string | null; cloudInit: boolean; agent: boolean;
  bootDisk: { key: string; storage: string; sizeGiB: number; shared: boolean } | null;
}
export interface InspectResult { reachable: boolean; fingerprint256: string | null; subject: string; issuer: string; validTo: string | null; caValid: boolean; error?: string; }
export type ProvisionStatus = 'running' | 'done' | 'error' | 'cancelled' | 'interrupted';
export type ProvisionPhase = 'allocate' | 'allocate-ip' | 'create' | 'configure' | 'start' | 'discover' | 'link' | 'ha' | 'done';
export interface ProvisionSummary { id: string; kind: PveGuestKind; presetName: string; hostname: string; vmid: number | null; status: ProvisionStatus; phase: ProvisionPhase; createdAt: string; finishedAt: string | null; boxId: string | null; needsHost: boolean; haFailed?: boolean; }
export interface ProvisionJob extends ProvisionSummary { log: string; error: string | null; }
export interface StorageGroups { rootdir: { storage: string }[]; vztmpl: { storage: string }[]; images: { storage: string; shared?: number }[]; }

export type PveGuestKind = 'lxc' | 'qemu';
// 'mismatch': the vmid's observed type disagrees with the stored link — a
// different guest wearing the same number. No lifecycle action is offered.
export type PveGuestState = 'running' | 'stopped' | 'missing' | 'unknown' | 'mismatch';
export type LifecycleAction = 'start' | 'shutdown' | 'stop' | 'reboot' | 'deprovision' | 'readdress';
export type LifecycleStatus = 'running' | 'done' | 'error' | 'interrupted';
export interface PveLinkedGuest { boxId: string; boxLabel: string; hostId: string; hostName: string | null; node: string; vmid: number; kind: PveGuestKind; containerName: string | null; state: PveGuestState; fetchedAt: number; error: string | null; activeJob: LifecycleJobSummary | null; template: boolean; }
// GET /api/boxes/:id/proxmox: the stored link after the server followed the
// guest, and the cluster's reading of it. `link` is null only when the box was
// unlinked while the read ran.
export interface PveBoxGuest { link: PveBoxLink | null; guest: Omit<PveLinkedGuest, 'activeJob'>; }
export interface PveNodeGuest { hostId: string; node: string; kind: PveGuestKind; vmid: number; name: string; state: PveGuestState; linkedBoxId: string | null; template: boolean; }
// A linked guest's live network as GET /api/boxes/:id/proxmox/net reports it —
// the truth about which VLAN/address it is on. A container's comes from its
// `net0`; a VM's from its `net0` plus its cloud-init `ipconfig0`. `ip` is null
// for dhcp.
export interface PveGuestNet { hostname: string | null; bridge: string | null; vlan: number | null; ip: string | null; gateway: string | null; }
export interface PveClusterNode {
  hostId: string; hostName: string | null; node: string | null;
  status: 'online' | 'offline' | 'unknown' | 'error';
  cpuPct: number | null; memPct: number | null; diskPct: number | null;
  uptimeSec: number | null; error: string | null;
}
export interface LifecycleJobSummary { id: string; action: LifecycleAction; boxId: string; boxLabel: string; hostId: string; hostName: string; node: string; vmid: number; kind: PveGuestKind; status: LifecycleStatus; phase: string; error: string | null; createdAt: string; finishedAt: string | null; }
export interface LifecycleJob extends LifecycleJobSummary { log: string; }

import { jsonFetch as jr, jsonBody as json } from './http';

const post = (value: unknown) => json('POST', value);

export const pve = {
  hosts() { return jr<PveHost[]>('/api/proxmox/hosts'); },
  inspect(endpoint: string) { return jr<InspectResult>('/api/proxmox/inspect', post({ endpoint })); },
  addHost(spec: Partial<PveHost> & { tokenSecret: string }) { return jr<PveHost>('/api/proxmox/hosts', post(spec)); },
  removeHost(id: string) { return jr(`/api/proxmox/hosts/${id}`, { method: 'DELETE' }); },
  testHost(id: string) { return jr<{ ok: boolean; version?: unknown }>(`/api/proxmox/hosts/${id}/test`, { method: 'POST' }); },
  nodes(id: string) { return jr<{ node: string }[]>(`/api/proxmox/hosts/${id}/nodes`); },
  storage(id: string, node: string) { return jr<StorageGroups>(`/api/proxmox/hosts/${id}/nodes/${node}/storage`); },
  templates(id: string, node: string, storage: string) { return jr<{ volid: string }[]>(`/api/proxmox/hosts/${id}/nodes/${node}/templates?storage=${encodeURIComponent(storage)}`); },
  bridges(id: string, node: string) { return jr<{ iface: string }[]>(`/api/proxmox/hosts/${id}/nodes/${node}/bridges`); },
  vmTemplates(id: string) { return jr<PveVmTemplate[]>(`/api/proxmox/hosts/${id}/vm-templates`); },
  vmTemplateFacts(id: string, vmid: number) { return jr<PveVmTemplateFacts>(`/api/proxmox/hosts/${id}/vm-templates/${vmid}`); },
  keys() { return jr<PveKey[]>('/api/proxmox/keys'); },
  addKey(spec: { name: string; publicKey: string }) { return jr<PveKey>('/api/proxmox/keys', post(spec)); },
  removeKey(id: string) { return jr(`/api/proxmox/keys/${id}`, { method: 'DELETE' }); },
  defaultKey() { return jr<{ publicKey: string | null }>('/api/proxmox/default-key'); },
  rootPasswordStatus() { return jr<{ set: boolean }>('/api/proxmox/root-password'); },
  setRootPassword(password: string) { return jr<{ set: boolean }>('/api/proxmox/root-password', json('PUT', { password })); },
  clearRootPassword() { return jr<{ set: boolean }>('/api/proxmox/root-password', { method: 'DELETE' }); },
  presets() { return jr<PvePreset[]>('/api/proxmox/presets'); },
  addPreset(spec: unknown) { return jr<PvePreset>('/api/proxmox/presets', post(spec)); },
  updatePreset(id: string, spec: unknown) { return jr<PvePreset>(`/api/proxmox/presets/${id}`, json('PUT', spec)); },
  removePreset(id: string) { return jr(`/api/proxmox/presets/${id}`, { method: 'DELETE' }); },
  createProvision(spec: { presetId: string; hostname: string; vmid?: number; ip?: string; tags?: string[]; setupOptions?: SetupOptions }) { return jr<ProvisionSummary>('/api/proxmox/provisions', post(spec)); },
  provisions() { return jr<ProvisionSummary[]>('/api/proxmox/provisions'); },
  provision(id: string) { return jr<ProvisionJob>(`/api/proxmox/provisions/${id}?t=${Date.now()}`); },
  linkedGuests() { return jr<PveLinkedGuest[]>('/api/proxmox/guests'); },
  clusterNodes() { return jr<PveClusterNode[]>('/api/proxmox/nodes'); },
  nodeGuests(hostId: string, node: string) { return jr<PveNodeGuest[]>(`/api/proxmox/hosts/${hostId}/nodes/${encodeURIComponent(node)}/guests`); },
  boxGuest(boxId: string) { return jr<PveBoxGuest>(`/api/boxes/${boxId}/proxmox`); },
  guestNet(boxId: string) { return jr<PveGuestNet>(`/api/boxes/${boxId}/proxmox/net`); },
  createLifecycleJob(spec: { boxId: string; action: LifecycleAction; confirmName?: string; vlan?: number; expectState?: 'running' | 'stopped' }) { return jr<LifecycleJobSummary>('/api/proxmox/lifecycle-jobs', post(spec)); },
  lifecycleJobs() { return jr<LifecycleJobSummary[]>('/api/proxmox/lifecycle-jobs'); },
  lifecycleJob(id: string) { return jr<LifecycleJob>(`/api/proxmox/lifecycle-jobs/${id}?t=${Date.now()}`); },
};
