// The pure half of Settings → GitHub (settingsGithub.ts) and of Edit Box's Repos section
// (githubReposSection.ts): what counts as the browser coming back from GitHub's app manifest
// page, the words for one connected account, and the words and choices for a box's repos. No
// DOM here (vitest has none).
import type { BoxRepo, BoxRepoSettings, GithubAccount, GithubRepos, RepoStatus } from './github';

// The server's prefix for the manifest flow's state. Other `?code&state` queries are not ours.
const STATE_PREFIX = 'tmxgh-';
// GitHub's login rule, as the server holds it (githubRules.js `isLogin`).
const LOGIN_RE = /^[A-Za-z0-9]+(?:-[A-Za-z0-9]+)*$/;

export function connectReturn(search: string): { code: string; state: string } | null {
  const q = new URLSearchParams(search);
  const code = q.get('code');
  const state = q.get('state');
  return code && state?.startsWith(STATE_PREFIX) ? { code, state } : null;
}

export function orgProblem(text: string): string | null {
  const name = text.trim();
  if (!name || (name.length <= 39 && LOGIN_RE.test(name))) return null;
  return 'Organization name: letters, digits and single hyphens, up to 39';
}

const count = (n: number | null, word: string): string => `${n} ${word}${n === 1 ? '' : 's'}`;

export function accountLine(a: GithubAccount): { text: string; tone: 'ok' | 'warn' | 'bad' } {
  if (a.error) return { text: a.error, tone: 'bad' };
  const ignored = a.ignoredInstallations > 0 ? count(a.ignoredInstallations, 'other installation') + ' ignored' : '';
  if (!a.installed) {
    const text = `App created. Install it on ${a.ownerLogin} and choose its repos.`;
    return { text: ignored ? `${text} ${ignored}.` : text, tone: 'warn' };
  }
  return { text: `${count(a.repoCount, 'repo')}${ignored ? `, ${ignored}` : ''}`, tone: 'ok' };
}

export function installUrl(a: GithubAccount): string {
  return `https://github.com/apps/${encodeURIComponent(a.appSlug)}/installations/new`;
}

// --- A box's repos ----------------------------------------------------------

// The server's limit (githubRules.js MAX_REPOS_PER_BOX).
const MAX_BOX_REPOS = 50;

export function addBlocked(chosen: number): string | null {
  return chosen >= MAX_BOX_REPOS ? `At most ${MAX_BOX_REPOS} repos per box` : null;
}

const ago = (thenMs: number, nowMs: number): string => {
  const min = Math.floor((nowMs - thenMs) / 60_000);
  return min < 1 ? 'just now' : `${min} min ago`;
};

// `listed` is the number of repos in the list the server holds, not in the unsaved one.
export function statusLine(s: RepoStatus, nowMs: number, hasAccounts: boolean, listed: number): { text: string; tone: 'ok' | 'warn' | 'bad' | 'off' } {
  switch (s.state) {
    case 'fresh':
      return { text: s.renewedAt === null ? 'Access fresh' : `Access fresh, renewed ${ago(s.renewedAt, nowMs)}`, tone: 'ok' };
    case 'stale': {
      const why = s.reason
        ?? (s.renewedAt === null ? 'the box has not been reached yet' : `the box has not been reached since ${ago(s.renewedAt, nowMs)}`);
      return { text: `Stale: ${why}`, tone: 'warn' };
    }
    case 'failing':
      return { text: `Failing: ${s.reason}${s.account ? ` (${s.account})` : ''}`, tone: 'bad' };
    case 'shared':
      return { text: s.reason ?? 'Shares a connection with another box', tone: 'warn' };
    default:
      // Off with a saved list: the keeper has not visited the box since the server started.
      if (listed) return { text: 'Not renewed yet', tone: 'off' };
      return { text: hasAccounts ? 'No repos' : 'No GitHub account connected (Settings → GitHub)', tone: 'off' };
  }
}

export const OWN_LOGIN_NOTE = 'This box still has its own GitHub login.';

