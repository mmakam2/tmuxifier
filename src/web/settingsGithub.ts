// The GitHub tab of the settings modal: the connected accounts (one private GitHub App each),
// connecting another through GitHub's app manifest form or by pasting an app's id and key, and
// the limits of what scoped access does. The words and checks are in githubView.ts.
//
// Rules: what GitHub named (owner, app, its error words) is set as text only. The pasted key
// leaves the textarea after every attempt and is put nowhere else on the page. Only the account
// list is redrawn, so arming a Disconnect never wipes what is typed in the forms.
import { el, field } from './dom';
import { ghApi, type GithubAccount } from './github';
import { accountLine, installUrl, orgProblem } from './githubView';
import { armReduce, IDLE, ARM_MS, type ArmState } from './arming';

export interface GithubNotice { text: string; ok: boolean }

// Left by the boot handling (main.ts) for the next time the tab is drawn.
let pending: GithubNotice | null = null;
export function setGithubNotice(notice: GithubNotice): void { pending = notice; }

// As settingsDevices.ts: the armed Disconnect and a request in flight outlive one paint, so the
// shell's dispose bumps a generation that every late callback checks.
let gen = 0;
let armTimer: number | undefined;
export function stopGithubWatch(): void {
  window.clearTimeout(armTimer);
  armTimer = undefined;
  gen += 1;
}

const words = (e: unknown): string => (e instanceof Error ? e.message : 'request failed');

// GitHub takes the manifest only as a form the browser itself posts: the page leaves for GitHub.
function postManifest(action: string, manifest: unknown): void {
  const form = el('form', { method: 'post', action, hidden: true }, [
    el('input', { type: 'hidden', name: 'manifest', value: JSON.stringify(manifest) }),
  ]);
  document.body.append(form);
  form.submit();
  form.remove();
}

