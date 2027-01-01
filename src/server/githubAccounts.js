// Repo-scoped GitHub access: the connected accounts, as the routes and the token keeper use them.
// Over the sealed store (githubAccountStore.js) and the API client (githubApi.js).
//
// What must hold:
//
// - Only the owner's installation counts: the one whose account id is the App's owner id and that
//   is not suspended. Every other installation of the App is counted as ignored; its id is never
//   saved and no token or repo list is ever asked of it.
// - `credsFor` is the only method that returns a private key. No other answer and no error
//   carries key material or a token, and nothing here logs.
// - A key that is no RSA private key, which is what an App signs with, is never stored: a pasted one
//   is refused before any request is made, one GitHub sent before the account is saved.
// - Accounts fail alone. Whatever goes wrong in one account's read becomes that row's `error`: what
//   GitHub said, or a fixed text and never the thrown one. `list` and `repos` answer all the same,
//   so the operator can still see, and disconnect, the account that is broken. `error` is always a
//   `GithubError`, also when GitHub was not the cause, and callers treat it as the account's refusal.
// - An account that is connected again has the id it had (githubAccountStore.js). So a disconnect ends
//   the reads that are running: what they find was the old App's.
// - A manifest state is single use, lives one hour, belongs to the browser session that began it,
//   and is gone before the code is exchanged. Of GitHub's answer only the App id, slug, name, key
//   and owner are stored. Pending states are held in memory, at most 20.
// - `list`, `repos` and `visible` share one read per account for 60 s. A read that GitHub refused
//   is not kept, and it says nothing about the installation: the saved id stays.

import crypto from 'node:crypto';
import { GithubError } from './githubApi.js';
import { MAX_ACCOUNTS, buildManifest, isLogin, manifestAction } from './githubRules.js';

const CACHE_MS = 60 * 1000;
const STATE_MS = 60 * 60 * 1000;
const MAX_PENDING = 20;
const KEY_HEADER_RE = /-----BEGIN [A-Z ]*PRIVATE KEY-----/;
const NOT_A_KEY = 'not a private key'; // signAppJwt's words as well
const NOT_SAVED = 'could not save the installation';

function parsePrivateKey(pasted) {
  const key = typeof pasted === 'string' ? pasted.replace(/\r\n/g, '\n').trim() : '';
  try {
    if (!KEY_HEADER_RE.test(key)) throw new Error();
    if (crypto.createPrivateKey(key).asymmetricKeyType !== 'rsa') throw new Error();
  } catch {
    throw new Error(NOT_A_KEY);
  }
  return key;
}

// What an account's row says of a failed read.
function readFailure(e) {
  if (e instanceof GithubError) return e;
  return new GithubError(0, [NOT_A_KEY, NOT_SAVED].includes(e?.message) ? e.message : 'the account could not be read');
}

