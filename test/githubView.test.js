import { test, expect } from 'vitest';
import {
  connectReturn, orgProblem, accountLine, installUrl,
  statusLine, statusNotes, pickerGroups, pickerEmptyText, filterGroups, rowNote, reposChanged, addBlocked, OWN_LOGIN_NOTE,
} from '../src/web/githubView.ts';

const account = (over = {}) => ({
  id: 'a1', ownerLogin: 'your-org', ownerType: 'Organization', appName: 'tmuxifier-x', appSlug: 'tmuxifier-x',
  installed: true, repoCount: 3, ignoredInstallations: 0, error: null, ...over,
});

test('connectReturn: the return from GitHub carries a code and a state of our own', () => {
  expect(connectReturn('?code=abc&state=tmxgh-0123')).toEqual({ code: 'abc', state: 'tmxgh-0123' });
});

test('connectReturn: anything else is not a return', () => {
  expect(connectReturn('')).toBeNull();
  expect(connectReturn('?code=abc')).toBeNull();
  expect(connectReturn('?state=tmxgh-0123')).toBeNull();
  expect(connectReturn('?code=abc&state=0123')).toBeNull();
  // An OIDC-style callback query: a state without the prefix.
  expect(connectReturn('?code=4/0AbC&state=eyJvIjoi.sig&scope=openid+email')).toBeNull();
});

test('orgProblem: empty (own account) and a login pass, anything else is a message', () => {
  expect(orgProblem('')).toBeNull();
  expect(orgProblem('your-org')).toBeNull();
  expect(orgProblem('  your-org ')).toBeNull();
  const message = 'Organization name: letters, digits and single hyphens, up to 39';
  expect(orgProblem('a/b')).toBe(message);
  expect(orgProblem('-a')).toBe(message);
  expect(orgProblem('a--b')).toBe(message);
  expect(orgProblem('a'.repeat(40))).toBe(message);
});

test('accountLine: GitHub\'s words when there is an error, before anything else', () => {
  expect(accountLine(account({ error: 'Bad credentials', installed: false, repoCount: null })))
    .toEqual({ text: 'Bad credentials', tone: 'bad' });
});

test('accountLine: an app that is not installed yet', () => {
  expect(accountLine(account({ installed: false, repoCount: null })))
    .toEqual({ text: 'App created. Install it on your-org and choose its repos.', tone: 'warn' });
});

test('accountLine: installed, with and without ignored installations', () => {
  expect(accountLine(account())).toEqual({ text: '3 repos', tone: 'ok' });
  expect(accountLine(account({ ignoredInstallations: 2 })))
    .toEqual({ text: '3 repos, 2 other installations ignored', tone: 'ok' });
});

test('accountLine: singular for a count of one, plural otherwise', () => {
  expect(accountLine(account({ repoCount: 1, ignoredInstallations: 1 })).text).toBe('1 repo, 1 other installation ignored');
  expect(accountLine(account({ repoCount: 0 })).text).toBe('0 repos');
});

test('accountLine: an app not installed on its owner still names the ignored installations', () => {
  const lead = 'App created. Install it on your-org and choose its repos.';
  expect(accountLine(account({ installed: false, repoCount: null, ignoredInstallations: 1 })))
    .toEqual({ text: `${lead} 1 other installation ignored.`, tone: 'warn' });
  expect(accountLine(account({ installed: false, repoCount: null, ignoredInstallations: 2 })).text)
    .toBe(`${lead} 2 other installations ignored.`);
});

test('installUrl: the app\'s installation page on GitHub', () => {
  expect(installUrl(account())).toBe('https://github.com/apps/tmuxifier-x/installations/new');
});

// --- Edit Box → Repos -----------------------------------------------------

const NOW = 1_700_000_000_000;
const status = (over = {}) => ({ state: 'fresh', renewedAt: NOW - 5 * 60_000, reason: null, account: null, notGranted: [], notConnected: [], report: null, ...over });
const report = (over = {}) => ({ gh: true, git: true, wrapper: 'installed', pathLine: true, ownLogin: false, include: 'ok', ...over });
const repo = (over = {}) => ({ repoId: 1, accountId: 'a1', level: 'read', fullName: 'you/billing-api', ...over });
const available = (accounts = [{ accountId: 'a1', ownerLogin: 'you', error: null, truncated: false, repos: [{ repoId: 1, fullName: 'you/billing-api', private: true }, { repoId: 2, fullName: 'you/shared-protos', private: true }] }]) => ({ accounts });

test('statusLine: fresh says how long ago the tokens were renewed', () => {
  expect(statusLine(status(), NOW, true)).toEqual({ text: 'Access fresh, renewed 5 min ago', tone: 'ok' });
  expect(statusLine(status({ renewedAt: NOW - 59_000 }), NOW, true).text).toBe('Access fresh, renewed just now');
  // A browser clock behind the server's is not a negative age.
  expect(statusLine(status({ renewedAt: NOW + 90_000 }), NOW, true).text).toBe('Access fresh, renewed just now');
});

