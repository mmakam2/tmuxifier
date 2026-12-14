import { randomUUID } from 'node:crypto';
import { isIP } from 'node:net';
import { createNetboxClient } from './netboxApi.js';
import { newestFirst } from './jobOrder.js';
import { pollPveTask, isUpid } from './pveTask.js';
import {
  parseNet0, describeNet0, buildNet0Readdress, fingerprintComplete,
  describeQemuNet, qemuHasCloudInit, rewriteQemuNet0, rewriteIpconfig0, QEMU_NO_CLOUDINIT,
  qemuAgentEnabled, macOfNet0, agentIpv4sForMac,
} from './proxmoxParams.js';
import { isCidr, isIp, isDnsLabel } from './proxmoxValidate.js';

const ACTIONS = new Set(['start', 'shutdown', 'stop', 'reboot', 'deprovision', 'readdress']);
const TERMINAL = new Set(['done', 'error', 'interrupted']);
const REQUIRED = { start: 'stopped', shutdown: 'running', stop: 'running', reboot: 'running' };
const jobKind = (link) => (link && link.kind === 'qemu' ? 'qemu' : 'lxc');
const targetKey = (link) => `${link.hostId}\u0000${link.node}\u0000${Number(link.vmid)}`;
const serviceError = (statusCode, message) => Object.assign(new Error(message), { statusCode });
// The only client-supplied value this action sends anywhere: a NetBox filter
// and, via buildNet0Readdress, a PVE `tag=`. Integers only — a numeric string
// from a hand-built request is refused rather than coerced.
const parseVlan = (value) => {
  if (!Number.isInteger(value) || value < 1 || value > 4094) throw serviceError(400, 'vlan must be an integer 1..4094');
  return value;
};
// The state the Re-address dialog chose its text from (a VM's says whether it
// restarts). Only ever compared with PVE's answer; it reaches neither PVE nor
// NetBox.
const EXPECT_STATES = new Set(['running', 'stopped']);
const parseExpectState = (value) => {
  if (!EXPECT_STATES.has(value)) throw serviceError(400, 'expectState must be running or stopped');
  return value;
};
const NETBOX_REQUIRED = 'readdress requires the NetBox integration — configure it in Settings (⚙)';
// Readdress phases at which the guest still holds its old address and nothing
// was written to PVE (a VM that would not shut down included): the fresh
// allocation is used by nothing, so a failure releases it and so does the boot
// reconcile. `apply` is not here: a job interrupted mid-write may have left the
// new config on PVE, so only run()'s catch, on a write that failed, releases there.
const ORPHAN_PHASES = new Set(['allocate-ip', 'shutdown']);
// The one answer that proves PVE refused a VM's config write: an HTTP error
// status the client attached (proxmoxApi.js call()). 590 and up are the
// pseudo-statuses pveproxy passes on when it could not complete the request to
// the node, so they prove nothing, and neither does a throw with no status.
const pveRefused = (error) => Number.isInteger(error?.pveStatus) && error.pveStatus >= 400 && error.pveStatus < 590;
// A VM config write that was neither refused nor confirmed: PVE never answered
// it, or ran it as a task the poll lost. It may yet land, so run()'s catch
// keeps the allocation without a read-back (one made while PVE is still inside
// the write would see the old config). The message is the cause's own.
const unconfirmedWrite = (error) => Object.assign(new Error(error?.message || String(error), { cause: error }), { writeUnconfirmed: true });

