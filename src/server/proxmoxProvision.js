// The provision job: builds a guest from a preset, links it as a box and starts its
// setup. The preset's kind decides how the guest is built (absent = 'lxc', every preset
// written before VM support): a container is created from an OS template in one call; a
// VM is a full clone of a template VM, configured through cloud-init in one config
// write (`configure`) and grown to the preset's disk. Everything else is shared:
// allocate (vmid, NetBox address) → create → start → discover → link → setup. A VM
// preset with Add to HA ends on one more phase, `ha`: the VM is registered as a plain
// Proxmox HA resource once it is started and linked (addToHa), best effort.
//
// Every check that can be made before PVE creates anything is made in createProvision,
// before a job exists (a 400 at the route): the label/host collision, NetBox for
// auto-static, and for a VM the template's identity (its vmid AND saved name, never
// followed to another guest) and fitness, read from the cluster now, then for an HA
// preset the token's own privilege to add an HA resource. The collision, template and
// token refusals end "— nothing was provisioned". A job that fails later, or is
// found interrupted by a restart, releases its NetBox reservation and destroys nothing
// it could not finish building; for a VM the log names the vmid and node that may exist.
import { randomUUID } from 'node:crypto';
import { isIP } from 'node:net';
import {
  buildCreateParams, qemuBootDisk, qemuHasCloudInit, qemuAgentEnabled,
  buildQemuCloneParams, buildQemuConfigParams, agentIpv4ForMac, macOfNet0, parseNet0, tokenHasRootPrivilege,
} from './proxmoxParams.js';
import { assertProvisionInput, isCidr, GUEST_KINDS } from './proxmoxValidate.js';
import { createNetboxClient } from './netboxApi.js';
import { newestFirst } from './jobOrder.js';
import { pollPveTask, isUpid } from './pveTask.js';

// 'cancelled' has no producer anymore (the never-wired cancel API was removed)
// but stays terminal so legacy persisted jobs reconcile correctly on load.
const TERMINAL = new Set(['done', 'error', 'cancelled', 'interrupted']);

// How long the setup job waits for a freshly provisioned VM to accept an
// authenticated SSH command: a cloud-init first boot takes far longer than a
// container start (setupManager applies it; containers keep its default).
export const VM_READY_TIMEOUT_MS = 180000;

// A node name the cluster reports, before it becomes a URL path segment and the
// box link's node: the rule assertProxmoxLinkInput applies to a stored one.
const NODE_RE = /^[A-Za-z0-9_.-]+$/;

const NOTHING = ' — nothing was provisioned';

// The phases of a VM job from which a half-built VM may exist on PVE.
const VM_LEFT_PHASES = new Set(['create', 'configure', 'start', 'discover', 'link', 'ha']);

// What PVE asks of a token that adds an HA resource (POST /cluster/ha/resources).
const HA_PRIVILEGE = 'Sys.Console';

function templateNet0Readable(config) {
  const net0 = config && typeof config === 'object' && Object.hasOwn(config, 'net0') ? config.net0 : null;
  if (typeof net0 !== 'string') return false;
  try { parseNet0(net0); return true; } catch { return false; }
}