export function createGithubAccounts({
  store,
  api,
  nowMs = Date.now,
  makeState = () => `tmxgh-${crypto.randomBytes(24).toString('hex')}`,
  makeName = () => `tmuxifier-${crypto.randomBytes(3).toString('hex')}`,
  onDisconnected = async () => {},
}) {
  const cache = new Map(); // account id -> { at, promise }
  const newest = new Map(); // account id -> number of the latest read begun
  const pending = new Map(); // state -> { session, expiresAt }, oldest first

  const invalidate = () => cache.clear();

  const credentials = async (id) => {
    const account = await store.get(id, { withSecret: true });
    return account && { account, creds: { appId: account.appId, privateKey: account.privateKey } };
  };

  // A read begun from now on is the newest of the account.
  const nextRead = (id) => {
    const seq = (newest.get(id) ?? 0) + 1;
    newest.set(id, seq);
    return seq;
  };

  // What GitHub says about one account now. Never throws: a failure is part of the answer (`error`).
  async function readGithub(id, seq) {
    const result = { installationId: null, ignored: 0, repos: null, truncated: false, error: null };
    try {
      const found = await credentials(id);
      if (!found) return result; // disconnected while we were asking
      const { account, creds } = found;
      const installations = await api.listInstallations(creds);
      const own = installations.find((i) => i.account.id === account.ownerId && !i.suspended);
      result.installationId = own?.id ?? null;
      result.ignored = installations.length - (own ? 1 : 0);
      // A read begun after this one knows better.
      if (newest.get(id) === seq && result.installationId !== account.installationId) {
        await store.setInstallation(id, result.installationId).catch(() => { throw new Error(NOT_SAVED); });
      }
      if (own) {
        const { repos, truncated } = await api.listInstallationRepos(creds, own.id);
        result.repos = repos.map((r) => ({ repoId: r.id, fullName: r.fullName, private: r.private }));
        result.truncated = truncated;
      }
    } catch (e) {
      result.error = readFailure(e);
    }
    return result;
  }

  function read(id) {
    const held = cache.get(id);
    if (held && nowMs() - held.at < CACHE_MS) return held.promise;
    const entry = { at: nowMs(), promise: readGithub(id, nextRead(id)) };
    cache.set(id, entry);
    entry.promise.then((result) => { if (result.error && cache.get(id) === entry) cache.delete(id); });
    return entry.promise;
  }

  async function row({ id, ownerLogin, ownerType, name, slug }) {
    const { installationId, ignored, repos, error } = await read(id);
    return {
      id,
      ownerLogin,
      ownerType,
      appName: name,
      appSlug: slug,
      installed: installationId !== null,
      repoCount: repos?.length ?? null,
      ignoredInstallations: ignored,
      error: error?.message ?? null,
    };
  }

  async function add(spec) {
    // The store refuses a second App of one owner; an App that changed owner is caught here.
    if ((await store.list()).some((a) => a.appId === String(spec.appId))) throw new Error('already connected');
    const account = await store.add(spec);
    invalidate();
    return row(account);
  }

  return {
    async list() {
      return Promise.all((await store.list()).map(row));
    },

    async repos() {
      const accounts = await Promise.all((await store.list()).map(async ({ id, ownerLogin }) => {
        const { repos, truncated, error } = await read(id);
        return { accountId: id, ownerLogin, error: error?.message ?? null, truncated, repos: repos ?? [] };
      }));
      return { accounts };
    },

    async visible(accountId) {
      if (!await store.get(accountId)) throw new Error('account not connected');
      const { installationId, repos, error } = await read(accountId);
      if (error) throw error;
      if (installationId === null) throw new Error('app not installed');
      return new Map(repos.map((r) => [r.repoId, r.fullName]));
    },

    async credsFor(accountId) {
      const found = await credentials(accountId);
      if (!found?.account.installationId) return null;
      const { installationId, ownerLogin } = found.account;
      return { creds: found.creds, installationId, ownerLogin };
    },

    // What tells one connection of an account from another, without opening its key; null exactly
    // when `credsFor` is.
    async identityOf(accountId) {
      const account = await store.get(accountId);
      return account?.installationId ? { appId: account.appId, installationId: account.installationId } : null;
    },

    async connectPasted({ appId, privateKey } = {}) {
      const id = typeof appId === 'number' ? String(appId) : appId;
      if (typeof id !== 'string' || !/^[0-9]+$/.test(id)) throw new Error('invalid appId');
      const key = parsePrivateKey(privateKey);
      const app = await api.getApp({ appId: id, privateKey: key });
      return add({
        // GitHub's own id: the digits typed can have zeros in front, and pass for another App's.
        appId: String(app.id), slug: app.slug, name: app.name, privateKey: key,
        ownerId: app.owner.id, ownerLogin: app.owner.login, ownerType: app.owner.type,
      });
    },

    async beginManifest({ org, origin, session }) {
      const owner = org === undefined || org === '' ? null : org;
      if (typeof session !== 'string' || !session) throw new Error('invalid session');
      if (owner !== null && !isLogin(owner)) throw new Error('invalid organization name');
      // Before GitHub makes an App that could not be stored.
      if ((await store.list()).length >= MAX_ACCOUNTS) throw new Error('account limit');
      const now = nowMs();
      for (const [state, entry] of pending) if (entry.expiresAt <= now) pending.delete(state);
      while (pending.size >= MAX_PENDING) pending.delete(pending.keys().next().value);
      const state = makeState();
      pending.set(state, { session, expiresAt: now + STATE_MS });
      return {
        action: `${manifestAction(owner)}?state=${state}`,
        manifest: buildManifest({ name: makeName(), origin }),
        state,
      };
    },

    async finishManifest({ code, state, session }) {
      const entry = pending.get(state);
      if (!entry || entry.expiresAt <= nowMs() || entry.session !== session) throw new Error('bad state');
      pending.delete(state);
      const app = await api.convertManifest(code);
      return add({
        appId: app.appId, slug: app.slug, name: app.name, privateKey: parsePrivateKey(app.privateKey),
        ownerId: app.owner.id, ownerLogin: app.owner.login, ownerType: app.owner.type,
      });
    },

    async disconnect(id) {
      if (!await store.get(id)) return false;
      await onDisconnected(id);
      const removed = await store.remove(id);
      nextRead(id);
      invalidate();
      return removed;
    },

    invalidate,
  };
}