export function createProxmoxLifecycleManager({
  boxStore, proxmoxStore, inventory, makeClient, removeLinkedBox, knownHosts = null,
  netboxStore = null, makeNetboxClient = createNetboxClient,
  // Refuses a readdress while a setup job streams over the SSH master the job
  // is about to sever. Wired in index.js to setupManager.currentForBox.
  setupRunning = () => false,
  // Fired once the box points at its new address: index.js exits the old
  // ControlMaster, closes the box's terminal group so viewers reconnect at the
  // new host, and resets the status backoff. Best-effort: awaited, but never
  // allowed to fail the job (see runReaddress).
  onReaddress = null,
  load = () => [], save = () => {}, now = () => new Date().toISOString(), makeId = randomUUID,
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)), pollMs = 1500,
  taskTimeoutMs = 600_000, shutdownTimeoutMs = taskTimeoutMs, maxPollFailures = 5,
  deprovisionGraceSec = 120,
  maxJobs = 50, maxLogBytes = 65_536,
  // Fired once PVE confirms a container is running again, so the status layer
  // can start looking for it instead of waiting out its own poll interval.
  // Best-effort and fire-and-forget: see runRoutine.
  onContainerUp = null,
  // How long a readdress of a running VM asks the guest agent, after the
  // start, whether the VM came up at its new address (measured: 13-16 s after
  // the start request). No answer in time is not a failure: see confirmMove.
  agentConfirmMs = 90000,
}) {
  const jobs = new Map();
  const settles = new Map();
  const orphaned = []; // readdress jobs interrupted at allocate-ip or shutdown: a reservation nothing else can reclaim
  const chaseable = []; // readdress jobs interrupted at apply or later: PVE may or may not have written the config
  for (const job of load() || []) {
    // One bad history row must never keep the server from booting: the store
    // validates only Array.isArray, so a `[null]` file parses, is never
    // quarantined, and would throw a TypeError right here — at module top level.
    if (!job || typeof job !== 'object' || typeof job.id !== 'string') continue;
    // Every job in an existing history file acted on a container, so this states
    // a fact rather than guessing. Loaded jobs are forced terminal, so it is
    // only ever read for display.
    job.kind = jobKind(job);
    if (!TERMINAL.has(job.status)) {
      job.status = 'interrupted';
      job.finishedAt = job.finishedAt || now();
      if (job.action === 'readdress' && job.netboxIpId) (ORPHAN_PHASES.has(job.phase) ? orphaned : chaseable).push(job);
    }
    jobs.set(job.id, job);
  }
  const ordered = () => [...jobs.values()].sort(newestFirst);
  const prune = () => {
    const terminal = ordered().filter((job) => TERMINAL.has(job.status));
    // Drop the settles entry with the job, or the promise map grows for the
    // life of the process (one entry per job ever created).
    for (const job of terminal.slice(maxJobs)) { jobs.delete(job.id); settles.delete(job.id); }
  };
  const persist = () => { prune(); save(ordered()); };
  const appendLog = (job, text) => { if (text) job.log = `${job.log}${text}`.slice(-maxLogBytes); };
  const summary = (job) => ({ id: job.id, action: job.action, boxId: job.boxId, boxLabel: job.boxLabel, hostId: job.hostId, hostName: job.hostName, node: job.node, vmid: job.vmid, kind: job.kind, status: job.status, phase: job.phase, error: job.error, createdAt: job.createdAt, finishedAt: job.finishedAt });
  const assertTargetIdle = (key) => { if ([...jobs.values()].some((job) => job.status === 'running' && targetKey(job) === key)) throw serviceError(409, 'guest already has an active lifecycle job'); };
  persist();

  function pollTask(client, job, upid) {
    return pollPveTask(client, job.node, upid, {
      onLog: (text) => { appendLog(job, text); persist(); },
      timeoutMs: taskTimeoutMs, pollMs, sleep, maxPollFailures,
    });
  }

  async function resolveTarget(job) {
    const box = await boxStore.getBox(job.boxId);
    if (!box || !box.proxmox || targetKey(box.proxmox) !== targetKey(job) || jobKind(box.proxmox) !== job.kind) {
      throw new Error('box Proxmox link changed before lifecycle action');
    }
    const host = await proxmoxStore.getHost(job.hostId, { withSecret: true });
    if (!host) throw new Error('Proxmox host profile is unavailable');
    return { box, client: makeClient(host) };
  }

  async function waitForState(job, expected, timeoutMs = taskTimeoutMs) {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const { box } = await resolveTarget(job);
      const record = await inventory.refreshBox(box);
      if (record.state === expected) return record;
      if (record.state === 'unknown') throw new Error(record.error || 'Proxmox state unavailable');
      if (Date.now() > deadline) throw new Error(`timed out waiting for ${expected}`);
      await sleep(pollMs);
    }
  }

  async function runRoutine(job) {
    const { box, client } = await resolveTarget(job);
    const current = await inventory.refreshBox(box);
    if (current.state === 'unknown') throw new Error(current.error || 'Proxmox state unavailable');
    if (current.state === 'mismatch') throw new Error(current.error || 'proxmox guest kind mismatch');
    if (current.state !== REQUIRED[job.action]) throw new Error(`${job.action} requires ${REQUIRED[job.action]}`);
    job.phase = 'request'; persist();
    const method = `${job.action}Guest`;
    const upid = await client[method](job.kind, job.node, job.vmid);
    appendLog(job, `# ${job.action} ${upid}\n`); persist();
    await pollTask(client, job, upid);
    job.phase = 'verify'; persist();
    const backUp = job.action === 'start' || job.action === 'reboot';
    const expected = backUp ? 'running' : 'stopped';
    await waitForState(job, expected);
    // PVE says running, but sshd is still coming up — the box will not answer a
    // probe for tens of seconds yet. Hand the box off to the status layer so it
    // can watch for the box itself rather than leaving the UI to discover it on
    // the next scheduled sweep. Never awaited and never allowed to throw: this
    // is a freshness optimisation, and the lifecycle action already succeeded.
    if (backUp && onContainerUp) {
      try { Promise.resolve(onContainerUp(job.boxId)).catch(() => {}); } catch { /* best-effort */ }
    }
  }

  // The re-address preflight and its allocation both need decrypted settings
  // and both must fail as a 400 the route can render, not a bare throw.
  async function requireNetboxSettings() {
    if (!netboxStore) throw serviceError(400, NETBOX_REQUIRED);
    let settings;
    try { settings = await netboxStore.getSettings({ withSecret: true }); }
    catch (e) { throw serviceError(400, `NetBox settings could not be read: ${e?.message || e}`); }
    if (!settings) throw serviceError(400, NETBOX_REQUIRED);
    return settings;
  }

  // Best-effort IPAM cleanup shared by deprovision and readdress: release an
  // allocation by its stamped id, then delete every record matching an
  // address so a manually created NetBox record doesn't outlive what used it.
  // A NetBox failure must never fail a job whose container is already gone or
  // already moved — log it and let the rest finish.
  async function releaseNetboxRecords(job, { ipId, hostIp, keepId = null }) {
    if ((!ipId && !hostIp) || !netboxStore) return;
    let settings = null;
    let readError = null;
    try { settings = await netboxStore.getSettings({ withSecret: true }); } catch (e) { readError = e?.message || String(e); }
    if (!settings) {
      // Distinguish "never configured" from a real read/decrypt failure — the
      // latter means an allocated IP was NOT released for a fixable reason.
      const why = readError ? `settings could not be read: ${readError}` : 'NetBox integration not configured';
      if (ipId) { appendLog(job, `# could not release NetBox ip ${ipId}: ${why}\n`); persist(); }
      return;
    }
    const client = makeNetboxClient(settings);
    if (ipId) {
      try {
        await client.releaseIp(ipId);
        appendLog(job, `# released NetBox ip ${ipId}\n`); persist();
      } catch (error) {
        appendLog(job, `# could not release NetBox ip ${ipId}: ${error.message}\n`); persist();
      }
    }
    if (!hostIp) return;
    let matches;
    try {
      matches = await client.findIpsByAddress(hostIp);
    } catch (error) {
      appendLog(job, `# could not look up NetBox ip records for ${hostIp}: ${error.message}\n`); persist();
      return;
    }
    if (!matches.length) {
      if (!ipId) { appendLog(job, `# no NetBox ip record matches ${hostIp}\n`); persist(); }
      return;
    }
    for (const rec of matches) {
      if (keepId != null && rec.id === keepId) {
        appendLog(job, `# kept NetBox ip ${rec.id} (${rec.address}) — this job's own allocation\n`); persist();
        continue;
      }
      try {
        await client.releaseIp(rec.id);
        appendLog(job, `# released NetBox ip ${rec.id} (${rec.address})\n`); persist();
      } catch (error) {
        appendLog(job, `# could not release NetBox ip ${rec.id} (${rec.address}): ${error.message}\n`); persist();
      }
    }
  }
  // Deprovision's view of the same routine: the box's stamped id and its host.
  const releaseNetboxIp = (job, box) => releaseNetboxRecords(job, {
    ipId: box?.proxmox?.netboxIpId,
    hostIp: isIP(String(box?.host || '')) ? box.host : null,
  });

  // A readdress reservation the container never moved onto — a failed run, or
  // a job interrupted at allocate-ip. Best-effort and logged; the id is
  // cleared only on a confirmed release, so a failure leaves it recorded and
  // chaseable rather than silently forgotten.
  async function releaseFreshAllocation(job) {
    if (!job.netboxIpId) return;
    try {
      const netbox = makeNetboxClient(await requireNetboxSettings());
      await netbox.releaseIp(job.netboxIpId);
      appendLog(job, `# released NetBox ip ${job.netboxIpId} (unused allocation)\n`);
      job.netboxIpId = null;
    } catch (error) {
      appendLog(job, `# could not release NetBox ip ${job.netboxIpId}: ${error.message}\n`);
    }
  }

  // A box whose guest reads `missing` may only have been moved to another
  // cluster by PDM (spec 2026-10-05). Until the status poll re-links it, that
  // guest is alive elsewhere on the same address, and this path's cleanup would
  // release its NetBox record and forget its host key. A link without a
  // fingerprint was never followable and keeps the old behaviour.
  // Precedence: one match, several matches, a fingerprint twin, an unreadable
  // cluster, a locked same-name guest — anything inconclusive refuses.
  async function movedElsewhere(box) {
    if (!fingerprintComplete(box.proxmox && box.proxmox.fp)) return null;
    const { found = [], unreachable = [], locked = [], twins = [] } = await inventory.findFollowCandidates(box);
    if (found.length === 1) {
      return `guest found on ${found[0].hostName || found[0].hostId} as vmid ${found[0].vmid} — Tmuxifier will re-link it on the next poll`;
    }
    if (found.length > 1) return `${found.length} guests match this box's fingerprint — re-link it with Edit link`;
    if (twins.length) return `box ${twins[0]} carries the same fingerprint — re-link or remove one of them first`;
    if (unreachable.length) {
      return `cannot rule out that this guest moved: ${unreachable.join(', ')} unreachable — retry, or remove the box instead`;
    }
    if (locked.length) {
      return `guest may be mid-migration: ${locked[0].hostName || locked[0].hostId} vmid ${locked[0].vmid} is locked — retry shortly, or remove the box instead`;
    }
    return null;
  }

  async function runDeprovision(job) {
    const { box, client } = await resolveTarget(job);
    let current = await inventory.refreshBox(box);
    if (current.state === 'unknown') throw new Error(current.error || 'Proxmox state unavailable');
    if (current.state === 'mismatch') throw new Error(current.error || 'proxmox guest kind mismatch');
    if (current.state === 'missing') {
      // Re-checked here, not only in createJob: the migration can land
      // between the job being created and it running.
      const moved = await movedElsewhere(box);
      if (moved) throw new Error(moved);
      job.phase = 'unlink'; persist();
      // The container is verifiably gone — its host key is dead by definition.
      // Best-effort: a failure here must never fail the deprovision.
      if (knownHosts) { try { await knownHosts.forget(box.host, box.port); } catch { /* best-effort */ } }
      await releaseNetboxIp(job, box);
      await removeLinkedBox(job.boxId);
      return;
    }
    if (current.state === 'running') {
      job.phase = 'shutdown'; persist();
      // forceStop + timeout make PVE escalate server-side once the grace expires:
      // one task rather than a poll loop plus a second request, and no window in
      // which we and PVE disagree about what is running. The guest's disk is
      // about to be purged, so a clean unmount is moot.
      const shutdown = await client.shutdownGuest(job.kind, job.node, job.vmid, { forceStop: true, timeout: deprovisionGraceSec });
      appendLog(job, `# shutdown ${shutdown}\n`); persist();
      await pollTask(client, job, shutdown);
      current = await waitForState(job, 'stopped', shutdownTimeoutMs);
    }
    if (current.state !== 'stopped') throw new Error(`deprovision requires stopped, got ${current.state}`);
    job.phase = 'destroy'; persist();
    const destroy = await client.destroyGuest(job.kind, job.node, job.vmid);
    appendLog(job, `# destroy ${destroy}\n`); persist();
    await pollTask(client, job, destroy);
    job.phase = 'verify'; persist();
    await waitForState(job, 'missing', taskTimeoutMs);
    job.phase = 'unlink'; persist();
    // The container is verifiably gone — its host key is dead by definition.
    // Best-effort: a failure here must never fail the deprovision.
    if (knownHosts) { try { await knownHosts.forget(box.host, box.port); } catch { /* best-effort */ } }
    await releaseNetboxIp(job, box);
    await removeLinkedBox(job.boxId);
  }

  // What readdress's inspect reads from each kind's config: the guest's IPv4
  // view, its name, the "before" log text, and the one config write that moves
  // it (answering the "applied" log text). A container's net0 carries its own
  // address. A VM's net0 is only its interface (bridge, tag); its address is
  // cloud-init's ipconfig0, which reaches the guest only through a cloud-init
  // drive — without one the write would change PVE and leave the guest where
  // it was, so inspect refuses before anything is allocated.
  function inspectContainer(config) {
    if (!config || typeof config.net0 !== 'string') throw new Error('container has no net0 interface');
    const pairs = parseNet0(config.net0);
    const { ip, vlan } = describeNet0(pairs);
    return {
      ip, vlan,
      // PVE-side content, bounded before it enters the job record (served raw
      // by GET /api/boxes/:id/proxmox/net and persisted to disk).
      hostname: typeof config.hostname === 'string' ? config.hostname.slice(0, 255) : null,
      before: config.net0,
      async write(client, job, res) {
        const net0 = buildNet0Readdress(pairs, { vlan: job.vlan, ip: res.address, gateway: res.gateway });
        await client.setLxcConfig(job.node, job.vmid, { net0 });
        return net0;
      },
    };
  }

  function inspectVm(config) {
    // describeQemuNet's own throw (no net0, or one parseNet0 refuses) fails
    // the job here; its hostname is config.name, already bounded.
    const { hostname, bridge, vlan, ip } = describeQemuNet(config);
    if (!qemuHasCloudInit(config)) throw new Error(QEMU_NO_CLOUDINIT);
    if (!bridge) throw new Error('VM net0 has no bridge');
    const pairs = parseNet0(config.net0);
    const ipconfig0 = typeof config.ipconfig0 === 'string' ? config.ipconfig0 : null;
    // PVE-side content: bounded for the job record's log line only. The write
    // and the read-back comparison use the values whole.
    const bound = (value) => value.slice(0, 256);
    return {
      ip, vlan, hostname,
      before: `${bound(config.net0)} | ${ipconfig0 === null ? '(no ipconfig0)' : bound(ipconfig0)}`,
      async write(client, job, res) {
        // Both keys in one call, so PVE never holds a net0 on the new VLAN
        // beside an ipconfig0 on the old network. Only ip/gw change: the
        // bridge, MAC and NIC model stay, and so do ipconfig0's IPv6 keys.
        const params = {
          net0: rewriteQemuNet0(pairs, { bridge, vlan: job.vlan }),
          ipconfig0: rewriteIpconfig0(ipconfig0, { ip: res.address, gateway: res.gateway }),
        };
        let answer;
        try {
          answer = await client.setQemuConfig(job.node, job.vmid, params);
        } catch (error) {
          // Only an error status PVE answered is a refusal the read-back may
          // judge. Every other throw (no answer, a pveproxy pseudo-status, one
          // with no mark at all) may have landed: a new kind of failure must
          // never read as "PVE refused".
          if (pveRefused(error)) throw error;
          throw unconfirmedWrite(error);
        }
        // Synchronous on PVE (measured): any answer but a task id means the
        // write is done. A task id is polled like any other, so the write is
        // confirmed before the caller advances the phase.
        if (isUpid(answer)) {
          appendLog(job, `# config ${answer}\n`); persist();
          try {
            await pollTask(client, job, answer);
          } catch (error) {
            // Only a task seen to end has finished writing. One the poll lost
            // (timed out, or status errors) may still land the config, so its
            // read-back proves nothing.
            if (error?.taskEnded) throw error;
            throw unconfirmedWrite(error);
          }
        }
        return `${params.net0} | ${params.ipconfig0}`;
      },
    };
  }

  // A running VM's `shutdown` phase: a clean shutdown, never a force-stop,
  // then PVE must report it stopped. Any failure means nothing was written,
  // but not that the VM is as it was: PVE's task can fail on its own timeout
  // while the guest powers off afterwards, or the wait can throw after it
  // stopped. So the state read now goes to the log and picks the error: only
  // one seen `stopped` is said to be stopped; anything else (running,
  // unknown, an unreadable state) may still stop. The job never starts it.
  async function shutDownVm(client, job, box) {
    try {
      const upid = await client.shutdownGuest(job.kind, job.node, job.vmid);
      appendLog(job, `# shutdown ${upid}\n`); persist();
      await pollTask(client, job, upid);
      await waitForState(job, 'stopped', shutdownTimeoutMs);
    } catch (error) {
      let state = null;
      try {
        const seen = await inventory.refreshBox(box);
        state = seen.state;
        appendLog(job, `# last seen state: ${seen.state}\n`); persist();
      } catch { /* best-effort */ }
      throw new Error(state === 'stopped'
        ? `VM shut down but the job stopped there — nothing was written and the VM is now stopped: start it from the Guests tab (${error.message})`
        : `VM was not seen to shut down — nothing was written; it may still stop, check it in the Guests tab (${error.message})`);
    }
  }

  // After PVE refused a VM's config write (an error status it answered, or a
  // config task seen to end in failure; an unconfirmed write never gets here):
  // the refusal is believed only when the config reads back with net0 and
  // ipconfig0 exactly as inspect saw them. A changed or unreadable config
  // means the VM may boot into the new address, which must then stay held.
  async function vmWriteMayHaveLanded(client, job, before) {
    const ipconfig0 = (config) => (typeof config.ipconfig0 === 'string' ? config.ipconfig0 : null);
    let config;
    try { config = await client.guestConfig('qemu', job.node, job.vmid); } catch { return true; }
    if (!config || typeof config !== 'object') return true;
    return config.net0 !== before.net0 || ipconfig0(config) !== ipconfig0(before);
  }

  // Start a VM and wait until PVE reports it running: a readdress's `start`
  // phase, and the restart after a failed `apply` (startAgain).
  async function startVm(client, job) {
    const upid = await client.startGuest(job.kind, job.node, job.vmid);
    appendLog(job, `# start ${upid}\n`); persist();
    await pollTask(client, job, upid);
    await waitForState(job, 'running');
  }

  // After a failed `apply` on a VM this job shut down. Nothing was written, so
  // it comes back at its old address as the same cloud-init instance (same
  // host keys). Best-effort; answers what run() appends to the error.
  async function startAgain(job) {
    try {
      const { client } = await resolveTarget(job);
      await startVm(client, job);
      return ' — the VM was started again at its old address';
    } catch (error) {
      appendLog(job, `# could not start the VM again: ${error?.message || error}\n`); persist();
      return ' — the VM is stopped: start it from the Guests tab';
    }
  }

  // Once a restarted VM runs: ask its guest agent for the addresses of the
  // NIC with net0's MAC until they include the new one or agentConfirmMs has
  // passed. The agent comes up a while after the VM, so a failing call or no
  // usable address is only "nothing yet". Only other addresses when time is up
  // (the first is named) mean the image did not apply the new cloud-init
  // network config: the job fails and the old record stays. No answer at all,
  // or no agent to ask, goes on unconfirmed, as a container's move always does.
  // The answer is guest-supplied: only agentIpv4sForMac reads it.
  async function confirmMove(client, job, config, newHost) {
    const unconfirmed = (why) => { appendLog(job, `# ${why} — releasing the old address without confirming the move\n`); persist(); };
    if (!qemuAgentEnabled(config)) return unconfirmed('guest agent is not enabled for this VM');
    const mac = macOfNet0('qemu', config.net0);
    if (!mac) return unconfirmed('net0 has no readable MAC');
    const deadline = Date.now() + agentConfirmMs;
    let seen = null;
    for (;;) {
      let data = null;
      try { data = await client.qemuAgentInterfaces(job.node, job.vmid); } catch { /* not up yet */ }
      const addresses = agentIpv4sForMac(data, mac);
      if (addresses.includes(newHost)) { appendLog(job, `# guest agent confirms ${newHost}\n`); persist(); return; }
      if (addresses.length) seen = addresses[0];
      if (Date.now() > deadline) break;
      await sleep(pollMs);
    }
    if (seen) {
      throw new Error(`VM started but answers at ${seen}, not ${newHost} — its image did not apply the new cloud-init network config; it is on VLAN ${job.vlan} and the box points at ${newHost}`);
    }
    appendLog(job, `# guest agent did not confirm the move within ${agentConfirmMs / 1000}s — releasing the old address anyway\n`); persist();
  }

  // A `start` failure releases nothing: nothing confirmed the guest left its
  // old address. Name what the release phase would have freed.
  function logKeptOldRecord(job, oldAddr) {
    const addr = job.oldIp || oldAddr;
    const kept = job.oldNetboxIpId ? `NetBox ip ${job.oldNetboxIpId}${addr ? ` (${addr})` : ''}`
      : oldAddr ? `every NetBox ip record for ${oldAddr}` : null;
    if (kept) { appendLog(job, `# kept ${kept}: the move was not confirmed\n`); persist(); }
  }

  // Move the guest (a container, or a VM through cloud-init) to a new
  // NetBox-managed VLAN/IP. Phase order is the safety argument: the new address
  // is allocated BEFORE the old is touched, PVE is written BEFORE the box is
  // re-pointed, and the old record is released only AFTER the box owns the new
  // one — so a failure at any phase leaves exactly one address registered to
  // the guest, never zero. A VM that was running is never written while it
  // runs: it is shut down after allocate-ip, started after relink, and its old
  // record is released only once its guest agent has not contradicted the move.
  // `facts` carries what run()'s catch needs to decide what a failure releases
  // and whether the VM is started again (see run()); nothing in it is persisted.
  async function runReaddress(job, facts) {
    const { box, client } = await resolveTarget(job);
    const current = await inventory.refreshBox(box);
    if (current.state === 'unknown') throw new Error(current.error || 'Proxmox state unavailable');
    if (current.state === 'mismatch') throw new Error(current.error || 'proxmox guest kind mismatch');
    if (current.state !== 'running' && current.state !== 'stopped') throw new Error(`readdress cannot run from ${current.state}`);
    // createJob compared the same thing, but the guest may have been started or
    // stopped since (from the PVE UI, say). Nothing has been written yet.
    if (job.expectState && current.state !== job.expectState) {
      throw new Error(`guest is now ${current.state}, not ${job.expectState} — nothing was changed`);
    }

    job.phase = 'inspect'; persist();
    const vm = job.kind === 'qemu';
    // A VM running now is shut down before the write and started after the
    // relink, so the write always lands on a stopped VM (the path measured end
    // to end); how PVE applies a net0 change to a running VM is never relied on.
    const cycle = vm && current.state === 'running';
    const config = await client.guestConfig(job.kind, job.node, job.vmid);
    const guest = vm ? inspectVm(config) : inspectContainer(config);
    // The address the old record is swept by and whose known_hosts entry goes:
    // the guest's own static IPv4 when its config carried one (a container's
    // net0, a VM's ipconfig0 — what inspect just read from PVE, so it's
    // authoritative even for a hostname-addressed box; a VM's guest agent is
    // never asked), else the box's host when THAT is an IP literal (a dhcp
    // interface has no address of its own to report) — also what deprovision
    // uses. A hostname-addressed box's name is deliberately never forgotten
    // from known_hosts here: the job cannot prove what that name will resolve
    // to. A container's key does not change, so the entry stays valid if DNS
    // is later repointed; a VM's keys normally do, so its entry may hold a key
    // the VM no longer has, which only the operator's confirm-gated forget
    // clears. The isIP guard on the fallback keeps oldAddr always an IP
    // literal or null, never a hostname.
    const oldAddr = guest.ip ? guest.ip.split('/')[0] : (isIP(String(box.host || '')) ? box.host : null);
    job.oldIp = guest.ip;
    job.oldVlan = guest.vlan;
    job.oldNetboxIpId = box.proxmox.netboxIpId || null;
    job.hostname = guest.hostname;
    appendLog(job, `# before: ${guest.before}\n`); persist();

    job.phase = 'allocate-ip'; persist();
    const settings = await requireNetboxSettings();
    const netbox = makeNetboxClient(settings);
    const prefix = await netbox.findPrefixByVlan(job.vlan);
    // The provisioning rule for the record's description and dns_name; the
    // PVE hostname is box-side content and becomes a dns_name only when it is
    // a DNS label (the same check provisioning applies to a typed hostname).
    const name = isDnsLabel(job.hostname) ? job.hostname : null;
    const fields = { status: 'active', description: `tmuxifier: ${name || box.label}` };
    if (name) fields.dns_name = settings.dnsSuffix ? `${name}.${settings.dnsSuffix}` : name;
    const res = await netbox.allocateIp(prefix, fields);
    job.netboxIpId = res.id;
    if (!isCidr(res.address) || !isIp(res.gateway)) throw new Error(`NetBox returned an unusable address: ${res.address} (gw ${res.gateway})`);
    job.ip = res.address;
    job.gateway = res.gateway;
    appendLog(job, `# allocated ${res.address} from ${prefix.prefix} (gw ${res.gateway}, NetBox ip ${res.id})\n`); persist();
    const newHost = res.address.split('/')[0];
    // Another box already at the new address is a NetBox/boxes.json
    // disagreement — refuse before PVE is touched. The box itself is ignored:
    // an unregistered dhcp box may well be handed its own current address.
    const conflict = await boxStore.uniquenessConflict({ host: newHost }, box.id);
    if (conflict) throw new Error(`${conflict} (${newHost}) — nothing was changed`);
    // NetBox just handed the address out as free: any known_hosts entry for it
    // belongs to whatever used it before (the provisioning rule). Best-effort.
    if (knownHosts) { try { await knownHosts.forget(newHost, box.port); } catch { /* best-effort */ } }

    if (cycle) {
      job.phase = 'shutdown'; persist();
      await shutDownVm(client, job, box);
      facts.stoppedVm = true;
    } else if (vm) {
      // A VM stopped at the job's first read may have been started since (from
      // the PVE UI, say): written while it runs, its old address would then be
      // released while the guest still holds it. Read once more right before
      // the write; still at allocate-ip, so a refusal releases the allocation.
      const latest = await inventory.refreshBox(box);
      if (latest.state !== 'stopped') {
        const cause = latest.state === 'unknown' ? ` (${latest.error || 'Proxmox state unavailable'})` : '';
        throw new Error(`guest is now ${latest.state}, not stopped — nothing was changed${cause}`);
      }
    }

    job.phase = 'apply'; persist();
    let applied;
    try {
      applied = await guest.write(client, job, res);
    } catch (error) {
      // run()'s catch decides what this failure releases; for a VM it needs
      // to know whether PVE may hold the new config after all: a write PVE
      // never answered, or a config task never seen to end, may yet land it;
      // after a refusal the config is read back.
      if (vm) facts.writeMayHaveLanded = error?.writeUnconfirmed === true || await vmWriteMayHaveLanded(client, job, config);
      throw error;
    }
    // Advance the phase the instant PVE confirms the write, before the log
    // line: a throw between here and the box being relinked must never be
    // read by run()'s catch as "still at apply" and release an allocation
    // the guest is now actually using.
    job.phase = 'relink'; persist();
    appendLog(job, `# applied: ${applied}\n`); persist();
    let after;
    try {
      after = await boxStore.readdressBox(job.boxId, { host: newHost, netboxIpId: res.id });
    } catch (error) {
      // The first failure after the guest has moved (a VM's config now names
      // the new address). Both addresses are now genuinely claimed somewhere,
      // so run() releases nothing at this phase. A VM this job shut down is
      // left stopped: the operator fixes the box host first either way.
      const moved = vm ? `VM is now set to ${newHost}` : `container is now at ${newHost}`;
      const left = cycle ? ' — the VM is stopped' : '';
      throw new Error(`${moved} but the box still points at ${box.host} — edit the box host by hand (${error.message})${left}`);
    }
    appendLog(job, `# box ${box.label} now ${newHost}\n`); persist();

    if (cycle) {
      job.phase = 'start'; persist();
      try {
        await startVm(client, job).catch((error) => {
          throw new Error(`the new address is written and the box points at ${newHost}, but the VM did not start: start it from the Guests tab (${error.message})`);
        });
        await confirmMove(client, job, config, newHost);
      } catch (error) {
        // The box was re-pointed at relink, and its old connections died with
        // the shutdown, so onReaddress (which tears those down) is not run on
        // a failed start: it runs only at verify.
        logKeptOldRecord(job, oldAddr);
        throw error;
      }
    }

    job.phase = 'release'; persist();
    // keepId guards the case NetBox hands the guest its own current address
    // (the anticipated hand-built-guest path): findIpsByAddress would
    // otherwise return this job's own fresh allocation and delete it.
    await releaseNetboxRecords(job, { ipId: job.oldNetboxIpId, hostIp: oldAddr, keepId: job.netboxIpId });

    job.phase = 'verify'; persist();
    // The old address is free in NetBox now: the guest's identity has left it
    // (a stopped VM's next boot reads the new config; a restarted one is at the
    // new address, or its agent could not say). Best-effort.
    if (knownHosts && oldAddr) { try { await knownHosts.forget(oldAddr, box.port); } catch { /* best-effort */ } }
    if (onReaddress) { try { await Promise.resolve(onReaddress({ before: box, after })).catch(() => {}); } catch { /* best-effort */ } }
    if (current.state === 'running' && onContainerUp) {
      try { Promise.resolve(onContainerUp(job.boxId)).catch(() => {}); } catch { /* best-effort */ }
    }
  }

  async function run(job) {
    // Set by runReaddress: it shut a VM down (stoppedVm); a VM's failed config
    // write may have landed (writeMayHaveLanded), in three cases: PVE never
    // answered the write (no status, or a pveproxy pseudo-status of 590 and
    // up), its config task was never seen to end, or PVE refused it and the
    // config reads back changed or unreadable.
    const facts = { stoppedVm: false, writeMayHaveLanded: false };
    try {
      if (job.action === 'deprovision') await runDeprovision(job);
      else if (job.action === 'readdress') await runReaddress(job, facts);
      else await runRoutine(job);
      job.phase = 'done'; job.status = 'done'; job.finishedAt = now(); persist();
    } catch (error) {
      let message = error instanceof Error ? error.message : 'lifecycle action failed';
      if (job.action === 'readdress') {
        if (job.phase === 'apply' && facts.writeMayHaveLanded) {
          // The VM may boot into the new address: releasing it could hand it
          // to another guest, and starting the VM could bring it up there
          // unregistered. Neither happens; the operator checks first.
          const kept = `the config write may have landed: NetBox ip ${job.netboxIpId} (${job.ip}) was kept`
            + (facts.stoppedVm ? ' and the VM is stopped; check its network in Proxmox before starting it' : '; check its network in Proxmox');
          appendLog(job, `# ${kept}\n`); persist();
          message += ` — ${kept}`;
        } else {
          // A readdress that failed while the guest was still at its old
          // address (allocate-ip: conflict/unusable, or a stopped VM found
          // started; shutdown: the VM was not seen to stop, or stopped after
          // the job gave up, unwritten either way; apply: PVE refused, or its
          // config task failed, and a VM's config reads back unchanged)
          // must not leak the reservation. A relink or start failure keeps it
          // — the guest is using it — and the boot reconcile applies the same
          // phase rule.
          if (ORPHAN_PHASES.has(job.phase) || job.phase === 'apply') await releaseFreshAllocation(job);
          // Only then is a VM this job shut down started again: nothing was
          // written, so it comes back at its old address.
          if (job.phase === 'apply' && facts.stoppedVm) message += await startAgain(job);
        }
      }
      job.status = 'error'; job.error = message; job.finishedAt = now(); persist();
    }
  }

  async function createJob(input = {}) {
    if (['hostId', 'node', 'vmid'].some((key) => key in input)) {
      throw serviceError(400, 'lifecycle targets are resolved from the box link');
    }
    const { boxId, action } = input;
    if (typeof boxId !== 'string' || !boxId) throw serviceError(400, 'boxId is required');
    if (!ACTIONS.has(action)) throw serviceError(400, 'invalid lifecycle action');
    // Shape before I/O: a bad vlan or expectState is refused without a box read.
    const vlan = action === 'readdress' ? parseVlan(input.vlan) : null;
    if (action !== 'readdress' && 'vlan' in input) throw serviceError(400, 'vlan applies only to readdress');
    if (action !== 'readdress' && 'expectState' in input) throw serviceError(400, 'expectState applies only to readdress');
    const expectState = action === 'readdress' && 'expectState' in input ? parseExpectState(input.expectState) : null;
    const box = await boxStore.getBox(boxId);
    if (!box) throw serviceError(404, 'box not found');
    if (!box.proxmox) throw serviceError(409, 'box is not linked to Proxmox');
    const key = targetKey(box.proxmox);
    assertTargetIdle(key);
    const host = await proxmoxStore.getHost(box.proxmox.hostId, { withSecret: true });
    if (!host) throw serviceError(404, 'proxmox host not found');
    // follow:false — a cross-cluster re-home here would leave the job below
    // snapshotting the old hostId against a new link. Only the status poll
    // re-homes links.
    const current = await inventory.refreshBox(box, { follow: false }).catch((error) => { throw serviceError(502, error.message); });
    if (current.state === 'unknown') throw serviceError(502, current.error || 'Proxmox state unavailable');
    // Checked explicitly rather than left to fall through to the REQUIRED test:
    // "start requires stopped" would send the operator debugging the wrong thing
    // when the real problem is that this vmid is not the guest they linked.
    if (current.state === 'mismatch') throw serviceError(409, current.error || 'proxmox guest kind mismatch');
    // Checked before the deprovision/REQUIRED branches, same spot as the
    // mismatch refusal above, so it covers deprovision too — destroying a
    // template destroys every future clone's source.
    if (current.template) throw serviceError(409, 'proxmox guest is a template');
    if (action === 'deprovision') {
      if (input.confirmName !== box.label) throw serviceError(409, 'confirmation name does not match');
      if (!['running', 'stopped', 'missing'].includes(current.state)) throw serviceError(409, `deprovision cannot run from ${current.state}`);
      if (current.state === 'missing') {
        const moved = await movedElsewhere(box).catch((error) => { throw serviceError(502, error.message); });
        if (moved) throw serviceError(409, moved);
      }
    } else if (action === 'readdress') {
      // A running VM is restarted to apply the new address: no client may ask
      // for that without saying which state it showed the operator.
      if (jobKind(box.proxmox) === 'qemu' && expectState === null) throw serviceError(400, 'expectState is required to re-address a VM');
      if (!['running', 'stopped'].includes(current.state)) throw serviceError(409, `readdress cannot run from ${current.state}`);
      if (expectState !== null && expectState !== current.state) throw serviceError(409, `guest is now ${current.state} — refresh the Guests tab, then reopen Re-address`);
      if (setupRunning(box.id)) throw serviceError(409, 'box has a running setup job — wait for it to finish');
      await requireNetboxSettings(); // 400 with no job record, as provisioning does
    } else if (current.state !== REQUIRED[action]) {
      throw serviceError(409, `${action} requires ${REQUIRED[action]}`);
    }
    // The refreshBox pre-check above may have just drift-followed a node
    // migration in the store (this job doesn't exist yet, so nothing guards
    // that write) — snapshot the node from the refreshed record or resolveTarget
    // would abort the first action after a migration. Only the node may follow;
    // hostId/vmid stay pinned to the link every check above validated.
    const job = {
      id: makeId(), action, boxId: box.id, boxLabel: box.label,
      hostId: host.id, hostName: host.name, node: current.node, vmid: Number(box.proxmox.vmid),
      kind: jobKind(box.proxmox),
      status: 'running', phase: 'resolve', log: '', error: null,
      createdAt: now(), finishedAt: null,
      ...(action === 'readdress' ? { vlan, expectState, oldIp: null, oldVlan: null, oldNetboxIpId: null, hostname: null, ip: null, gateway: null, netboxIpId: null } : {}),
    };
    // Re-check on the key the job actually occupies — after a drift-follow it
    // differs from `key`, and overlapping createJob calls would otherwise both
    // land on the new target.
    assertTargetIdle(targetKey(job));
    jobs.set(job.id, job); persist();
    const settled = run(job);
    settles.set(job.id, settled);
    return summary(job);
  }

  // Boot reconcile for readdress reservations. Fire-and-forget so a slow or
  // unreachable NetBox cannot delay boot; awaited by _reconciled() in tests.
  // It never starts or stops a guest, whatever the phase: a VM interrupted at
  // shutdown or start is left as PVE has it.
  for (const job of chaseable) {
    const guest = job.kind === 'qemu' ? 'VM' : 'container';
    appendLog(job, `# interrupted at ${job.phase}: NetBox ip ${job.netboxIpId} may be in use by the ${guest} — check it by hand\n`);
    // Before relink finished the box may still name the old address while the
    // VM's config already names the new one. By start it has been relinked.
    if (job.kind === 'qemu' && (job.phase === 'apply' || job.phase === 'relink')) {
      appendLog(job, "# the box may still point at the old address: check the box host against the VM's network\n");
    }
    // A VM that was running (expectState) is shut down by the time its job
    // reaches apply, and runs again only once start finishes. Interrupted at
    // start, it never released its old record either: name it as a start
    // failure does (only the record's own oldIp is known here; the box host
    // has moved on).
    if (job.kind === 'qemu' && job.expectState === 'running' && ['apply', 'relink', 'start'].includes(job.phase)) {
      appendLog(job, '# the VM may be stopped: start it from the Guests tab once its network is checked\n');
      if (job.phase === 'start') logKeptOldRecord(job, typeof job.oldIp === 'string' ? job.oldIp.split('/')[0] : null);
    }
  }
  for (const job of orphaned) {
    if (job.phase === 'shutdown') appendLog(job, '# interrupted at shutdown: the VM may have been shut down — nothing was written\n');
  }
  if (chaseable.length || orphaned.length) persist();
  const reconciled = orphaned.length
    ? (async () => { for (const job of orphaned) await releaseFreshAllocation(job); persist(); })()
    : Promise.resolve();

  return {
    createJob,
    getJob: (id) => jobs.get(id),
    listJobs: () => ordered().map(summary),
    hasActiveJob: (boxId) => [...jobs.values()].some((job) => job.boxId === boxId && job.status === 'running'),
    hasActiveTarget: (link) => [...jobs.values()].some((job) => targetKey(job) === targetKey(link) && job.status === 'running'),
    _settled: (id) => settles.get(id) || Promise.resolve(),
    _reconciled: () => reconciled,
  };
}