export function statusNotes(s: RepoStatus, repos: BoxRepo[]): string[] {
  const notes: string[] = [];
  const r = s.report;
  if (r?.wrapper === 'foreign') notes.push('Another gh sits at ~/.local/bin/gh; the scoped gh was not installed.');
  if (r?.wrapper === 'none' && r.gh) notes.push('The scoped gh could not be installed on this box.');
  if (r?.wrapper === 'installed' && !r.pathLine) notes.push('Rerun setup to put the scoped gh on PATH.');
  if (r?.ownLogin) notes.push(OWN_LOGIN_NOTE);
  if (r?.include === 'failed') notes.push('~/.gitconfig could not be written; git is not using this access.');
  const each = (ids: number[], why: string) => {
    for (const id of ids) {
      const repo = repos.find((x) => x.repoId === id);
      if (repo) notes.push(`${repo.fullName}: ${why}`);
    }
  };
  each(s.notGranted, 'not granted to the app');
  each(s.notConnected, 'account not connected');
  return notes;
}

// Why a stored repo gets no access, as the account list shows it, for the repo's own row. Null
// when there is nothing to say, or the status already names the repo (statusNotes).
export function rowNote(repo: BoxRepo, available: GithubRepos, s: RepoStatus): string | null {
  if (s.notGranted.includes(repo.repoId) || s.notConnected.includes(repo.repoId)) return null;
  const account = available.accounts.find((a) => a.accountId === repo.accountId);
  if (!account) return 'account not connected';
  if (account.error) return account.error;
  if (account.truncated || account.repos.some((r) => r.repoId === repo.repoId)) return null;
  // GitHub's list reads the same for both.
  return account.repos.length ? 'not granted to the app' : 'app not installed, or no repo granted to it';
}

export interface PickerGroup {
  ownerLogin: string; error: string | null;
  cut: string | null; // that the server read only a part of the account's repos
  repos: { repoId: number; accountId: string; fullName: string }[];
}

const worthShowing = (g: PickerGroup): boolean => !!(g.error || g.cut || g.repos.length);

// What "Add repo" offers: each account's repos the box does not have yet. An account that could
// not be read stays, with its error, and one whose list was cut off, since the repo looked for may
// be past the cut; any other with nothing left to offer is left out. 1000: githubApi.js's limit.
export function pickerGroups(available: GithubRepos, chosen: BoxRepo[]): PickerGroup[] {
  const taken = new Set(chosen.map((r) => r.repoId));
  return available.accounts
    .map(({ accountId, ownerLogin, error, truncated, repos }) => ({
      ownerLogin,
      error,
      cut: truncated && !error ? `Only the first 1000 repos of ${ownerLogin} are listed.` : null,
      repos: error ? [] : repos.filter((r) => !taken.has(r.repoId)).map(({ repoId, fullName }) => ({ repoId, accountId, fullName })),
    }))
    .filter(worthShowing);
}

export function filterGroups(groups: PickerGroup[], text: string): PickerGroup[] {
  const q = text.trim().toLowerCase();
  if (!q) return groups;
  return groups
    .map((g) => ({ ...g, repos: g.repos.filter((r) => r.fullName.toLowerCase().includes(q)) }))
    .filter(worthShowing);
}

// The picker's line when it offers no repo, else null. An account's error, or the line about its
// cut-off list, may show above it.
export function pickerEmptyText(available: GithubRepos, chosen: BoxRepo[], filter: string): string | null {
  const groups = pickerGroups(available, chosen);
  if (filterGroups(groups, filter).some((g) => g.repos.length)) return null;
  return filter.trim() && groups.some((g) => g.repos.length) ? 'No repo matches' : 'No repo to add';
}

// Whether Save has something to send. Names are GitHub's and order means nothing to the box.
export function reposChanged(a: BoxRepoSettings, b: BoxRepoSettings): boolean {
  if (a.sshRewrite !== b.sshRewrite || a.repos.length !== b.repos.length) return true;
  const had = new Map(a.repos.map((r) => [r.repoId, `${r.accountId} ${r.level}`]));
  return b.repos.some((r) => had.get(r.repoId) !== `${r.accountId} ${r.level}`);
}
