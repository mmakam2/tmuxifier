import crypto from 'node:crypto';
import { mapWithConcurrency } from './concurrency.js';
import { GithubError } from './githubApi.js';
import { buildPushScript, encodePushInput, parsePushReport } from './githubBoxPush.js';
import { LEVELS, RENEW_AFTER_MS, TOKEN_PERMISSIONS, isNarrowing, isRepoFullName, normalizeBoxRepos, tokenPlan } from './githubRules.js';

// Repo-scoped GitHub access: keeps each box's tokens fresh. After every status sweep (`sync`),
// after a change by the operator (`kick`) and in setup (`pushForSetup`) it decides which
// installation tokens exist, for which repos, and on which box they are.
// Design 2026-12-30-github-repo-access, 6.4. It has no timer: whoever sweeps calls `sync`.
//
// What a token may do:
//
// - A token is only ever asked for with a non-empty list of repo ids and the permissions of `read`
//   or `write`. Leaving either out would mean "everything the app has"; `mintToken` refuses that
//   too. A list that does not pass `normalizeBoxRepos` mints nothing.
// - Names in a box's table come from GitHub's mint answers, never from the stored list.
// - Tokens are held in memory only. No token, key, stdin or box output is logged or shown.
//
// When a token is revoked:
//
// - First, before anything is minted or pushed: when the list narrowed (a repo gone, a level
//   lowered, a repo now another account's), was emptied, or a connection field changed. That
//   needs no box, so it happens for one that is unreachable, busy or not served, too. It covers
//   every token still alive that this process made for the box, not only the last ones.
// - A PLAIN RENEWAL REVOKES NOTHING. A long git operation on the box may still be using the token
//   it replaces, and that one ends within the hour anyway. It stays remembered until it ends.
// - A token that was minted and did not reach the box (a failed push, an account whose second
//   token was refused) is revoked at once. Until its push succeeds a token is `doomed`, so
//   whatever goes wrong in between ends in a revoke. After a timeout it may have reached the box
//   after all, where it is then dead until the next push.
// - When a box stops being served because one before it on its connection now has repos: the home is
//   the holder's, and nobody would renew these.
// - A revoke GitHub did not confirm is asked again on the backoff's schedule until the token ends:
//   a token that is dead already (its app uninstalled) is refused each time, like one that lives.
//   It needs the token alone, no box and no account. So those of a box or an account that went are
//   kept as well (`orphans`), and every sweep asks for the ones that are up. `boxRemoved` and
//   `accountRemoved` ask once themselves and do not wait for the rest.
// - `accountRemoved` waits for the renewals that may be making one more token of the account, those of
//   the boxes that list it or hold a token of it, and for no other box's.
// - After a restart nothing is remembered: a token from before lives out its hour.
//
// Who is served:
//
// - The files belong to a connection (its ControlPath), not to a box entry. The first box in list
//   order with repos is served; `homes` notes whose files lie there, and a box whose files were
//   overwritten is due. A box with an emptied list whose connection another box serves is not
//   pushed to: the other's push owns that home directory. Who holds a connection is asked at the
//   visit and once more right before the push, for the mints in between take their time.
// - The list order is the last sync's. Until the first one it is `listBoxes`', the store's boxes as
//   they are then: a push for setup right after a restart must not take a box for the first of its
//   connection only because no other was seen yet.
// - Everything about one box runs one at a time (`boxQueue`), and so do the pushes over one
//   connection (`pushQueue`). The store's entry and the box are read inside the queue, never before.
// - At a timeout only the local ssh is killed, so the script may still be running on the box, where
//   a second push would break its lock file. So after one, no push goes there for 120 s.
//
// What a failure is:
//
// - Accounts are independent. One that cannot serve is left out, named in the status in GitHub's
//   words or the accounts service's, and the others' tokens are pushed. An account that is not
//   connected is no failure: its repos are `notConnected`. When all that is left has failed, nothing
//   is pushed: what the box holds may still serve it until it ends.
// - An owner who is connected again is the account the lists already name (githubAccountStore.js). So
//   every box that still lists its repos is due as soon as the new app's installation is known, and is
//   given what that app is granted.
// - With no repo left and no failed account the box is emptied and reads `failing`, `no repo has
//   access`. There is no backoff then: it is looked at again at the next renewal or change.
// - Setup's push is the only one with the rc lines (~/.local/bin on PATH). When every account fails
//   during setup nothing is pushed, so that line is not written either, and no later sweep writes
//   it: the box needs another setup run once an account works.
// - `accounts.visible` can be a minute old. When GitHub refuses a mint with 422, the account is read
//   anew and asked once more, so that one repo that left does not cost the account's others.
// - `fresh` means that a token of the box works now. A box that waits without one (setup is running
//   after a narrowing) reads `stale`, as one the last sweep did not reach does.
// - Box output is untrusted. Of it only `parsePushReport`'s value and, through a closed list, the
//   one word the push script ends a refusal with are used. Every other reason is a fixed text.

