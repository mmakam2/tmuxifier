// Fetch layer for GitHub access: the connected accounts (one private GitHub App each), the
// repos they can see, and the repos one box is given. Every route is browser-session only.
import { jsonFetch, jsonBody } from './http';

export interface GithubAccount {
  id: string; ownerLogin: string; ownerType: 'User' | 'Organization'; appName: string; appSlug: string;
  installed: boolean; repoCount: number | null; ignoredInstallations: number; error: string | null;
}
export interface GithubRepos {
  accounts: {
    accountId: string; ownerLogin: string; error: string | null; truncated: boolean;
    repos: { repoId: number; fullName: string; private: boolean }[];
  }[];
}

export interface BoxRepo { repoId: number; accountId: string; level: 'read' | 'write'; fullName: string }
// What the box said at the last push (parsePushReport, githubBoxPush.js). `pathLine` means only
// that an rc file carries the PATH line, not that the scoped gh comes first on PATH.
export interface PushReport {
  gh: boolean; git: boolean; wrapper: 'installed' | 'foreign' | 'none';
  pathLine: boolean; ownLogin: boolean; include: 'ok' | 'moved' | 'failed';
}
export interface RepoStatus {
  state: 'off' | 'fresh' | 'stale' | 'failing' | 'shared';
  renewedAt: number | null; reason: string | null; account: string | null;
  notGranted: number[]; notConnected: number[]; report: PushReport | null;
}
export interface BoxRepoSettings { repos: BoxRepo[]; sshRewrite: boolean }
export type BoxRepoView = BoxRepoSettings & { status: RepoStatus };

export const ghApi = {
  // `refresh` has the server read GitHub again instead of answering from its 60 s memory.
  accounts(refresh = false) { return jsonFetch<{ accounts: GithubAccount[]; max: number }>(`/api/github/accounts${refresh ? '?refresh=1' : ''}`); },
  manifest(org: string | null) { return jsonFetch<{ action: string; manifest: unknown; state: string }>('/api/github/accounts/manifest', jsonBody('POST', { org })); },
  convert(code: string, state: string) { return jsonFetch<{ account: GithubAccount }>('/api/github/accounts/convert', jsonBody('POST', { code, state })); },
  paste(appId: string, privateKey: string) { return jsonFetch<{ account: GithubAccount }>('/api/github/accounts', jsonBody('POST', { appId, privateKey })); },
  disconnect(id: string) { return jsonFetch<{ ok: boolean }>(`/api/github/accounts/${encodeURIComponent(id)}`, { method: 'DELETE' }); },
  repos() { return jsonFetch<GithubRepos>('/api/github/repos'); },
  boxRepos(boxId: string) { return jsonFetch<BoxRepoView>(`/api/boxes/${encodeURIComponent(boxId)}/repos`); },
  // The whole list, and no name: the server stores GitHub's own. It wants `sshRewrite` every time.
  saveBoxRepos(boxId: string, { repos, sshRewrite }: BoxRepoSettings) {
    const body = { repos: repos.map(({ repoId, accountId, level }) => ({ repoId, accountId, level })), sshRewrite };
    return jsonFetch<BoxRepoView>(`/api/boxes/${encodeURIComponent(boxId)}/repos`, jsonBody('PUT', body));
  },
};