test('statusLine: stale by age, never reached, or with the keeper\'s reason', () => {
  expect(statusLine(status({ state: 'stale', renewedAt: NOW - 61 * 60_000 }), NOW, true))
    .toEqual({ text: 'Stale: the box has not been reached since 61 min ago', tone: 'warn' });
  expect(statusLine(status({ state: 'stale', renewedAt: null }), NOW, true).text).toBe('Stale: the box has not been reached yet');
  expect(statusLine(status({ state: 'stale', renewedAt: null, reason: 'box busy' }), NOW, true).text).toBe('Stale: box busy');
});

test('statusLine: failing names the reason and the account when there is one', () => {
  expect(statusLine(status({ state: 'failing', reason: 'Bad credentials', account: 'your-org' }), NOW, true))
    .toEqual({ text: 'Failing: Bad credentials (your-org)', tone: 'bad' });
  expect(statusLine(status({ state: 'failing', reason: 'no repo has access' }), NOW, true).text).toBe('Failing: no repo has access');
});

test('statusLine: shared is the reason, off depends on whether an account is connected', () => {
  expect(statusLine(status({ state: 'shared', reason: 'shares a connection with db' }), NOW, true))
    .toEqual({ text: 'shares a connection with db', tone: 'warn' });
  expect(statusLine(status({ state: 'off', renewedAt: null }), NOW, true, 0)).toEqual({ text: 'No repos', tone: 'off' });
  expect(statusLine(status({ state: 'off', renewedAt: null }), NOW, false, 0))
    .toEqual({ text: 'No GitHub account connected (Settings → GitHub)', tone: 'off' });
  // A saved list the keeper has not visited since a restart is not "No repos".
  for (const accounts of [true, false]) {
    expect(statusLine(status({ state: 'off', renewedAt: null }), NOW, accounts, 2)).toEqual({ text: 'Not renewed yet', tone: 'off' });
  }
});

test('statusNotes: nothing to say for a clean report or none', () => {
  expect(statusNotes(status(), [repo()])).toEqual([]);
  expect(statusNotes(status({ report: report() }), [repo()])).toEqual([]);
  expect(statusNotes(status({ report: report({ include: 'moved' }) }), [repo()])).toEqual([]);
});

test('statusNotes: what the box reported', () => {
  const notes = (over) => statusNotes(status({ report: report(over) }), [repo()]);
  expect(notes({ wrapper: 'foreign' })).toEqual(['Another gh sits at ~/.local/bin/gh; the scoped gh was not installed.']);
  expect(notes({ wrapper: 'none' })).toEqual(['The scoped gh could not be installed on this box.']);
  expect(notes({ wrapper: 'none', gh: false, pathLine: false })).toEqual([]);
  expect(notes({ pathLine: false })).toEqual(['Rerun setup to put the scoped gh on PATH.']);
  expect(notes({ pathLine: false, gh: false, wrapper: 'none' })).toEqual([]);
  // A rerun of setup gives no scoped gh where there is none of ours to put on PATH.
  expect(notes({ pathLine: false, wrapper: 'foreign' })).toEqual(['Another gh sits at ~/.local/bin/gh; the scoped gh was not installed.']);
  expect(notes({ pathLine: false, wrapper: 'none' })).toEqual(['The scoped gh could not be installed on this box.']);
  expect(notes({ ownLogin: true })).toEqual([OWN_LOGIN_NOTE]);
  expect(OWN_LOGIN_NOTE).toBe('This box still has its own GitHub login.');
  expect(notes({ include: 'failed' })).toEqual(['~/.gitconfig could not be written; git is not using this access.']);
});

test('statusNotes: a line for each repo left out, by name', () => {
  const repos = [repo(), repo({ repoId: 2, fullName: 'you/shared-protos' })];
  expect(statusNotes(status({ notGranted: [2], notConnected: [1, 99] }), repos))
    .toEqual(['you/shared-protos: not granted to the app', 'you/billing-api: account not connected']);
});

test('pickerGroups leaves out chosen repos and keeps a failed account with its error', () => {
  const list = available([
    ...available().accounts,
    { accountId: 'a2', ownerLogin: 'your-org', error: 'Bad credentials', truncated: false, repos: [] },
    { accountId: 'a3', ownerLogin: 'empty', error: null, truncated: false, repos: [] },
  ]);
  expect(pickerGroups(list, [repo()])).toEqual([
    { ownerLogin: 'you', error: null, cut: null, repos: [{ repoId: 2, accountId: 'a1', fullName: 'you/shared-protos' }] },
    { ownerLogin: 'your-org', error: 'Bad credentials', cut: null, repos: [] },
  ]);
});