const RETRY_MIN_MS = 30 * 1000;
const RETRY_MAX_MS = 30 * 60 * 1000;
const QUIET_MS = 120 * 1000;
const PUSH_TIMEOUT_MS = 60 * 1000;
const TIMEOUT_CODE = 124; // sshRunStdin's exit code for a child it killed at the timeout
const TTL_MARGIN_SEC = 60;
const TTL_MIN_SEC = 60;
const TTL_MAX_SEC = 3600 - TTL_MARGIN_SEC; // a token lives an hour, whatever our clock makes of it

// The push script's closed list (githubBoxPush.js), in the operator's words.
const REFUSALS = new Map([
  ['incomplete', 'the push was cut off'],
  ['invalid', 'the box refused the push'],
  ['unsupported', 'the shell of the box cannot run the push'],
  ['failed', 'could not write on the box'],
]);

// A failure whose message may be shown and logged.
class Failure extends Error {}
// Nothing failed: this is not the moment, and the box stays due.
class Postponed extends Error {}
// Another box holds the connection by now.
class Displaced extends Error {
  constructor(holder) {
    super('displaced');
    this.holder = holder;
  }
}

const NO_ACCESS = 'no repo has access';

const offView = () => ({ state: 'off', renewedAt: null, reason: null, account: null, notGranted: [], notConnected: [], report: null });
const backoffMs = (failures) => Math.min(RETRY_MIN_MS * 2 ** (failures - 1), RETRY_MAX_MS);
const nameOf = (box) => String(box.label || box.host || box.id).replace(/\p{Cc}/gu, '');
const connectionOf = (box) => JSON.stringify([box.host ?? null, box.user ?? null, box.port ?? null, box.proxyJump ?? null]);

// What GitHub, or the accounts service, said about an account that cannot serve.
function accountReason(e) {
  if (e instanceof GithubError) return e.message || 'GitHub refused';
  return e?.message === 'app not installed' ? e.message : 'the account cannot be used';
}

// Runs `fn` after everything queued under `key` before it.
function createQueue() {
  const tails = new Map();
  return (key, fn) => {
    const run = (tails.get(key) ?? Promise.resolve()).then(fn);
    const tail = run.catch(() => {}).then(() => { if (tails.get(key) === tail) tails.delete(key); });
    tails.set(key, tail);
    return run;
  };
}