export async function renderGithubSection(content: HTMLElement): Promise<void> {
  const my = gen;
  const stale = () => my !== gen || content.isConnected === false;
  content.replaceChildren(el('p', { class: 'pve-sub' }, ['Loading…']));
  const notice = pending;

  let accounts: GithubAccount[] = [];
  let max = 0;
  let loadError = '';
  let reads = 0;
  // Only the latest read is kept: a slow Refresh must not bring back a disconnected row.
  const load = async (refresh = false) => {
    const read = ++reads;
    try {
      const answer = await ghApi.accounts(refresh);
      if (read !== reads) return;
      ({ accounts, max } = answer);
      loadError = '';
    } catch (e) { if (read === reads) loadError = words(e); }
  };
  // A notice that reports success follows a convert, so GitHub is read afresh.
  await load(notice?.ok === true);
  if (stale()) return;
  // Taken only once it can be shown: it may be the only copy of a convert's error.
  if (pending === notice) pending = null;

  const noticeLine = el('p', { class: 'gh-notice', role: 'status' });
  const say = (n: GithubNotice | null) => {
    noticeLine.textContent = n?.text ?? '';
    noticeLine.className = n && !n.ok ? 'gh-notice pve-err' : 'gh-notice pve-sub';
    noticeLine.hidden = !n;
  };
  say(notice);

  const list = el('div', { class: 'pve-list' });
  let arm: ArmState = IDLE;
  const removing = new Set<string>(); // accounts whose DELETE is in flight

  const disconnect = (a: GithubAccount) => {
    const out = armReduce(arm, { type: 'click', id: a.id, armable: true });
    arm = out.state;
    window.clearTimeout(armTimer);
    if (!out.fire) {
      armTimer = window.setTimeout(() => { arm = IDLE; if (!stale()) paintList(); }, ARM_MS);
      paintList(a.id);
      return;
    }
    removing.add(a.id);
    paintList();
    void ghApi.disconnect(a.id)
      .then(() => say({ text: `Disconnected ${a.ownerLogin}.`, ok: true }))
      .catch((e) => say({ text: words(e), ok: false }))
      .then(() => load())
      .then(() => { removing.delete(a.id); if (!stale()) paintList(); });
  };

  const accountRow = (a: GithubAccount): HTMLElement => {
    const line = accountLine(a);
    const armed = arm.armed === a.id;
    const button = el('button', { type: 'button', class: armed ? 'danger armed' : 'danger', 'data-account': a.id }, [armed ? 'Really disconnect?' : 'Disconnect']);
    button.disabled = removing.has(a.id);
    button.addEventListener('click', () => disconnect(a));
    return el('div', { class: 'pve-row gh-account' }, [
      el('div', { class: 'gh-id' }, [
        el('div', {}, [el('strong', {}, [a.ownerLogin]), el('span', { class: 'pve-sub' }, [` · ${a.appName}`])]),
        el('div', { class: `gh-line ${line.tone}` }, [line.text]),
        el('a', { href: installUrl(a), target: '_blank', rel: 'noopener noreferrer' }, ['Choose repos on GitHub']),
      ]),
      button,
    ]);
  };

  // --- Connect an account -------------------------------------------------
  const radio = (value: string, label: string, checked: boolean) => {
    const input = el('input', { type: 'radio', name: 'githubOwner', value });
    input.checked = checked;
    return { input, label: el('label', { class: 'check-field' }, [input, el('span', {}, [label])]) };
  };
  const own = radio('own', 'My own account', true);
  const organization = radio('org', 'An organization', false);
  const orgName = el('input', { type: 'text', autocomplete: 'off', spellcheck: 'false', placeholder: 'your-org' });
  const orgField = field('Organization name', orgName);
  orgField.hidden = true;
  for (const r of [own, organization]) r.input.addEventListener('change', () => { orgField.hidden = !organization.input.checked; });
  const connectButton = el('button', { type: 'submit' }, ['Connect']);
  const connectError = el('div', { class: 'pve-err', role: 'alert' });
  const fullNote = el('p', { class: 'pve-sub warn gh-full' });
  const connectForm = el('form', { class: 'pve-group gh-connect', novalidate: true }, [
    el('div', { class: 'pve-eyebrow' }, ['Connect an account']),
    el('p', { class: 'pve-sub' }, ['GitHub creates a private app owned by that account, then brings you back here.']),
    fullNote,
    el('fieldset', { class: 'radio-group' }, [own.label, organization.label]),
    orgField,
    connectError,
    el('div', { class: 'modal-actions' }, [connectButton]),
  ]);

  // --- Paste an app's id and key -------------------------------------------
  const appId = el('input', { type: 'text', inputmode: 'numeric', autocomplete: 'off', required: true });
  const key = el('textarea', { class: 'pve-textarea gh-key', rows: '5', autocomplete: 'off', spellcheck: 'false', required: true });
  const pasteButton = el('button', { type: 'submit', class: 'device-cta' }, ['Add app']);
  const pasteForm = el('form', { class: 'gh-paste' }, [
    el('p', { class: 'pve-sub' }, ['For an app you made by hand, or a GitHub that cannot send your browser back here.']),
    field('App id', appId),
    field('Private key', key),
    el('div', {}, [pasteButton]),
  ]);
  const paste = el('details', { class: 'gh-details' }, [el('summary', {}, ['Paste an app’s id and private key instead']), pasteForm]);

  let busy = false;
  const syncControls = () => {
    const full = max > 0 && accounts.length >= max;
    fullNote.textContent = full ? `${max} accounts are connected, the most Tmuxifier holds. Disconnect one to connect another.` : '';
    fullNote.hidden = !full;
    for (const c of [own.input, organization.input, orgName, appId, key]) c.disabled = full;
    for (const b of [connectButton, pasteButton]) b.disabled = full || busy;
  };
  const setBusy = (on: boolean) => { busy = on; syncControls(); };

  function paintList(focus?: string): void {
    if (loadError) list.replaceChildren(el('div', { class: 'pve-err', role: 'alert' }, [loadError]));
    else if (!accounts.length) list.replaceChildren(el('p', { class: 'pve-sub' }, ['No account connected.']));
    else list.replaceChildren(...accounts.map(accountRow));
    if (focus) list.querySelector<HTMLButtonElement>(`button[data-account="${CSS.escape(focus)}"]`)?.focus();
    syncControls();
  }

  connectForm.addEventListener('submit', (e) => {
    e.preventDefault();
    if (busy) return;
    const org = organization.input.checked ? orgName.value.trim() : null;
    const problem = org === '' ? 'Type the organization’s name.' : orgProblem(org ?? '');
    connectError.textContent = problem ?? '';
    if (problem) return;
    setBusy(true);
    // On success the button stays disabled: the page is on its way to GitHub.
    void ghApi.manifest(org)
      .then((m) => { if (!stale()) postManifest(m.action, m.manifest); })
      .catch((ex) => { connectError.textContent = words(ex); setBusy(false); });
  });

  pasteForm.addEventListener('submit', (e) => {
    e.preventDefault();
    if (busy) return;
    say(null);
    setBusy(true);
    void ghApi.paste(appId.value.trim(), key.value)
      .then(async ({ account }) => {
        say({ text: `Connected ${account.ownerLogin}.`, ok: true });
        appId.value = '';
        await load(true);
      })
      .catch((ex) => say({ text: words(ex), ok: false }))
      .finally(() => {
        key.value = '';
        busy = false;
        if (!stale()) paintList();
      });
  });

  const refreshButton = el('button', { type: 'button', class: 'device-cta' }, ['Refresh']);
  refreshButton.addEventListener('click', () => {
    refreshButton.disabled = true;
    void load(true).then(() => {
      refreshButton.disabled = false;
      if (!stale()) paintList();
    });
  });

  content.replaceChildren(
    el('div', { class: 'gh-head' }, [el('h3', {}, ['GitHub accounts']), refreshButton]),
    el('p', { class: 'pve-sub' }, ['A box given repos holds short-lived GitHub tokens limited to them. Connect the accounts that own those repos.']),
    noticeLine,
    list,
    el('p', { class: 'pve-sub' }, ['The outer limit is GitHub’s: Tmuxifier can never give a box a repo that no connected app is installed on.']),
    connectForm,
    paste,
    el('div', { class: 'pve-group' }, [
      el('div', { class: 'pve-eyebrow' }, ['Remove each box’s own login']),
      el('p', { class: 'pve-sub' }, ['Scoped access only helps once the box’s own logins are gone. On each box:']),
      el('ol', { class: 'gh-steps' }, [
        el('li', {}, ['Run ', el('code', {}, ['gh auth logout']), '.']),
        el('li', {}, ['Revoke that login in GitHub: Settings → Applications → Authorized OAuth Apps → GitHub CLI.']),
        el('li', {}, ['Remove any SSH key of the box from your GitHub account. Tmuxifier cannot see one.']),
      ]),
    ]),
  );
  paintList();
}