export function createProvisionManager({
  proxmoxStore, boxStore, makeClient, load, save, defaultPublicKey = () => null,
  knownHosts = null,
  netboxStore = null, makeNetboxClient = createNetboxClient,
  startSetup = null,
  now = () => new Date().toISOString(), makeId = randomUUID, sleep = (ms) => new Promise((r) => setTimeout(r, ms)),
  pollMs = 1500, taskTimeoutMs = 600000, leaseTimeoutMs = 60000, maxJobs = 50, maxLogBytes = 65536,
  maxPollFailures = 5, // consecutive taskStatus errors tolerated before the job fails
  agentCheckMs = 30000, // how long a static VM's address check asks the guest agent
}) {
  const jobs = new Map();
  const settles = new Map();

  const orphaned = []; // interrupted jobs holding a NetBox reservation nothing else can reclaim
  // Startup reconciliation: a job still 'running' lost its poller when the process died.
  for (const j of load() || []) {
    // One bad history row must never keep the server from booting: the store
    // validates only Array.isArray, so a `[null]` file parses, is never
    // quarantined, and would throw a TypeError right here — at module top level.
    if (!j || typeof j !== 'object' || typeof j.id !== 'string') continue;
    const wasActive = !TERMINAL.has(j.status);
    if (wasActive) { j.status = 'interrupted'; j.finishedAt = j.finishedAt || now(); }
    // A restart is a failure nobody saw: a VM it may have left is named as one is. A VM
    // already linked as a box (the address check runs in `link` after addBox) is not
    // left behind, so it is never named as one to remove.
    if (wasActive && j.kind === 'qemu' && j.vmid && !j.boxId && VM_LEFT_PHASES.has(j.phase)) noteVmMayExist(j);
    // An HA preset's VM that the restart caught before the add was recorded: the
    // call may or may not have reached PVE, so the operator is told to look. Said
    // when the job was in `ha`, or earlier with a box already linked (a job with
    // no box is covered by the line above: its VM is not known to be complete).
    if (wasActive && j.kind === 'qemu' && j.ha === true && j.haAdded !== true && j.haFailed !== true
      && (j.phase === 'ha' || j.boxId)) {
      appendLog(j, '# interrupted before the VM was confirmed in HA: check it in Proxmox (Datacenter → HA)\n');
    }
    jobs.set(j.id, j);
    // An auto-static job interrupted mid-flight holds a NetBox reservation that
    // nothing else can reclaim: no box was linked, so deprovision will never see
    // it, and no route or view exposes a leaked netboxIpId. A job that DID link a
    // box is left alone — the address belongs to that box now, and its
    // deprovision releases it.
    if (wasActive && j.netboxIpId && !j.boxId) orphaned.push(j);
  }
  persist();
  // Fire-and-forget so a slow or unreachable NetBox cannot delay boot; awaited by
  // _reconciled() in tests.
  const reconciled = orphaned.length
    ? (async () => { for (const j of orphaned) await releaseNetboxIp(j); persist(); })()
    : Promise.resolve();

  function ordered() { return [...jobs.values()].sort(newestFirst); }
  // Terminal-only pruning (the lifecycle manager's rule): active jobs are
  // never dropped — the old blind slice-to-maxJobs on disk could evict a
  // still-running job's record — and the in-memory map no longer grows
  // unboundedly (it used to retain every job ever run, log and all).
  function prune() {
    const terminal = ordered().filter((j) => TERMINAL.has(j.status));
    for (const j of terminal.slice(maxJobs)) { jobs.delete(j.id); settles.delete(j.id); }
  }
  function persist() { prune(); save(ordered()); }
  function summary(j) {
    // A job persisted before VM support has no kind: every one of those is a container's.
    return { id: j.id, kind: j.kind ?? 'lxc', presetName: j.presetName, hostname: j.hostname, vmid: j.vmid, status: j.status, phase: j.phase, createdAt: j.createdAt, finishedAt: j.finishedAt, boxId: j.boxId, needsHost: j.needsHost, haFailed: j.haFailed === true };
  }
  function appendLog(j, text) { if (text) j.log = ((j.log || '') + text).slice(-maxLogBytes); }
  // The one line that names a VM a failed or interrupted job may have left behind.
  function noteVmMayExist(j) { appendLog(j, `# VM vmid ${j.vmid} may exist on node ${j.node}\n`); }

  // Releasing a reservation is best-effort in both callers (a failed run and a
  // job interrupted by a restart), and never allowed to throw: NetBox being
  // unreachable must not fail a job any further, nor keep the server from
  // booting. The id is cleared only on a confirmed release, so a failure leaves
  // it recorded and chaseable rather than silently forgotten.
  async function releaseNetboxIp(j) {
    if (!j.netboxIpId) return;
    try {
      const netbox = makeNetboxClient(await requireNetboxSettings());
      await netbox.releaseIp(j.netboxIpId);
      appendLog(j, `# released NetBox ip ${j.netboxIpId}\n`);
      j.netboxIpId = null;
    } catch (releaseError) {
      appendLog(j, `# could not release NetBox ip ${j.netboxIpId}: ${releaseError.message}\n`);
    }
  }

  async function requireNetboxSettings() {
    if (!netboxStore) throw new Error('auto-static requires the NetBox integration — configure it in Settings (⚙)');
    let settings;
    // A read/decrypt failure (rotated cookieSecret, unreadable file) is a real
    // error — reporting it as "not configured" sends the user to re-configure
    // an integration that is already configured.
    try { settings = await netboxStore.getSettings({ withSecret: true }); }
    catch (e) { throw new Error(`NetBox settings could not be read: ${e?.message || e}`); }
    if (!settings) throw new Error('auto-static requires the NetBox integration — configure it in Settings (⚙)');
    return settings;
  }

  function pollTask(client, node, upid, j) {
    return pollPveTask(client, node, upid, {
      onLog: (text) => { appendLog(j, text); persist(); },
      timeoutMs: taskTimeoutMs, pollMs, sleep, maxPollFailures,
    });
  }

  // The address the linked box WILL carry, when it is knowable before the
  // container exists — static presets only. dhcp discovers a lease (and
  // buildNet0 ignores an ip override there, so the override could never be
  // this container's address) and auto-static allocates from NetBox at run
  // time, so neither can be checked up front. Mirrors run()'s own boxHost
  // choice for the static case.
  function plannedHost(preset, ip) {
    if (preset.net.ipMode !== 'static') return null;
    return String(ip || preset.net.cidr || '').split('/')[0] || null;
  }

  async function discoverIp(client, node, vmid) {
    const deadline = Date.now() + leaseTimeoutMs;
    for (;;) {
      const ifaces = await client.lxcInterfaces(node, vmid).catch(() => []);
      const eth = (ifaces || []).find((i) => i.name === 'eth0' && i.inet);
      if (eth) return String(eth.inet).split('/')[0];
      if (Date.now() > deadline) return null;
      await sleep(pollMs);
    }
  }

  // --- VM presets: a VM is a full clone of a template VM, configured through
  // cloud-init. Everything read here is cluster output: rows and config values
  // pass the allowlisting readers in proxmoxParams.js or are dropped.

  // Template identity and fitness, read at request time, so a template that was
  // removed, renamed, turned back into a VM or never given a cloud-init drive is
  // a 400 and not a failed job. Its node is where the cluster says it is NOW (a
  // template can be moved), so it is never stored in the preset. A message names
  // the preset's own, already validated templateName, never the cluster's.
  async function resolveTemplate(client, preset) {
    const vmid = preset.templateVmid;
    const read = async (fn) => {
      try { return await fn(); }
      catch (e) { throw new Error(`could not read template VM ${vmid}: ${e?.message || e}${NOTHING}`); }
    };
    const rows = await read(() => client.clusterResources());
    // A row whose node could not be a node name is dropped, not repaired.
    const row = (Array.isArray(rows) ? rows : []).find((r) => r && typeof r === 'object'
      && Number(r.vmid) === vmid && typeof r.node === 'string' && NODE_RE.test(r.node));
    if (!row) throw new Error(`template VM ${vmid} was not found on this cluster${NOTHING}`);
    if (row.type !== 'qemu' || row.template !== 1) throw new Error(`guest ${vmid} is not a template VM${NOTHING}`);
    if (row.name !== preset.templateName) throw new Error(`template VM ${vmid} is no longer named "${preset.templateName}"${NOTHING}`);
    const config = await read(() => client.guestConfig('qemu', row.node, vmid));
    if (!qemuHasCloudInit(config)) throw new Error(`template VM ${vmid} has no cloud-init drive${NOTHING}`);
    // A clone copies the template's net0 (with a new MAC), so a template whose
    // net0 is missing or unreadable could only ever fail the job after a full clone.
    if (!templateNet0Readable(config)) throw new Error(`template VM ${vmid} has no network device${NOTHING}`);
    const bootDisk = qemuBootDisk(config);
    if (!bootDisk) throw new Error(`template VM ${vmid} has no readable boot disk${NOTHING}`);
    return { node: row.node, bootDisk };
  }

  // A PVE call that answered a task id is polled on `node`; anything else is done.
  async function pollIfTask(client, node, answer, label, j) {
    if (!isUpid(answer)) return;
    appendLog(j, `# ${label} ${answer}\n`); persist();
    await pollTask(client, node, answer, j);
  }

  // The `create` and `configure` phases of a VM. Answers the clone's config as
  // read before the write (the MAC and the agent flag are the clone's own, and
  // the write changes neither). `vm.cloneAsked` tells the failure path that a
  // half-built VM may now exist.
  async function cloneAndConfigure(j, { client, preset, publicKeys, password }, vm) {
    const params = buildQemuCloneParams(preset, { vmid: j.vmid, hostname: j.hostname, templateNode: j.templateNode });
    const upid = await client.cloneQemu(j.templateNode, preset.templateVmid, params);
    vm.cloneAsked = true;
    appendLog(j, `# clone ${upid}\n`); persist();
    // The clone task runs on the template's node; once it is done the new VM's
    // config lives on the target node, where every later call goes.
    await pollTask(client, j.templateNode, upid, j);

    j.phase = 'configure'; persist();
    const config = await client.guestConfig('qemu', j.node, j.vmid);
    const net0 = config && typeof config === 'object' && Object.hasOwn(config, 'net0') ? config.net0 : null;
    if (typeof net0 !== 'string') throw new Error('cloned VM has no net0');
    // Found by key through the boot order, never by volume name (a UEFI clone's
    // system disk is `…-disk-1`).
    const disk = qemuBootDisk(config);
    if (!disk) throw new Error('cloned VM has no readable boot disk');
    const written = await client.setQemuConfig(j.node, j.vmid,
      buildQemuConfigParams(preset, { net0, ip: j.ip, gateway: j.gateway, publicKeys, password }));
    await pollIfTask(client, j.node, written, 'configure', j);
    if (preset.diskGiB > disk.sizeGiB) {
      const resized = await client.resizeQemuDisk(j.node, j.vmid, { disk: disk.key, size: `${preset.diskGiB}G` });
      await pollIfTask(client, j.node, resized, 'resize', j);
    }
    return config;
  }

  // The clone's IPv4 address as its guest agent reports it for the NIC with the
  // clone's MAC, or null when no usable answer came within timeoutMs. The agent
  // starts a while after the VM does, so a failing call only means "not yet".
  async function agentAddress(client, node, vmid, mac, timeoutMs) {
    if (!mac) return null;
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const data = await client.qemuAgentInterfaces(node, vmid).catch(() => null);
      const address = agentIpv4ForMac(data, mac);
      if (address) return address;
      if (Date.now() > deadline) return null;
      await sleep(pollMs);
    }
  }

  // A static VM whose template brings its NIC up before cloud-init runs keeps a
  // DHCP address and never takes the assigned one (the facts document). This
  // only informs: it never changes the address the box is linked at and never
  // fails the job, and no answer in time is not an error.
  async function checkVmAddress(j, client, mac, assigned) {
    try {
      const seen = await agentAddress(client, j.node, j.vmid, mac, agentCheckMs);
      if (seen && seen !== assigned) {
        appendLog(j, `# WARNING: the VM came up on ${seen}, not the assigned ${assigned}. Its template did not apply the cloud-init network config; see "Preparing a VM template" in the Proxmox guide.\n`);
        persist();
      }
    } catch {}
  }

  // An HA preset's VM becomes a plain HA resource: sid, state and the hostname as
  // its comment, every other setting the cluster's default. It runs last, on a VM
  // that is already started (so this is no HA start, and rebalance-on-start cannot
  // move it under the job) and, when an address was found, already a box. Best
  // effort: a failure is recorded and said, and never fails the job or unlinks
  // the box. The cause is PVE's own words: kept to one bounded line.
  async function addToHa(j, client, preset) {
    j.phase = 'ha'; persist();
    const state = preset.startAfterCreate ? 'started' : 'stopped';
    try {
      await client.addHaResource({ vmid: j.vmid, state, comment: j.hostname });
      j.haAdded = true;
      appendLog(j, `# added to HA as vm:${j.vmid} (${state})\n`);
    } catch (e) {
      j.haFailed = true;
      const cause = String(e?.message || e).replace(/\s+/g, ' ').trim().slice(0, 300);
      appendLog(j, `# WARNING: the VM was not added to HA: ${cause}. Add it in Proxmox (Datacenter → HA).\n`);
    }
    persist();
  }

  async function run(j, { client, preset, host, publicKeys, password }) {
    const vm = { cloneAsked: false };
    try {
      j.phase = 'allocate'; persist();
      if (!j.vmid) j.vmid = Number(await client.nextId());

      if (preset.net.ipMode === 'auto-static') {
        j.phase = 'allocate-ip'; persist();
        const settings = await requireNetboxSettings();
        const netbox = makeNetboxClient(settings);
        const prefix = await netbox.findPrefixByVlan(preset.net.vlan);
        // dns_name: suffix validated at settings save, hostname at request
        // time — the composed value needs no re-validation. Write-once: a
        // later box rename never updates the NetBox record (by design).
        const dnsName = settings.dnsSuffix ? `${j.hostname}.${settings.dnsSuffix}` : j.hostname;
        const res = await netbox.allocateIp(prefix, { status: 'active', description: `tmuxifier: ${j.hostname}`, dns_name: dnsName });
        j.netboxIpId = res.id;
        if (!isCidr(res.address)) throw new Error('NetBox returned an unusable address: ' + res.address);
        j.ip = res.address;
        j.gateway = res.gateway;
        appendLog(j, `# allocated ${res.address} from ${prefix.prefix} (gw ${res.gateway}, NetBox ip ${res.id})\n`);
        persist();
      }

      j.phase = 'create'; persist();
      let cloneConfig = null;
      if (j.kind === 'qemu') {
        cloneConfig = await cloneAndConfigure(j, { client, preset, publicKeys, password }, vm);
      } else {
        const params = buildCreateParams(preset, { vmid: j.vmid, hostname: j.hostname, ip: j.ip, gateway: j.gateway, publicKeys, password });
        const upid = await client.createLxc(j.node, params);
        appendLog(j, `# create ${upid}\n`); persist();
        await pollTask(client, j.node, upid, j);
      }
      const mac = cloneConfig ? macOfNet0('qemu', cloneConfig.net0) : null;

      if (preset.startAfterCreate) {
        j.phase = 'start'; persist();
        const sup = await client.startGuest(j.kind, j.node, j.vmid);
        appendLog(j, `# start ${sup}\n`); persist();
        await pollTask(client, j.node, sup, j);
      }

      j.phase = 'discover'; persist();
      let boxHost = null;
      // An explicitly-known address (allocated or preset-static) wins. dhcp
      // always lease-discovers: an ip override is never applied to net0 for
      // dhcp presets (buildNet0 ignores it there), so the override could
      // never actually be this container's address.
      if (j.ip && preset.net.ipMode !== 'dhcp') boxHost = String(j.ip).split('/')[0];
      else if (preset.net.ipMode === 'static') boxHost = String(preset.net.cidr).split('/')[0];
      else if (preset.startAfterCreate) {
        boxHost = j.kind === 'qemu'
          ? await agentAddress(client, j.node, j.vmid, mac, leaseTimeoutMs)
          : await discoverIp(client, j.node, j.vmid);
      }
      if (boxHost) {
        j.phase = 'link'; persist();
        // Tmuxifier just created this guest at boxHost — any known_hosts entry
        // for that address is by definition stale (NetBox-recycled IP).
        // Best-effort; provisioned boxes use the default port 22. Only forget
        // when boxHost is a real IP: the allocated/static sources are already
        // validated (isCidr), but a dhcp-discovered address comes straight
        // from the PVE lxcInterfaces API and isn't otherwise validated until
        // addBox's assertBoxSafe runs below — a compromised/misbehaving PVE
        // endpoint must not be able to pick an arbitrary known_hosts entry
        // to remove. Nor may an address that already belongs to another box
        // (a discovered one can): that box's key would be forgotten for a link
        // addBox is about to refuse. addBox stays the authority on the conflict.
        if (knownHosts && isIP(boxHost) && !(await boxStore.uniquenessConflict({ label: j.hostname, host: boxHost }))) {
          try { await knownHosts.forget(boxHost, 22); } catch {}
        }
        const bd = preset.boxDefaults || {};
        const box = await boxStore.addBox({
          label: j.hostname, host: boxHost, user: bd.user || 'root',
          sessionName: bd.sessionName || 'web', tags: (j.tags && j.tags.length) ? j.tags : (bd.tags || []),
          source: 'proxmox',
          proxmox: { hostId: host.id, node: j.node, vmid: j.vmid, kind: j.kind, endpoint: host.endpoint, ...(j.netboxIpId ? { netboxIpId: j.netboxIpId } : {}) },
        }, { trustedProxmox: true });
        j.boxId = box.id;
        if (startSetup && j.setupOptions) {
          // Server-side, durable setup: survives the browser closing during
          // either phase. waitForSsh: the container was just started, so sshd
          // may not accept the injected key yet. A VM's cloud-init first boot
          // takes far longer, so it gets a longer wait.
          const ready = j.kind === 'qemu' ? { waitForSsh: true, readyTimeoutMs: VM_READY_TIMEOUT_MS } : { waitForSsh: true };
          try { startSetup(box, j.setupOptions, ready); } catch {}
        }
        // Before the address check, whose wait (up to agentCheckMs) must not stand
        // between a linked box and its HA registration.
        if (j.ha === true) await addToHa(j, client, preset);
        // A static or auto-static VM: did it take the address it was given? Only
        // a started VM whose own config enables the agent can say. Asked once the
        // box is linked and its setup started, so the agent's answer (up to
        // agentCheckMs) holds up neither.
        if (j.kind === 'qemu' && preset.net.ipMode !== 'dhcp' && preset.startAfterCreate && qemuAgentEnabled(cloneConfig)) {
          await checkVmAddress(j, client, mac, boxHost);
        }
      } else {
        j.needsHost = true;
        // A VM whose address was not found still exists on the cluster.
        if (j.ha === true) await addToHa(j, client, preset);
      }
      j.phase = 'done'; j.status = 'done'; j.finishedAt = now(); persist();
    } catch (e) {
      // The reservation must not leak when the container never materialized.
      // (Documented trade-off: a create-then-start failure releases the address
      // even though a half-built container may exist.) Tmuxifier destroys
      // nothing it could not finish building; for a VM the log names it.
      if (vm.cloneAsked) noteVmMayExist(j);
      await releaseNetboxIp(j);
      j.status = 'error';
      j.error = e.message;
      j.finishedAt = now();
      persist();
    }
  }

  return {
    async createProvision({ presetId, hostname, vmid, ip, tags, setupOptions = null }) {
      assertProvisionInput({ hostname, vmid, ip, tags });
      const preset = await proxmoxStore.getPreset(presetId);
      if (!preset) throw new Error('preset not found');
      // A preset stored before VM support has no kind: it is a container preset.
      const kind = preset.kind ?? 'lxc';
      if (!GUEST_KINDS.includes(kind)) throw new Error(`invalid preset kind: ${JSON.stringify(preset.kind)}`);
      // Fail fast, and here it is load-bearing rather than merely tidy: the
      // hostname becomes the box's label and only addBox — in the link phase,
      // long after Proxmox has built the container — enforces uniqueness, so a
      // duplicate used to be discovered by a failed job standing next to an
      // orphaned guest the user then had to clean up by hand.
      const conflict = await boxStore.uniquenessConflict({ label: hostname, host: plannedHost(preset, ip) });
      if (conflict) throw new Error(`${conflict} — nothing was provisioned`);
      // Fail fast: reject at request time (HTTP 400, no job record) instead of
      // erroring later in the allocate-ip phase of a job that already exists.
      if (preset.net.ipMode === 'auto-static') await requireNetboxSettings();
      const host = await proxmoxStore.getHost(preset.hostId, { withSecret: true });
      if (!host) throw new Error('host not found');
      let node = null;
      if (kind === 'lxc') {
        node = preset.node || host.defaultNode;
        if (!node) throw new Error('preset has no node and host has no defaultNode');
      }
      // Inject the host's default key plus every stored key (no longer preset-scoped).
      const additional = (await proxmoxStore.listKeys({ withSecret: true })).map((k) => k.publicKey);
      const publicKeys = [await defaultPublicKey(), ...additional].filter(Boolean);
      const password = await proxmoxStore.getRootPassword({ withSecret: true });
      const client = makeClient(host);
      let templateNode = null;
      if (kind === 'qemu') {
        const template = await resolveTemplate(client, preset);
        // Growing a disk is possible, shrinking one is not.
        if (preset.diskGiB < template.bootDisk.sizeGiB) {
          throw new Error(`preset disk ${preset.diskGiB} GiB is smaller than the template's ${template.bootDisk.sizeGiB} GiB${NOTHING}`);
        }
        // An HA preset needs a token that may add an HA resource. Found out here,
        // before anything is built, not after the VM is cloned, started and linked.
        if (preset.ha === true) {
          let permissions;
          try { permissions = await client.tokenPermissions('/'); }
          catch (e) { throw new Error(`could not read the API token's permissions: ${e?.message || e}${NOTHING}`); }
          if (!tokenHasRootPrivilege(permissions, HA_PRIVILEGE)) {
            throw new Error(`this preset adds the VM to HA, which needs ${HA_PRIVILEGE} on / for the API token${NOTHING}`);
          }
        }
        templateNode = template.node;
        // A VM lands on the preset's node, else beside its template; never on
        // host.defaultNode, which may not see the template's storage.
        node = preset.node || templateNode;
      }
      const j = {
        id: makeId(), kind, presetId, presetName: preset.name, hostId: host.id, node,
        ...(kind === 'qemu' ? { templateNode } : {}),
        // Only a VM preset whose ha is exactly true: a stored record is not trusted
        // to be what the validator would have written.
        ...(kind === 'qemu' && preset.ha === true ? { ha: true, haAdded: false, haFailed: false } : {}),
        hostname, vmid: vmid ? Number(vmid) : null,
        tags: Array.isArray(tags) ? tags : null,
        ip: preset.net.ipMode === 'auto-static' ? null : (ip || (preset.net.ipMode === 'static' ? preset.net.cidr : null)),
        netboxIpId: null,
        gateway: null,
        status: 'running', phase: 'allocate', log: '', boxId: null, needsHost: false, error: null,
        setupOptions: setupOptions || null,
        createdAt: now(), finishedAt: null,
      };
      jobs.set(j.id, j);
      persist();
      const p = run(j, { client, preset, host, publicKeys, password }).finally(() => {});
      settles.set(j.id, p);
      return summary(j);
    },
    getProvision(id) { return jobs.get(id); },
    listProvisions() { return ordered().map(summary); },
    _settled(id) { return settles.get(id) || Promise.resolve(); },
    _reconciled() { return reconciled; },
  };
}
