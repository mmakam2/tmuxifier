// The Edit Box modal's "Repos" section (Repos tab): which GitHub repos the box may reach, at
// Read or Write, and how the access stands. Same contract as agentWorkersSection.ts: `element`
// goes into the modal body, `commit(boxId)` is awaited by the save handler after the box itself
// is saved, `changed()` marks the tab. Words and choices are in githubView.ts.
//
// Until the box's list and the accounts' repos have loaded (or when either failed) commit does
// nothing: it must never save a list the operator did not see. It sends the PUT only when the
// list or the tick differs from what was loaded; a refusal is thrown behind the "Box saved,
// but…" prefix. A stored repo whose account is gone or cannot be read stays listed under its
// stored name. Repo names, logins and error words are foreign text: set as text only.
import type { Box } from './api';
import { el } from './dom';
import { ghApi, type BoxRepo, type BoxRepoSettings, type BoxRepoView, type GithubRepos } from './github';
import { addBlocked, filterGroups, pickerEmptyText, pickerGroups, reposChanged, rowNote, statusLine, statusNotes } from './githubView';

const copy = ({ repos, sshRewrite }: BoxRepoSettings): BoxRepoSettings => ({ repos: repos.map((r) => ({ ...r })), sshRewrite });

export function createGithubReposSection(box: Box) {
  const section = el('section', { class: 'gh-repos' });
  const eyebrow = () => el('div', { class: 'pve-eyebrow' }, ['Repos']);
  section.append(eyebrow(), el('div', { class: 'pve-sub' }, ['Loading repos…']));

  let loaded: BoxRepoSettings | null = null;
  let draft: BoxRepoSettings | null = null;

  function render(view: BoxRepoView, available: GithubRepos) {
    loaded = copy(view);
    draft = copy(view);

    const list = el('div', { class: 'gh-repo-list' });
    const addBtn = el('button', { type: 'button', class: 'pve-btn gh-add', 'aria-expanded': 'false' }, ['Add repo']);
    const blocked = el('span', { class: 'pve-sub' });
    const filter = el('input', { type: 'text', class: 'wk-input', placeholder: 'Filter', 'aria-label': 'Filter repos', spellcheck: 'false', autocomplete: 'off' });
    const options = el('div', { class: 'gh-options' });
    const picker = el('div', { class: 'gh-picker' }, [filter, options]);
    picker.hidden = true;

    const openPicker = (open: boolean) => {
      picker.hidden = !open;
      addBtn.setAttribute('aria-expanded', String(open));
    };

    const paintOptions = () => {
      const groups = filterGroups(pickerGroups(available, draft!.repos), filter.value);
      const empty = pickerEmptyText(available, draft!.repos, filter.value);
      options.replaceChildren(...groups.map((g) => el('div', { class: 'gh-group' }, [
        el('div', { class: 'pve-sub' }, [g.ownerLogin]),
        ...(g.error ? [el('div', { class: 'gh-line bad' }, [g.error])] : []),
        ...(g.cut ? [el('div', { class: 'gh-line warn' }, [g.cut])] : []),
        ...g.repos.map((r) => el('button', {
          type: 'button', class: 'gh-pick',
          onclick: () => {
            draft!.repos.push({ ...r, level: 'read' });
            paintRows();
            if (!picker.hidden) filter.focus();
          },
        }, [r.fullName])),
      ])), ...(empty ? [el('div', { class: 'pve-sub' }, [empty])] : []));
    };

    const repoRow = (repo: BoxRepo) => {
      const level = el('select', { 'aria-label': `Access to ${repo.fullName}` }, [
        el('option', { value: 'read' }, ['Read']), el('option', { value: 'write' }, ['Write']),
      ]);
      level.value = repo.level;
      level.addEventListener('change', () => { repo.level = level.value === 'write' ? 'write' : 'read'; });
      const remove = el('button', {
        type: 'button', class: 'gh-remove', 'aria-label': `Remove ${repo.fullName}`,
        onclick: () => { draft!.repos.splice(draft!.repos.indexOf(repo), 1); paintRows(); },
      }, ['×']);
      const note = rowNote(repo, available, view.status);
      return el('div', { class: 'gh-repo' }, [
        el('span', { class: 'gh-repo-name' }, [repo.fullName]), level, remove,
        ...(note ? [el('div', { class: 'gh-row-note' }, [note])] : []),
      ]);
    };

    function paintRows() {
      list.replaceChildren(...draft!.repos.map(repoRow));
      list.hidden = !draft!.repos.length;
      const why = addBlocked(draft!.repos.length);
      addBtn.disabled = why !== null;
      blocked.textContent = why ?? '';
      if (why) openPicker(false);
      paintOptions();
    }

    addBtn.addEventListener('click', () => {
      openPicker(picker.hidden);
      if (!picker.hidden) filter.focus();
    });
    filter.addEventListener('input', paintOptions);
    // Enter in a field of the modal's form would save the box.
    filter.addEventListener('keydown', (e) => { if (e.key === 'Enter') e.preventDefault(); });

    const rewrite = el('input', { type: 'checkbox' });
    rewrite.checked = draft.sshRewrite;
    rewrite.addEventListener('change', () => { draft!.sshRewrite = rewrite.checked; });

    const line = statusLine(view.status, Date.now(), available.accounts.length > 0, view.repos.length);
    paintRows();
    section.replaceChildren(
      eyebrow(),
      list,
      el('div', { class: 'gh-add-row' }, [addBtn, blocked]),
      picker,
      el('label', { class: 'check-field' }, [rewrite, el('span', {}, ['Use this access for git@github.com remotes'])]),
      el('div', { class: `gh-line gh-status ${line.tone}` }, [line.text]),
      ...statusNotes(view.status, view.repos).map((note) => el('div', { class: 'gh-repo-note' }, [note])),
    );
  }

  void Promise.all([ghApi.boxRepos(box.id), ghApi.repos()]).then(([view, available]) => render(view, available), () => {
    section.replaceChildren(eyebrow(), el('div', { class: 'pve-sub' }, ['Repo settings are unavailable']));
  });

  return {
    element: section,
    // Whether Save would send the list: what marks the modal's Repos tab.
    changed: () => !!loaded && !!draft && reposChanged(loaded, draft),
    async commit(boxId: string) {
      if (!loaded || !draft || !reposChanged(loaded, draft)) return;
      try {
        loaded = copy(await ghApi.saveBoxRepos(boxId, draft));
      } catch (error) {
        const why = error instanceof Error && error.message ? error.message : 'request failed';
        // The box is already saved when this runs.
        throw new Error(`Box saved, but the repo settings were not: ${why}`);
      }
    },
  };
}
