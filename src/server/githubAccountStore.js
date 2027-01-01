import path from 'node:path';
import { readJson, writeJson } from './jsonFile.js';
import { MAX_ACCOUNTS, isLogin } from './githubRules.js';

// data/github-accounts.json: { version: 1, accounts: [...] }, 0o600. The connected GitHub
// accounts, one private App each, and the ONLY place an App's private key is persisted.
//
// What must hold:
//
// - The key is sealed by secretBox before it touches disk and stays sealed in memory.
//   `get(id, { withSecret: true })` is the only way it leaves; `list()`, plain `get()`, `add` and
//   `setInstallation` answer with fresh objects that have no `privateKey`.
// - No error or log line carries key material.
// - An account's id is made from its owner's numeric id on GitHub (`gh-<ownerId>`), not at random:
//   there is one account per owner, and the boxes' repo lists name it. So an owner who is connected
//   again, with the same App or a new one, is the account those lists already hold. An id in the
//   file is kept as it is. No migration of older, random ones: none was ever released.
// - A file is not proof: a stored entry that no longer passes the rules, or whose key cannot be
//   opened (a changed cookie secret), is absent, logged once, and left out of the next write.
// - Loaded once, kept in memory, every mutation serialised on one promise chain. A refused or
//   failed mutation leaves memory and file as they were.

const VERSION = 1;
const MAX_TEXT = 100;

const isPositiveInt = (v) => Number.isSafeInteger(v) && v > 0;
const isText = (v) => typeof v === 'string' && v.length > 0 && v.length <= MAX_TEXT;

function check(ok, field) {
  if (!ok) throw new Error(`invalid ${field}`);
}

// The fields an App connection brings, as `add` takes them and as they are read back.
function normalizeApp(raw) {
  const { slug, name, ownerId, ownerLogin, ownerType } = raw ?? {};
  const appId = isPositiveInt(raw?.appId) ? String(raw.appId) : raw?.appId;
  check(typeof appId === 'string' && /^[0-9]+$/.test(appId), 'appId');
  check(isText(slug), 'slug');
  check(isText(name), 'name');
  check(isPositiveInt(ownerId), 'ownerId');
  check(isLogin(ownerLogin), 'ownerLogin');
  check(ownerType === 'User' || ownerType === 'Organization', 'ownerType');
  return { appId, slug, name, ownerId, ownerLogin, ownerType };
}

const isInstallationId = (v) => v === null || isPositiveInt(v);

const redact = ({ privateKey, ...account }) => account;

export function createGithubAccountStore({ dataDir, secretBox, now = () => new Date().toISOString(), makeId = ({ ownerId }) => `gh-${ownerId}`, log = console.error }) {
  const file = path.join(dataDir, 'github-accounts.json');
  let accounts = null; // stored records, `privateKey` sealed
  let loading = null;
  let chain = Promise.resolve();

  function parseStored(raw) {
    check(raw && typeof raw === 'object', 'entry');
    const { id, installationId, createdAt, privateKey } = raw;
    check(typeof id === 'string' && id.length > 0, 'id');
    const app = normalizeApp(raw);
    check(isInstallationId(installationId), 'installationId');
    check(typeof createdAt === 'string', 'createdAt');
    try {
      check(secretBox.open(privateKey).length > 0, 'privateKey');
    } catch {
      throw new Error('its key cannot be opened');
    }
    return { id, ...app, installationId, createdAt, privateKey };
  }

  async function read() {
    const doc = await readJson(file, {
      fallback: { version: VERSION, accounts: [] },
      validate: (v) => Array.isArray(v?.accounts),
    });
    const kept = [];
    for (const raw of doc.accounts) {
      try {
        kept.push(parseStored(raw));
      } catch (e) {
        const which = typeof raw?.id === 'string' ? JSON.stringify(raw.id.slice(0, 64)) : '(no id)';
        log(`[tmuxifier] github accounts: left out stored account ${which}: ${e.message}`);
      }
    }
    accounts = kept;
  }

  // One read however many callers ask at once; a read that failed is tried again next time.
  async function load() {
    if (!accounts) {
      loading ??= read().finally(() => { loading = null; });
      await loading;
    }
    return accounts;
  }

  // Run `fn(current list)` after every earlier mutation. It returns `{ next, result }`; `next`
  // is written and then adopted, and leaving it out changes nothing.
  function mutate(fn) {
    const run = chain.then(async () => {
      const { next, result } = fn(await load());
      if (next) {
        await writeJson(file, { version: VERSION, accounts: next });
        accounts = next;
      }
      return result;
    });
    chain = run.catch(() => {});
    return run;
  }

  return {
    async list() {
      return (await load()).map(redact);
    },
    async get(id, { withSecret = false } = {}) {
      const found = (await load()).find((a) => a.id === id);
      if (!found) return null;
      return withSecret ? { ...found, privateKey: secretBox.open(found.privateKey) } : redact(found);
    },
    async add(spec) {
      return mutate((current) => {
        const app = normalizeApp(spec);
        const key = typeof spec.privateKey === 'string' ? spec.privateKey.replace(/\r\n/g, '\n').trim() : '';
        check(key, 'privateKey');
        if (current.some((a) => a.ownerId === app.ownerId)) throw new Error('already connected');
        if (current.length >= MAX_ACCOUNTS) throw new Error('account limit');
        const record = { id: makeId(app), ...app, installationId: null, createdAt: now(), privateKey: secretBox.seal(key) };
        return { next: [...current, record], result: redact(record) };
      });
    },
    async setInstallation(id, installationId) {
      return mutate((current) => {
        check(isInstallationId(installationId), 'installationId');
        const found = current.find((a) => a.id === id);
        if (!found) return { result: null };
        const record = { ...found, installationId };
        return { next: current.map((a) => (a === found ? record : a)), result: redact(record) };
      });
    },
    async remove(id) {
      return mutate((current) => {
        const next = current.filter((a) => a.id !== id);
        return next.length === current.length ? { result: false } : { next, result: true };
      });
    },
  };
}