test('pickerGroups says when an account\'s list was cut off, whatever is left of it', () => {
  const account = { ...available().accounts[0], truncated: true };
  const cut = 'Only the first 1000 repos of you are listed.';
  expect(pickerGroups(available([account]), []).map((g) => [g.cut, g.repos.length])).toEqual([[cut, 2]]);
  // All of the listed ones chosen, or none that the filter matches: the one looked for may be past the cut.
  const all = [repo(), repo({ repoId: 2 })];
  expect(pickerGroups(available([account]), all)).toEqual([{ ownerLogin: 'you', error: null, cut, repos: [] }]);
  expect(filterGroups(pickerGroups(available([account]), []), 'zzz')).toEqual([{ ownerLogin: 'you', error: null, cut, repos: [] }]);
  expect(pickerEmptyText(available([account]), [], 'zzz')).toBe('No repo matches');
  // An account that could not be read says that, and nothing about a list.
  expect(pickerGroups(available([{ ...account, error: 'Bad credentials' }]), [])[0].cut).toBeNull();
});

test('filterGroups matches part of a name in any case and keeps the errors', () => {
  const groups = [...pickerGroups(available(), []), { ownerLogin: 'your-org', error: 'Bad credentials', cut: null, repos: [] }];
  expect(filterGroups(groups, ' PROTOS ').map((g) => [g.ownerLogin, g.repos.map((r) => r.repoId)]))
    .toEqual([['you', [2]], ['your-org', []]]);
  expect(filterGroups(groups, 'zzz').map((g) => g.ownerLogin)).toEqual(['your-org']);
  expect(filterGroups(groups, '')).toEqual(groups);
});

test('rowNote: why a stored repo has no access, unless the status already says it', () => {
  expect(rowNote(repo(), available(), status())).toBeNull();
  expect(rowNote(repo({ accountId: 'gone' }), available(), status())).toBe('account not connected');
  expect(rowNote(repo({ accountId: 'gone' }), available(), status({ notConnected: [1] }))).toBeNull();
  expect(rowNote(repo({ repoId: 9 }), available(), status())).toBe('not granted to the app');
  expect(rowNote(repo({ repoId: 9 }), available(), status({ notGranted: [9] }))).toBeNull();
  const one = (over) => available([{ accountId: 'a1', ownerLogin: 'you', error: null, truncated: false, repos: [], ...over }]);
  expect(rowNote(repo(), one({ error: 'Bad credentials' }), status())).toBe('Bad credentials');
  expect(rowNote(repo(), one({}), status())).toBe('app not installed, or no repo granted to it');
  // A cut-off list proves nothing about a repo missing from it.
  expect(rowNote(repo({ repoId: 9 }), one({ truncated: true, repos: [{ repoId: 1, fullName: 'you/billing-api', private: true }] }), status())).toBeNull();
});

test('reposChanged: an added repo, a level, the tick; not an equal copy', () => {
  const a = { repos: [repo()], sshRewrite: true };
  const copy = () => ({ repos: a.repos.map((r) => ({ ...r })), sshRewrite: true });
  expect(reposChanged(a, copy())).toBe(false);
  expect(reposChanged(a, { ...copy(), repos: [repo(), repo({ repoId: 2 })] })).toBe(true);
  expect(reposChanged(a, { ...copy(), repos: [] })).toBe(true);
  expect(reposChanged(a, { ...copy(), repos: [repo({ level: 'write' })] })).toBe(true);
  expect(reposChanged(a, { ...copy(), repos: [repo({ repoId: 2 })] })).toBe(true);
  expect(reposChanged(a, { ...copy(), sshRewrite: false })).toBe(true);
  // Removed and added again at the same level: nothing to save.
  const two = { repos: [repo(), repo({ repoId: 2 })], sshRewrite: true };
  expect(reposChanged(two, { ...two, repos: [...two.repos].reverse() })).toBe(false);
});

test('addBlocked: the 51st repo is refused with the reason', () => {
  expect(addBlocked(49)).toBeNull();
  expect(addBlocked(50)).toBe('At most 50 repos per box');
});

test('pickerEmptyText: a filter that matches nothing is not an empty picker', () => {
  const list = available();
  expect(pickerEmptyText(list, [], '')).toBeNull();
  expect(pickerEmptyText(list, [], 'proto')).toBeNull();
  expect(pickerEmptyText(list, [], 'zzz')).toBe('No repo matches');
  const all = [repo(), repo({ repoId: 2 })];
  expect(pickerEmptyText(list, all, '')).toBe('No repo to add');
  expect(pickerEmptyText(list, all, 'zzz')).toBe('No repo to add');
  // An account that failed stays listed with its error; the line about repos still shows.
  const failed = available([...list.accounts, { accountId: 'a2', ownerLogin: 'your-org', error: 'Bad credentials', truncated: false, repos: [] }]);
  expect(pickerEmptyText(failed, [], 'zzz')).toBe('No repo matches');
});
