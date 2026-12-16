import { createDebouncedJsonStore } from './debouncedJsonStore.js';

// Debounced persistence for data/proxmox-lifecycle-jobs.json (container and VM
// power, deprovision and re-address job history).
export function createProxmoxLifecycleStore({ dataDir }) {
  return createDebouncedJsonStore({ dataDir, filename: 'proxmox-lifecycle-jobs.json' });
}