export function createGithubKeeper({
  repoStore, accounts, api, runStdin, controlPathOf, setupRunning, readAssets,
  listBoxes = async () => [],
  nowMs = Date.now, log = console.error, concurrency = 4,
}) {
  const mems = new Map(); // box id -> what is remembered about it (memOf)
  const orphans = new Map(); // like a box's `held`: tokens of boxes and accounts that went, revoke unconfirmed
  const latest = new Map(); // box id -> the box as last seen
  let order = null; // box ids, as the last sync listed them; null before the first
  const reach = new Map(); // box id -> { connection, ok }, from the last sync
  const homes = new Map(); // ControlPath -> id of the box whose files lie there
  const quiet = new Map(); // ControlPath -> no push before this time
  const boxQueue = createQueue();
  const pushQueue = createQueue();
  const scripts = new Map(); // rc -> the push script
  let syncing = false;

  function memOf(id) {
    if (!mems.has(id)) {
      mems.set(id, {
        held: new Map(), // token -> { accountId, expiresAtMs, doomed, refusals, askAt }: the last two of its revoke
        gone: false, // the box was removed; a visit may still be running with this
        accountIds: new Set(), // of the list as last seen
        repos: null, // the list, connection and signature of the last push that succeeded
        connection: null,
        signature: null,
        mintedAt: 0,
        due: false, // whatever the rest says
        fails: 0,
        retryAt: 0,
        quietUntil: 0,
        view: offView(), // the last attempt
        overlay: null, // why the box is not being served now, over `view`
      });
    }
    return mems.get(id);
  }

  // --- Revoking ---

  // Asks GitHub once. A token it did not confirm stays where it is held, with the time to ask again.
  async function askRevoke(token, info) {
    Object.assign(info, { doomed: true, askAt: Infinity }); // not asked by two at a time
    if (await api.revokeToken(token).catch(() => false)) {
      orphans.delete(token);
      return true;
    }
    info.askAt = nowMs() + backoffMs(info.refusals += 1);
    return false;
  }

  async function revoke(mem, pick) {
    const picked = [...mem.held].filter(([, info]) => pick(info) && nowMs() >= info.askAt);
    await Promise.all(picked.map(async ([token, info]) => {
      const revoked = await askRevoke(token, info);
      if (!revoked && !mem.gone) return;
      // Its box went meanwhile. Not when `drop` has it already: it may be confirmed there.
      if (mem.held.delete(token) && !revoked) orphans.set(token, info);
    }));
  }

  // For a box or an account that goes: asks now, whatever the backoff says, and leaves the rest to
  // the sweeps.
  async function drop(mem, pick) {
    const picked = [...mem.held].filter(([, info]) => pick(info));
    for (const [token, info] of picked) {
      mem.held.delete(token);
      orphans.set(token, info);
    }
    await Promise.all(picked.map(([token, info]) => askRevoke(token, info)));
  }

  async function revokeOrphans() {
    for (const [token, info] of orphans) if (info.expiresAtMs <= nowMs()) orphans.delete(token);
    await Promise.all([...orphans].filter(([, info]) => nowMs() >= info.askAt).map(([token, info]) => askRevoke(token, info)));
  }

  // Do the tokens made for this box allow what it should no longer have?
  function outgrown(mem, box, repos) {
    if (repos.length === 0) return true;
    if (!mem.repos) return false;
    const owners = new Map(mem.repos.map((r) => [r.repoId, r.accountId]));
    return mem.connection !== connectionOf(box) || isNarrowing(mem.repos, repos)
      || repos.some((r) => owners.has(r.repoId) && owners.get(r.repoId) !== r.accountId);
  }

  // --- Which connection, and whose ---

  // `paths` is one round's memory (box -> promise): an `ssh -G` that fails is not asked per box.
  function pathOf(box, paths) {
    if (!paths.has(box)) paths.set(box, Promise.resolve(controlPathOf(box)).catch(() => null));
    return paths.get(box);
  }

  async function holderOf(box, controlPath, paths) {
    const listed = order ? [] : await listBoxes();
    const boxes = new Map([...listed.map((b) => [b.id, b]), ...latest]); // the listed ones keep their places
    const lists = await repoStore.all();
    for (const id of new Set([...(order ?? []), ...boxes.keys()])) {
      const other = boxes.get(id);
      if (other && lists[id]?.repos.length > 0 && await pathOf(other, paths) === controlPath) return other;
    }
    return box;
  }

  const isQuiet = (mem, controlPath) => nowMs() < Math.max(mem.quietUntil, quiet.get(controlPath) ?? 0);

  // --- Minting ---

  // What one account can do for a box now: { gone } | { reason } | { names, creds, installationId }.
  async function askAccount(accountId) {
    try {
      const names = await accounts.visible(accountId);
      const found = await accounts.credsFor(accountId); // after `visible`, which may learn the installation
      if (!found) throw new Error('app not installed');
      return { names, ...found };
    } catch (e) {
      return e?.message === 'account not connected' ? { gone: true } : { reason: accountReason(e) };
    }
  }

  async function loginOf(accountId) {
    try {
      return (await accounts.credsFor(accountId))?.ownerLogin
        ?? (await accounts.list()).find((a) => a.id === accountId)?.ownerLogin ?? null;
    } catch {
      return null;
    }
  }

  // The tokens of one account's plans, each `doomed` in `mem.held` from the moment it exists.
  async function mintAccount(mem, account, plans) {
    const tokens = [];
    for (const { accountId, slot, level, repoIds } of plans) {
      const repositoryIds = repoIds.filter((id) => account.names.has(id));
      if (!LEVELS.includes(level) || repositoryIds.length === 0) continue;
      const answer = await api.mintToken(account.creds, account.installationId, { repositoryIds, permissions: TOKEN_PERMISSIONS[level] });
      mem.held.set(answer.token, { accountId, expiresAtMs: answer.expiresAtMs, doomed: true, refusals: 0, askAt: 0 });
      tokens.push({
        accountId, slot, level, token: answer.token, expiresAtMs: answer.expiresAtMs,
        names: new Map(answer.repositories.filter((r) => isRepoFullName(r.fullName)).map((r) => [r.id, r.fullName])),
      });
    }
    return tokens;
  }

  async function mintAll(mem, repos) {
    const ids = [...new Set(repos.map((r) => r.accountId))];
    const asked = new Map(await Promise.all(ids.map(async (id) => [id, await askAccount(id)])));
    // An account that left between `accountRemoved` and here can have had one more token.
    await revoke(mem, (info) => asked.get(info.accountId)?.gone);
    const plans = tokenPlan(repos.filter((r) => !asked.get(r.accountId).gone)); // so slots stay within MAX_ACCOUNTS
    const minted = [];
    const failed = []; // { accountId, reason }, in slot order
    for (const accountId of new Set(plans.map((p) => p.accountId))) {
      const mint = async () => {
        const account = asked.get(accountId);
        if (account.reason) throw new Failure(account.reason);
        return account.gone ? [] : mintAccount(mem, account, plans.filter((p) => p.accountId === accountId));
      };
      try {
        minted.push(...await mint().catch(async (e) => {
          if (!(e instanceof GithubError) || e.status !== 422) throw e;
          accounts.invalidate();
          asked.set(accountId, await askAccount(accountId));
          return mint(); // what the first try made stays doomed
        }));
      } catch (e) {
        failed.push({ accountId, reason: e instanceof Failure ? e.message : accountReason(e) });
      }
    }
    const table = [];
    const notGranted = [];
    const notConnected = [];
    for (const { repoId, accountId, level } of repos) {
      if (asked.get(accountId).gone) { notConnected.push(repoId); continue; }
      if (failed.some((f) => f.accountId === accountId)) continue;
      const from = minted.find((t) => t.accountId === accountId && t.level === level);
      const fullName = from?.names.get(repoId);
      if (fullName) table.push({ level, slot: from.slot, fullName });
      else notGranted.push(repoId);
    }
    // A token no repo of the table needs stays behind, and so stays doomed.
    const tokens = minted.filter((t) => table.some((row) => row.slot === t.slot));
    return { tokens, table, failed, notGranted, notConnected, asked };
  }

  function ttlOf(tokens) {
    const left = Math.floor((Math.min(...tokens.map((t) => t.expiresAtMs)) - nowMs()) / 1000) - TTL_MARGIN_SEC;
    if (left < TTL_MIN_SEC) throw new Failure('token already expiring');
    return Math.min(left, TTL_MAX_SEC);
  }

  // Everything a push depends on. `identityOf` answers an account's { appId, installationId } or
  // null: this runs for every box at every sweep, so no key is opened for it.
  async function signatureOf(box, { repos, sshRewrite }, identityOf) {
    const apps = await Promise.all([...new Set(repos.map((r) => r.accountId))].map(async (id) => {
      const found = await identityOf(id);
      return [id, found?.appId ?? null, found?.installationId ?? null];
    }));
    const list = repos.map((r) => [r.repoId, r.accountId, r.level, r.fullName]);
    return crypto.createHash('sha256').update(JSON.stringify([connectionOf(box), sshRewrite, list, apps])).digest('hex');
  }

  // --- Pushing ---

  async function scriptFor(rc) {
    try {
      if (!scripts.has(rc)) scripts.set(rc, buildPushScript({ ...await readAssets(), rc }));
    } catch {
      throw new Failure('push failed');
    }
    return scripts.get(rc);
  }

  // One push; answers the box's report. The only place that runs anything on a box.
  function push(box, mem, controlPath, paths, script, input) {
    return pushQueue(controlPath, async () => {
      // The wait for the mints, and for another push, was long enough for any of this to change.
      const holder = await holderOf(box, controlPath, paths);
      if (holder.id !== box.id) throw new Displaced(holder);
      const now = latest.get(box.id);
      if (!now || connectionOf(now) !== connectionOf(box)) throw new Postponed('box changed');
      if (isQuiet(mem, controlPath)) throw new Postponed('box busy');
      homes.delete(controlPath);
      const res = await Promise.resolve().then(() => runStdin(box, script, input, { timeoutMs: PUSH_TIMEOUT_MS })).catch(() => null);
      if (res?.code === TIMEOUT_CODE) {
        mem.quietUntil = nowMs() + QUIET_MS;
        quiet.set(controlPath, mem.quietUntil);
        throw new Failure('push timed out');
      }
      if (res?.ok !== true) {
        const word = res?.code === 1 ? String(res.stderr ?? '').trimEnd().split('\n').at(-1) : '';
        throw new Failure(REFUSALS.get(word) ?? 'push failed');
      }
      const report = parsePushReport(res.stdout);
      if (!report) throw new Failure('push failed');
      homes.set(controlPath, box.id);
      return report;
    });
  }

  // --- One box ---

  // Counts a failure and says so in one line. `reason` is a fixed text or GitHub's message.
  function failure(box, mem, reason, account = null) {
    mem.due = true;
    mem.fails += 1;
    mem.retryAt = nowMs() + backoffMs(mem.fails);
    log(`[tmuxifier] github access: ${nameOf(box)}: ${account ? `${account}: ` : ''}${reason}`);
    return { ok: false, error: reason };
  }

  function success(mem) {
    mem.due = false;
    mem.fails = 0;
    mem.retryAt = 0;
    return { ok: true };
  }

  async function renew(box, mem, entry, controlPath, paths, rc) {
    try {
      let list;
      try { list = normalizeBoxRepos(entry); } catch { throw new Failure('invalid repo list'); }
      const script = await scriptFor(rc);
      const mintedAt = nowMs();
      const { tokens, table, failed, notGranted, notConnected, asked } = await mintAll(mem, list.repos);
      const first = failed[0] && { account: await loginOf(failed[0].accountId), reason: failed[0].reason };
      const outcome = { state: first ? 'failing' : 'fresh', account: null, reason: null, ...first, notGranted, notConnected };
      if (first && table.length === 0) {
        mem.view = { ...mem.view, ...outcome };
        return failure(box, mem, first.reason, first.account);
      }
      const ttlSec = tokens.length > 0 ? ttlOf(tokens) : 0;
      const input = encodePushInput({ ttlSec, sshRewrite: list.sshRewrite, tokens, table });
      const report = await push(box, mem, controlPath, paths, script, input);
      const kept = tokens.map((t) => mem.held.get(t.token)).filter(Boolean); // `drop` may have taken some meanwhile
      for (const info of kept) info.doomed = false;
      Object.assign(mem, {
        repos: list.repos,
        connection: connectionOf(box),
        // Of the accounts as they were when this push's tokens were made.
        signature: await signatureOf(box, list, (id) => ({ appId: asked.get(id).creds?.appId, installationId: asked.get(id).installationId })),
        mintedAt,
        view: { ...outcome, renewedAt: nowMs(), report },
      });
      if (first) return failure(box, mem, first.reason, first.account);
      const result = success(mem);
      mem.due = kept.length < tokens.length;
      if (table.length > 0) return result;
      Object.assign(mem.view, { state: 'failing', reason: NO_ACCESS }); // for its operator; not `failure`
      return { ok: false, error: NO_ACCESS };
    } finally {
      await revoke(mem, (info) => info.doomed);
    }
  }

  const cleaned = (id) => repoStore.cleaned(id).catch(() => { throw new Failure('renewal failed'); });

  // The box's list was emptied: our files go, and the store's entry only once the box said so.
  async function remove(box, mem, controlPath, paths) {
    await push(box, mem, controlPath, paths, await scriptFor(false), encodePushInput({ ttlSec: 0, sshRewrite: false, tokens: [], table: [] }));
    homes.delete(controlPath);
    await cleaned(box.id);
    Object.assign(mem, { repos: null, connection: null, signature: null });
    return success(mem);
  }

  // `mode`: 'sync' (only when due, after the backoff), 'kick' (now) or 'setup' (now, whatever the
  // sweep and the setup job say, with the rc lines).
  async function visit(id, mode, paths) {
    const box = latest.get(id);
    if (!box) return { ok: false, error: 'box removed' };
    const mem = memOf(id);
    if (mode !== 'sync') mem.due = true;
    const entry = await repoStore.get(id);
    const listed = entry.repos.length > 0;
    mem.accountIds = new Set(entry.repos.map((r) => r.accountId));

    for (const [token, info] of mem.held) if (info.expiresAtMs <= nowMs()) mem.held.delete(token);
    const all = outgrown(mem, box, entry.repos);
    if (all && mem.held.size > 0) mem.due = true; // also when the list is put back before the next push
    await revoke(mem, (info) => all || info.doomed);

    if (!listed) {
      mem.view = offView();
      mem.overlay = null;
      if (!entry.cleanup) return { ok: false, error: 'no repos' };
    } else if (mem.view.state === 'off') {
      mem.view.state = 'stale'; // nothing was pushed yet
    }
    const unserved = (state, reason) => {
      if (listed) mem.overlay = { state, reason, account: null };
      return { ok: false, error: reason ?? 'box not reachable' };
    };

    const controlPath = await pathOf(box, paths);
    if (!controlPath) return unserved('failing', 'connection not resolved');
    const shared = async (holder) => {
      if (!listed) await cleaned(id);
      mem.due = true;
      await revoke(mem, () => true);
      return unserved('shared', `shares a connection with ${nameOf(holder)}`);
    };
    const holder = await holderOf(box, controlPath, paths);
    if (holder.id !== id) return shared(holder);
    const swept = reach.get(id);
    const reachable = swept?.connection === connectionOf(box) ? swept.ok : mode === 'kick';
    if (mode !== 'setup' && !reachable) {
      mem.due = true;
      return unserved('stale', null);
    }
    const busy = isQuiet(mem, controlPath);
    if (!busy || mode === 'sync') mem.overlay = null;
    if (mode !== 'setup' && setupRunning(id)) return { ok: false, error: 'setup running' };
    if (busy) return { ok: false, error: 'box busy' };
    if (mode === 'sync' && nowMs() < mem.retryAt) return { ok: false, error: 'backing off' };
    const due = !listed || mode !== 'sync' || mem.due || homes.get(controlPath) !== id
      || nowMs() - mem.mintedAt >= RENEW_AFTER_MS
      || mem.signature !== await signatureOf(box, entry, (accountId) => accounts.identityOf(accountId));
    if (!due) return { ok: true };
    try {
      return await (listed ? renew(box, mem, entry, controlPath, paths, mode === 'setup') : remove(box, mem, controlPath, paths));
    } catch (e) {
      if (e instanceof Displaced) return shared(e.holder);
      throw e;
    }
  }

  // A visit in its box's queue. Never throws: { ok: true } | { ok: false, error }.
  function serve(id, mode, paths = new Map()) {
    return boxQueue(id, async () => {
      try {
        return await visit(id, mode, paths);
      } catch (e) {
        const box = latest.get(id);
        const mem = mems.get(id);
        if (e instanceof Postponed || !box || !mem) {
          if (mem) mem.due = true;
          return { ok: false, error: e instanceof Postponed ? e.message : 'box removed' };
        }
        const reason = e instanceof Failure ? e.message : 'renewal failed';
        if (mem.view.state !== 'off' || !(e instanceof Failure)) {
          mem.view = { ...mem.view, state: 'failing', reason, account: null };
          mem.overlay = null;
        }
        return failure(box, mem, reason);
      }
    });
  }

  return {
    async sync(boxes, snapshot) {
      if (syncing) return;
      syncing = true;
      try {
        order = boxes.map((b) => b.id);
        for (const b of boxes) {
          latest.set(b.id, b);
          reach.set(b.id, { connection: connectionOf(b), ok: snapshot?.[b.id]?.reachable === true });
        }
        const paths = new Map();
        await Promise.all([revokeOrphans(), mapWithConcurrency(order, concurrency, (id) => serve(id, 'sync', paths))]);
      } catch {
        log('[tmuxifier] github access: the round after a sweep failed');
      } finally {
        syncing = false;
      }
    },

    async kick(box) {
      latest.set(box.id, box);
      await serve(box.id, 'kick');
    },

    async pushForSetup(box) {
      latest.set(box.id, box);
      const { ok, error } = await serve(box.id, 'setup');
      return ok ? { target: 'github-access', ok } : { target: 'github-access', ok, error };
    },

    status(boxId) {
      const mem = mems.get(boxId);
      const view = mem ? { ...mem.view, ...mem.overlay } : offView();
      if (view.state === 'fresh' && ![...mem.held.values()].some((info) => !info.doomed && info.expiresAtMs > nowMs())) view.state = 'stale';
      return { ...view, notGranted: [...view.notGranted], notConnected: [...view.notConnected], report: view.report && { ...view.report } };
    },

    // An account whose app is suspended or uninstalled is connected all the same, and so is every one
    // while GitHub is down: setup then runs its phase, and records why nothing came of it.
    async wants(boxId) {
      const connected = async (id) => await accounts.credsFor(id)
        || accounts.visible(id).then(() => true, (e) => e?.message !== 'account not connected');
      try {
        const { repos } = await repoStore.get(boxId);
        for (const id of new Set(repos.map((r) => r.accountId))) if (await connected(id)) return true;
      } catch { /* a store that cannot be read wants nothing */ }
      return false;
    },

    async boxRemoved(boxId) {
      latest.delete(boxId); // a visit still waiting or minting ends without a push, and revokes what it made
      reach.delete(boxId);
      order = order?.filter((id) => id !== boxId) ?? null;
      const mem = mems.get(boxId);
      if (!mem) return;
      mems.delete(boxId);
      mem.gone = true;
      await drop(mem, () => true);
    },

    async accountRemoved(accountId) {
      const its = (info) => info.accountId === accountId;
      const users = [...mems].filter(([, mem]) => mem.accountIds.has(accountId) || [...mem.held.values()].some(its));
      await Promise.all(users.map(async ([id, mem]) => {
        const dropIts = async () => {
          await drop(mem, its);
          // A backoff may have been this account's: what is left of the list is served at once.
          if (mem.accountIds.has(accountId)) Object.assign(mem, { due: true, fails: 0, retryAt: 0 });
        };
        // Now, and again behind a renewal that is running: it may have made a token in between.
        await dropIts();
        await boxQueue(id, dropIts);
      }));
    },
  };
}
