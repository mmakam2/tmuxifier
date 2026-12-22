import { test, expect, type Locator, type Page } from '@playwright/test';
import { execFileSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { markerDir, now, onBox, writePaneMarker } from './agentPaneBox';

// Agent messaging end to end (design 6.4, 6.5, 6.11): the Edit Box modal's policy section, the
// Messages drawer with a thread view and Stop, and the Refused tab, against the real server,
// the real forward and the isolated sshd fixture (test/helpers/localBox.js).
//
// A message is sent "from the box" exactly as tmx would: curl on the box, over ssh, against the
// forwarded socket ~/.tmuxifier-mail/sock (form fields session, to, body), the way
// test/agentMailForward.integration.test.js drives it. "Running an agent" is a pane that reads
// as `claude` and carries its own marker in the fixture home's ~/.tmuxifier-agent (agent state
// is per pane, see agentPaneBox.ts), read by the server's 2 s status sweep; a marker for a
// session no live agent pane belongs to speaks for nothing.
//
// The one fixture fact that shapes this file: localhost, db-primary and untagged-worker are
// three ssh aliases of ONE fixture account and home, so every box with a messaging switch on
// forwards onto the SAME box-side path, ~/.tmuxifier-mail/sock (a known limitation of this
// version: two entries for one machine fight over one socket). Here it is worse than "the last
// forward wins": the three aliases share one HostName, port and user, so their ControlPath (%C)
// is the same and they share ONE ControlMaster. On a shared master the second `-O forward` for
// that path routes to the FIRST box's listener (so it never verifies), and its failure path
// (`rm -f` of the box-side file, then `-O cancel`) leaves no listener behind at all: with two box
// entries switched on, nobody's socket works. The forward keeper now refuses the second entry on
// a shared master (state `error`, `shares a connection with <first box>`) and leaves the first
// one's socket alone; the last test here pins that. The other tests that send from the box
// switch on localhost alone: the drawer
// thread is between two sessions of localhost (send and receive on, no list entry, design 6.2),
// and the refusal is a send localhost is not allowed. The cross-box pair is covered where it
// needs no working socket: the policy editor test's pair lines. The thread's participants are
// asserted through the API, which proves the attribution rather than assuming it. Every test
// starts and ends with every box's policy empty and every forward torn down (status `off`).

const cfg = process.env.E2E_SSH_CONFIG!;
const host = process.env.E2E_BOX_HOST!;
const boxSession = process.env.E2E_BOX_SESSION!; // every seeded box's configured session
const LABELS = ['localhost', 'db-primary', 'untagged-worker'] as const;
type Label = typeof LABELS[number];
const OFF = { send: false, sendTo: [], receive: false, receiveFrom: [] };

async function login(page: Page) {
  await page.goto('/');
  await page.fill('#pw', 'e2e');
  await page.click('button:has-text("Unlock")');
  await expect(page.locator('.box .name', { hasText: 'localhost' })).toBeVisible({ timeout: 10000 });
}

async function openEditModal(page: Page, label = 'localhost') {
  await page.locator('.box', { has: page.locator('.name', { hasText: new RegExp(`^${label}$`) }) }).first().locator('.edit').click();
  await expect(page.getByRole('heading', { name: 'Edit box' })).toBeVisible();
  // Agent messaging and agent workers are on the modal's Agents tab.
  await page.getByRole('tab', { name: /^Agents/ }).click();
  return page.locator('.modal.box-modal');
}

async function cancelModal(page: Page) {
  await page.getByRole('button', { name: 'Cancel' }).click();
  await expect(page.getByRole('heading', { name: 'Edit box' })).toHaveCount(0);
}

async function boxIds(page: Page): Promise<Record<Label, string>> {
  const res = await page.request.get('/api/boxes');
  expect(res.ok()).toBeTruthy();
  const boxes = (await res.json()) as { id: string; label: string }[];
  const out = {} as Record<Label, string>;
  for (const label of LABELS) {
    const b = boxes.find((x) => x.label === label);
    expect(b, `seeded box ${label}`).toBeTruthy();
    out[label] = b!.id;
  }
  return out;
}

async function boxRecord(page: Page, id: string) {
  const res = await page.request.get('/api/boxes');
  expect(res.ok()).toBeTruthy();
  return ((await res.json()) as { id: string; user?: string }[]).find((b) => b.id === id)!;
}

async function putMail(page: Page, id: string, data: object) {
  const res = await page.request.put(`/api/boxes/${id}/mail`, { data });
  expect(res.status(), await res.text()).toBe(200);
}

async function mailView(page: Page, id: string) {
  const res = await page.request.get(`/api/boxes/${id}/mail`);
  expect(res.ok()).toBeTruthy();
  return res.json();
}

async function waitMailState(page: Page, id: string, state: string, timeout = 30000) {
  try {
    await expect.poll(async () => (await mailView(page, id)).status.state, { timeout, intervals: [250, 500, 1000] }).toBe(state);
  } catch (e) {
    throw new Error(`messaging status of ${id} never read ${state}: ${JSON.stringify((await mailView(page, id)).status)}\n${(e as Error).message}`);
  }
}

// Every box back to an empty policy, and every forward torn down. Used before and after each test.
async function resetMail(page: Page, ids: Record<Label, string>) {
  for (const label of LABELS) await putMail(page, ids[label], OFF);
  for (const label of LABELS) await waitMailState(page, ids[label], 'off');
}

// A session running an agent, as the server reads one: a pane that reads as `claude` (tmux's
// pane_current_command is argv[0]'s basename) and a five-field marker for that pane. `keep` is
// a session the fixture owns (the configured one: later specs attach to it), which goes back to
// a login shell instead of being killed. Returns the pane's id.
const agents = new Map<string, { pane: string; keep: boolean }>();
function startAgent(session: string, state: string, cause: string, keep = false): string {
  onBox(`tmux has-session -t '=${session}' 2>/dev/null || tmux new-session -d -s '${session}'`);
  onBox(`tmux respawn-pane -k -t '=${session}:' bash -c 'exec -a claude sleep 600'`);
  const pane = onBox(`tmux display-message -p -t '=${session}:' '#{pane_id}'`).trim();
  writePaneMarker(session, pane, state, now(), cause);
  agents.set(session, { pane, keep });
  return pane;
}

function stopAgent(session: string) {
  const a = agents.get(session);
  if (!a) return;
  agents.delete(session);
  fs.rmSync(path.join(markerDir(), `${session}${a.pane}`), { force: true });
  try {
    onBox(a.keep
      ? `tmux respawn-pane -k -t '=${session}:' "$(tmux show-options -gv default-shell)" -l`
      : `tmux kill-session -t '=${session}'`);
  } catch { /* gone */ }
}

// Until the server's own snapshot of `id` (what the mail hub reads: its pane marks) holds these
// sessions' states.
async function waitMarks(page: Page, id: string, want: Record<string, string>) {
  await expect.poll(async () => {
    const res = await page.request.get(`/api/status?box=${encodeURIComponent(id)}`);
    const marks: { session: string; state: string }[] = Object.values((await res.json())?.[id]?.paneMarks ?? {});
    return Object.fromEntries(Object.keys(want).map((s) => [s, marks.find((m) => m.session === s)?.state ?? null]));
  }, { timeout: 30000, intervals: [500, 1000] }).toEqual(want);
}

// POST /v1/threads through the box-side socket, as tmx does. Every value is a constant of this
// file (single-quoted into the box's login shell). Returns the HTTP code and the text answer.
function sendFromBox(session: string, to: string, body: string, extra: Record<string, string> = {}): { code: number; text: string } {
  const q = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;
  const cmd = `curl -s -m 10 -w '\\n%{http_code}' --unix-socket "$HOME/.tmuxifier-mail/sock" `
    + `--data-urlencode ${q(`session=${session}`)} --data-urlencode ${q(`to=${to}`)} --data-urlencode ${q(`body=${body}`)} `
    + Object.entries(extra).map(([k, v]) => `--data-urlencode ${q(`${k}=${v}`)} `).join('')
    + 'http://mail/v1/threads';
  let out: string;
  try {
    out = execFileSync('ssh', ['-F', cfg, host, cmd], { encoding: 'utf8', timeout: 20000 });
  } catch (e) {
    const x = e as { status?: number | null; signal?: string | null; stdout?: string; stderr?: string };
    throw new Error(`ssh to the box failed (exit ${x.status ?? 'none'}${x.signal ? `, ${x.signal}` : ''})\nstdout: ${x.stdout ?? ''}\nstderr: ${x.stderr ?? ''}`);
  }
  const cut = out.lastIndexOf('\n');
  return { code: Number(out.slice(cut + 1).trim()), text: out.slice(0, cut).replace(/\n$/, '') };
}

// tmx itself, the asset this checkout ships, run on the box the way an agent runs it. It is put at
// a path of this file's own in the fixture home, not setup's ~/.local/bin/tmx: whether a setup
// spec ran first decides whether that one exists (and setup refuses to replace a tmx that is not
// its own link). TMUXIFIER_MAIL_PANE names the calling pane, which needs no $TMUX (design 6.9).
const TMX_ASSET = fileURLToPath(new URL('../../src/server/assets/tmuxifier-mail.sh', import.meta.url));
const tmxDir = () => path.join(process.env.E2E_BOX_HOME!, 'e2e-tmx');

function installTmx(): string {
  fs.mkdirSync(tmxDir(), { recursive: true, mode: 0o700 });
  const file = path.join(tmxDir(), 'tmx');
  fs.copyFileSync(TMX_ASSET, file);
  fs.chmodSync(file, 0o700);
  return file;
}

// Runs `tmx <args>` on the box as the agent in `pane`. Every argument is single-quoted into the
// box's login shell. Returns the exit status and both streams; never throws for a non-zero exit.
function tmxOnBox(tmx: string, pane: string, args: string[]): { status: number; out: string; err: string } {
  const q = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;
  const cmd = `TMUXIFIER_MAIL_PANE=${q(pane)} ${q(tmx)} ${args.map(q).join(' ')}`;
  try {
    const out = execFileSync('ssh', ['-F', cfg, host, cmd], { encoding: 'utf8', timeout: 60000, stdio: ['ignore', 'pipe', 'pipe'] });
    return { status: 0, out, err: '' };
  } catch (e) {
    const x = e as { status?: number | null; signal?: string | null; stdout?: string; stderr?: string };
    if (typeof x.status !== 'number') throw new Error(`ssh to the box failed (${x.signal ?? 'no status'})\nstderr: ${x.stderr ?? ''}`);
    return { status: x.status, out: x.stdout ?? '', err: x.stderr ?? '' };
  }
}

// POST /v1/files through the box-side socket with the name as given: the listener's own answer to
// a name tmx would already have refused. Returns the HTTP code.
function uploadFromBox(session: string, name: string, file: string): number {
  const q = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;
  const cmd = `curl -s -m 10 -o /dev/null -w '%{http_code}' --unix-socket "$HOME/.tmuxifier-mail/sock" `
    + `-H 'Content-Type: application/octet-stream' -H ${q(`X-Mail-Session: ${session}`)} -H ${q(`X-Mail-Name: ${name}`)} `
    + `--data-binary @- http://mail/v1/files < ${q(file)}`;
  return Number(execFileSync('ssh', ['-F', cfg, host, cmd], { encoding: 'utf8', timeout: 20000 }).trim());
}

interface FileListEntry { id: string; name: string; threadId: string; fetchCount: number }
async function filesApi(page: Page): Promise<FileListEntry[]> {
  const res = await page.request.get('/api/mail/files');
  expect(res.status(), await res.text()).toBe(200);
  return (await res.json()).files;
}

// Until the server has sampled `id` on `n` more status sweeps (2 s apart in e2e).
async function waitSweeps(page: Page, id: string, n: number) {
  const last = async () => {
    const series = (await (await page.request.get(`/api/health/series?box=${encodeURIComponent(id)}`)).json())?.[id] ?? [];
    return Number(series.at(-1)?.t) || 0;
  };
  const t0 = await last();
  await expect.poll(async () => (await last()) - t0, { timeout: 30000, intervals: [500, 1000] }).toBeGreaterThanOrEqual(n * 2000 - 500);
}

const textOf = (page: Page, selector: string) => page.locator(selector).first().evaluate((n) => n.textContent);

// The Messages key is a row of the rail's ledger, under Events. (It was an icon key in the brand
// row while the rail had a keypad, where a fifth key took a whole row; a list takes one more row.)
test('the Messages key is a row of the ledger, lit while its drawer is open, and kept by the collapsed rail', async ({ page }) => {
  await login(page);
  const key = page.locator('.rail-nav > #messages');
  await expect(key).toBeVisible();
  await expect(page.getByRole('button', { name: 'Messages', exact: true })).toHaveCount(1);
  await expect(page.locator('.brand #messages')).toHaveCount(0);

  // A row like its neighbours: directly under Events, the same size.
  const box = (await key.boundingBox())!;
  const events = (await page.locator('#events').boundingBox())!;
  expect({ x: box.x, w: box.width, h: box.height }).toEqual({ x: events.x, w: events.width, h: events.height });
  expect(box.y).toBe(events.y + events.height);

  // It opens the drawer, and its mark is lit while the drawer is open.
  const lit = () => key.evaluate((n) => getComputedStyle(n.querySelector('svg')!).color);
  await page.mouse.move(600, 400); // off the rail: hover has its own colour
  const resting = await lit();
  await key.click();
  await expect(page.locator('#messages-panel')).toHaveClass(/\bopen\b/);
  await expect(key).toHaveClass(/\bactive\b/);
  await page.mouse.move(600, 400);
  await expect.poll(lit).not.toBe(resting);
  await page.locator('#messages-panel .fleet-panel-close').click();
  await expect(key).not.toHaveClass(/\bactive\b/);

  // The collapsed rail hides the field and the list and keeps the row as its mark, so the key
  // still works there.
  await page.locator('#sidebar-toggle').click();
  await expect(page.locator('#search')).toBeHidden();
  await expect(key).toBeVisible();
  await key.click();
  await expect(page.locator('#messages-panel')).toHaveClass(/\bopen\b/);
  await page.locator('#messages-panel .fleet-panel-close').click();
  await page.locator('#sidebar-toggle').click();
});

test('the Edit Box section saves a policy with its counterpart and shows the pair as complete', async ({ page }) => {
  await login(page);
  // Regression pin: the agentMail flag is read after every sign-in path, so right after the form
  // login above, with no reload, the Messages key and the modal section are both there.
  await expect(page.locator('#messages')).toBeVisible();
  const ids = await boxIds(page);
  // Saving the Edit Box modal also saves the box itself. Later specs read the box's target as
  // `tmuxifierlocal`, so the record must come out of the save as it went in (it once came out
  // with user: root, #38), and it is put back regardless.
  const boxBefore = await boxRecord(page, ids.localhost);
  try {
    await resetMail(page, ids);

    let modal = await openEditModal(page);
    let section = modal.locator('.box-mail');
    await expect(section).toBeVisible();
    await expect(section.locator('.mail-status')).toHaveText('Messaging is off', { timeout: 10000 });
    await expect(section.locator('.mail-pair')).toHaveCount(0);
    await expect(section.getByLabel('When adding a box, also write the matching entry on that box')).toBeChecked();

    await section.getByLabel('Agents here may send').check();
    await section.getByLabel('Add a box to the send list').selectOption({ label: 'db-primary' });
    await expect(section.getByRole('button', { name: 'Remove db-primary from the send list' })).toBeVisible();
    await page.getByRole('button', { name: 'Save' }).click();
    await expect(page.getByRole('heading', { name: 'Edit box' })).toHaveCount(0, { timeout: 10000 });
    expect(await boxRecord(page, ids.localhost)).toEqual(boxBefore);

    // Saved: this box's send switch and list, and the counterpart on db-primary (its receive
    // list, never its switch).
    expect((await mailView(page, ids.localhost)).policy).toEqual({ send: true, sendTo: [ids['db-primary']], receive: false, receiveFrom: [] });
    expect((await mailView(page, ids['db-primary'])).policy).toEqual({ send: false, sendTo: [], receive: false, receiveFrom: [ids.localhost] });

    modal = await openEditModal(page);
    section = modal.locator('.box-mail');
    await expect(section.getByRole('button', { name: 'Remove db-primary from the send list' })).toBeVisible({ timeout: 10000 });
    await expect(section.getByLabel('Agents here may send')).toBeChecked();
    await expect.poll(() => textOf(page, '.box-mail .mail-pair')).toBe("db-primary   send: waiting, db-primary's receive switch is off");
    await cancelModal(page);

    await putMail(page, ids['db-primary'], { send: false, sendTo: [], receive: true, receiveFrom: [ids.localhost] });
    modal = await openEditModal(page);
    await expect(modal.locator('.box-mail .mail-pair')).toHaveCount(1, { timeout: 10000 });
    await expect.poll(() => textOf(page, '.box-mail .mail-pair')).toBe('db-primary   send ✓');
    await cancelModal(page);
  } finally {
    // The box record first: a resetMail timeout must not leave the seeded box changed.
    try {
      await page.request.patch(`/api/boxes/${ids.localhost}`, { data: { user: boxBefore.user ?? null } });
      expect(await boxRecord(page, ids.localhost)).toEqual(boxBefore);
    } finally {
      await resetMail(page, ids);
    }
  }
});

test('a message sent from the box appears in the Messages drawer, and Stop closes the thread', async ({ page }) => {
  test.setTimeout(150000);
  await login(page);
  const ids = await boxIds(page);
  let threadId: string | null = null;
  try {
    await resetMail(page, ids);
    // mailA is the caller, idle; the box's configured session (what a bare `localhost` names)
    // is the target, mid-turn, so the message stays queued and the row says why.
    startAgent('mailA', 'ready', 'stop');
    startAgent(boxSession, 'working', 'prompt', true);
    await waitMarks(page, ids.localhost, { mailA: 'ready', [boxSession]: 'working' });

    // One box entry switched on, so its forward is the only one and owns the socket (header).
    await putMail(page, ids.localhost, { send: true, sendTo: [], receive: true, receiveFrom: [] });
    await waitMailState(page, ids.localhost, 'up');
    // The modal's last line reads the live forward (the fixture home may or may not have tmx,
    // depending on whether a setup spec ran first; nothing waits on the box yet).
    const modal = await openEditModal(page);
    await expect(modal.locator('.box-mail .mail-status'))
      .toHaveText(/^(Tools not installed: run setup on this box|Tools installed · socket connected · no sessions listening)$/, { timeout: 10000 });
    await cancelModal(page);

    const sent = sendFromBox('mailA', 'localhost', 'ping', { model: 'opus', effort: 'high' });
    expect(sent.code, sent.text).toBe(200);
    threadId = /Thread (t-[a-z2-9]{8})\./.exec(sent.text)?.[1] ?? null;
    expect(threadId, sent.text).toBeTruthy();
    const api = await (await page.request.get(`/api/mail/threads/${threadId}`)).json();
    expect(api.thread.starter).toEqual({ boxId: ids.localhost, session: 'mailA' });
    expect(api.thread.peer).toEqual({ boxId: ids.localhost, session: boxSession });

    await page.locator('#messages').click();
    const panel = page.locator('#messages-panel');
    await expect(panel).toHaveClass(/\bopen\b/);
    await expect(page.locator('#messages')).toHaveClass(/\bactive\b/);
    await expect(panel.locator('#messages-tab-threads')).toHaveAttribute('aria-selected', 'true');
    const row = panel.locator(`button.mail-thread-row[data-id="${threadId}"]`);
    await expect(row).toBeVisible({ timeout: 10000 });
    await expect(row.locator('.mail-thread-title')).toHaveText(`localhost/mailA → localhost/${boxSession}`);
    await expect(row.locator('.mail-thread-state')).toHaveText('open');
    await expect(row.locator('.mail-thread-status')).toHaveText(`waiting: localhost/${boxSession} is working`);

    await row.click();
    const view = panel.locator(`.mail-thread[data-id="${threadId}"]`);
    await expect(view).toBeVisible();
    await expect(view.locator('.mail-thread-head .mail-thread-title')).toHaveText(`localhost/mailA → localhost/${boxSession}`);
    await expect(view.locator('li.mail-msg')).toHaveCount(1);
    await expect(view.locator('pre.mail-msg-body')).toHaveText('ping');
    await expect(view.locator('.mail-msg-ask')).toHaveText('asked for opus, high effort');
    await expect(view.locator('.mail-msg-who')).toHaveText('localhost/mailA');
    await expect(view.locator('.mail-msg-state')).toHaveText('waiting');

    const stop = view.locator('button.mail-stop');
    await expect(stop).toHaveText('Stop');
    await stop.click();
    await expect(stop).toHaveText('Confirm');
    await expect(stop).toHaveClass(/\barmed\b/);
    await stop.click();
    await expect(view.locator('.mail-thread-head .mail-thread-state')).toHaveText('closed by you', { timeout: 10000 });
    await expect(stop).toBeHidden();
    await expect(view.locator('.mail-msg-state')).toHaveText('dropped');

    await view.locator('button.mail-back').click();
    await expect(row.locator('.mail-thread-state')).toHaveText('closed by you', { timeout: 10000 });
    await expect(row.locator('.mail-thread-status')).toHaveText('closed by the operator');

    const after = await (await page.request.get(`/api/mail/threads/${threadId}`)).json();
    expect(after.thread).toMatchObject({ state: 'closed', reason: 'operator' });
    expect(after.thread.messages.map((m: { state: string }) => m.state)).toEqual(['dropped']);
  } finally {
    if (threadId) await page.request.post(`/api/mail/threads/${threadId}/close`).catch(() => {});
    stopAgent('mailA');
    stopAgent(boxSession);
    await resetMail(page, ids);
  }
});

test('a refused send shows under Refused', async ({ page }) => {
  test.setTimeout(120000);
  await login(page);
  const ids = await boxIds(page);
  // A session of its own, so its refusal is told apart from any earlier run's in the log.
  const session = `mailr-${randomBytes(3).toString('hex')}`;
  const reason = 'refused: this box is not allowed to send to untagged-worker';
  try {
    await resetMail(page, ids);
    startAgent(session, 'ready', 'stop');
    await waitMarks(page, ids.localhost, { [session]: 'ready' });
    // Only the sender is on, so its forward is the only one: send allowed, to nobody.
    await putMail(page, ids.localhost, { send: true, sendTo: [], receive: false, receiveFrom: [] });
    await waitMailState(page, ids.localhost, 'up');

    const sent = sendFromBox(session, 'untagged-worker', 'ping');
    expect(sent.code, sent.text).toBe(403);
    expect(sent.text).toBe(reason);

    await page.locator('#messages').click();
    const panel = page.locator('#messages-panel');
    await expect(panel).toHaveClass(/\bopen\b/);
    await panel.locator('#messages-tab-refused').click();
    await expect(panel.locator('#messages-tab-refused')).toHaveAttribute('aria-selected', 'true');
    const item = panel.locator('li.mail-refusal', { has: page.locator('.mail-refusal-who', { hasText: `localhost/${session}` }) });
    await expect(item).toHaveCount(1, { timeout: 10000 });
    await expect(item.locator('.mail-refusal-target')).toHaveText('untagged-worker');
    await expect(item.locator('.mail-refusal-reason')).toHaveText(reason);
    // Newest first: it heads the list.
    await expect(panel.locator('li.mail-refusal').first().locator('.mail-refusal-who')).toHaveText(`localhost/${session}`);
  } finally {
    stopAgent(session);
    await resetMail(page, ids);
  }
});

test('with messaging off on a box the modal says "Messaging is off" and the drawer still opens', async ({ page }) => {
  await login(page);
  const ids = await boxIds(page);
  try {
    await resetMail(page, ids);
    const modal = await openEditModal(page);
    const section = modal.locator('.box-mail');
    await expect(section.locator('.mail-status')).toHaveText('Messaging is off', { timeout: 10000 });
    await expect(section.getByLabel('Agents here may send')).not.toBeChecked();
    await expect(section.getByLabel('Agents here may receive')).not.toBeChecked();
    await expect(section.locator('.mail-pair')).toHaveCount(0);
    await cancelModal(page);

    await page.locator('#messages').click();
    const panel = page.locator('#messages-panel');
    await expect(panel).toHaveClass(/\bopen\b/);
    await expect(panel.locator('#messages-tab-threads')).toHaveAttribute('aria-selected', 'true');
    // Loaded: earlier tests' closed threads, or the empty state when this file runs alone.
    await expect.poll(() => panel.locator('.messages-content').evaluate((n) => (n.querySelector('.mail-threads') ? 'list' : n.textContent)), { timeout: 10000 })
      .toMatch(/^(list|No messages yet\.)$/);
    await expect(panel.locator('.messages-error')).toBeHidden();
    await page.keyboard.press('Escape');
    await expect(panel).not.toHaveClass(/\bopen\b/);
    await expect(page.locator('#messages')).not.toHaveClass(/\bactive\b/);
  } finally {
    await resetMail(page, ids);
  }
});

test('two box entries on one machine: the second reads that it shares a connection, and the first one\'s socket still works', async ({ page }) => {
  test.setTimeout(150000);
  await login(page);
  const ids = await boxIds(page);
  let threadId: string | null = null;
  try {
    await resetMail(page, ids);
    startAgent('mailA', 'ready', 'stop');
    startAgent(boxSession, 'working', 'prompt', true);
    await waitMarks(page, ids.localhost, { mailA: 'ready', [boxSession]: 'working' });

    // localhost first: it holds the shared ssh master's forward.
    await putMail(page, ids.localhost, { send: true, sendTo: [], receive: true, receiveFrom: [] });
    await waitMailState(page, ids.localhost, 'up');
    // Then db-primary, an ssh alias of the same machine: refused, naming the holder.
    await putMail(page, ids['db-primary'], { send: false, sendTo: [], receive: true, receiveFrom: [ids.localhost] });
    await waitMailState(page, ids['db-primary'], 'error');
    expect((await mailView(page, ids['db-primary'])).status.error).toBe('shares a connection with localhost');

    const modal = await openEditModal(page, 'db-primary');
    await expect(modal.locator('.box-mail .mail-status')).toHaveText('Socket not connected: shares a connection with localhost', { timeout: 10000 });
    await cancelModal(page);
    // The holder is untouched.
    expect((await mailView(page, ids.localhost)).status.state).toBe('up');

    const sent = sendFromBox('mailA', 'localhost', 'ping');
    expect(sent.code, sent.text).toBe(200);
    threadId = /Thread (t-[a-z2-9]{8})\./.exec(sent.text)?.[1] ?? null;
    expect(threadId, sent.text).toBeTruthy();
    const api = await (await page.request.get(`/api/mail/threads/${threadId}`)).json();
    expect(api.thread.starter).toEqual({ boxId: ids.localhost, session: 'mailA' });
    // Three more sweeps (each runs the forward keeper): still refused, and the socket still the
    // holder's. A second thread is closed in finally too.
    await page.request.post(`/api/mail/threads/${threadId}/close`);
    await waitSweeps(page, ids.localhost, 3);
    expect((await mailView(page, ids['db-primary'])).status).toMatchObject({ state: 'error', error: 'shares a connection with localhost' });
    expect((await mailView(page, ids.localhost)).status.state).toBe('up');
    const again = sendFromBox('mailA', 'localhost', 'ping again');
    expect(again.code, again.text).toBe(200);
    threadId = /Thread (t-[a-z2-9]{8})\./.exec(again.text)?.[1] ?? null;
    expect((await (await page.request.get(`/api/mail/threads/${threadId}`)).json()).thread.starter).toEqual({ boxId: ids.localhost, session: 'mailA' });
  } finally {
    if (threadId) await page.request.post(`/api/mail/threads/${threadId}/close`).catch(() => {});
    stopAgent('mailA');
    stopAgent(boxSession);
    await resetMail(page, ids);
  }
});

// Attached files (attachments design 5.7): a file an agent attaches with tmx is listed under the
// Files tab and under its message in the thread view, and downloads with the bytes that were sent.
// Names are box output: one tmx and the listener both refuse never reaches the page, and one with
// a space is shown as it is, as text.
test('a file attached through tmx shows under Files and in its thread, and downloads byte for byte', async ({ page }) => {
  test.setTimeout(150000);
  await login(page);
  const ids = await boxIds(page);
  // Any dialog would be markup from a file name running as script.
  const dialogs: string[] = [];
  page.on('dialog', (d) => { dialogs.push(d.message()); void d.dismiss(); });
  // The files sit in a plain folder of the fixture home (no hidden folder in their real path).
  const dir = fs.mkdtempSync(path.join(process.env.E2E_BOX_HOME!, 'mailfiles-'));
  const threads: string[] = [];
  try {
    await resetMail(page, ids);
    const tmx = installTmx();
    const pane = startAgent('mailA', 'ready', 'stop');
    const peerPane = startAgent(boxSession, 'working', 'prompt', true);
    await waitMarks(page, ids.localhost, { mailA: 'ready', [boxSession]: 'working' });
    await putMail(page, ids.localhost, { send: true, sendTo: [], receive: true, receiveFrom: [] });
    await waitMailState(page, ids.localhost, 'up');

    // One small text file, unique to this run, on the thread's first message.
    const bytes = Buffer.from(`migration notes ${randomBytes(6).toString('hex')}\nstep 1: back up\nstep 2: migrate\n`);
    fs.writeFileSync(path.join(dir, 'notes.txt'), bytes);
    const sent = tmxOnBox(tmx, pane, ['send', '--attach', path.join(dir, 'notes.txt'), 'localhost', 'the notes are attached']);
    expect(sent.status, sent.err).toBe(0);
    const threadId = /Thread (t-[a-z2-9]{8})\./.exec(sent.out)?.[1] ?? '';
    expect(threadId, sent.out).toMatch(/^t-/);
    threads.push(threadId);
    const fileId = /^attached (f-[a-z2-9]{8}) {2}notes\.txt {2}/m.exec(sent.out)?.[1] ?? '';
    expect(fileId, sent.out).toMatch(/^f-/);

    await page.locator('#messages').click();
    const panel = page.locator('#messages-panel');
    await expect(panel).toHaveClass(/\bopen\b/);
    // Threads, Files, Refused, in that order.
    await expect(panel.locator('.messages-tabs [data-tab]')).toHaveText(['Threads', 'Files', 'Refused']);
    await panel.locator('#messages-tab-files').click();
    await expect(panel.locator('#messages-tab-files')).toHaveAttribute('aria-selected', 'true');
    // A small file reads in its own unit, never as `0.0 GB`.
    await expect(panel.locator('.mail-files-usage .fleet-seam-count')).toHaveText(/^[1-9]\d*(\.\d)? (B|KB|MB) of 5 GB$/, { timeout: 10000 });

    // One row: name, size, type, route, thread, status, and the download key.
    const row = panel.locator('li.mail-file', { has: page.locator(`button.mail-file-open[data-id="${fileId}"]`) });
    await expect(row).toHaveCount(1, { timeout: 10000 });
    await expect(panel.locator(`button.mail-file-open[data-thread="${threadId}"]`)).toHaveCount(1);
    await expect(row.locator('.mail-file-name')).toHaveText('notes.txt');
    await expect(row.locator('.mail-file-size')).toHaveText(`${bytes.length} B`);
    await expect(row.locator('.mail-file-type')).toHaveText('text');
    await expect(row.locator('.mail-file-route')).toHaveText(`localhost/mailA → localhost/${boxSession}`);
    await expect(row.locator('.mail-file-thread')).toHaveText(threadId);
    await expect(row.locator('.mail-file-status')).toHaveText('not fetched');
    await expect(row.locator('a.mail-file-get')).toHaveAttribute('href', `/api/mail/files/${fileId}`);

    // The row opens its thread, with the file under the message's text; Back returns to Files.
    await row.locator('button.mail-file-open').click();
    const view = panel.locator(`.mail-thread[data-id="${threadId}"]`);
    await expect(view).toBeVisible();
    await expect(panel.locator('#messages-tab-files')).toHaveAttribute('aria-selected', 'true');
    await expect(view.locator('li.mail-msg')).toHaveCount(1);
    await expect(view.locator('pre.mail-msg-body')).toHaveText('the notes are attached');
    const item = view.locator(`li.mail-msg li.mail-msg-file[data-id="${fileId}"]`);
    await expect(item).toHaveCount(1, { timeout: 10000 });
    await expect(item.locator('.mail-file-name')).toHaveText('notes.txt');
    await expect(item.locator('.mail-file-type')).toHaveText('text');
    await expect(item.locator('.mail-file-status')).toHaveText('not fetched');
    await expect(item.locator('.mail-file-sha-value')).toHaveText(createHash('sha256').update(bytes).digest('hex'));

    // The download key saves the bytes that were sent, under the file's name.
    const [download] = await Promise.all([page.waitForEvent('download'), item.locator('a.mail-file-get').click()]);
    expect(download.suggestedFilename()).toBe('notes.txt');
    expect(fs.readFileSync(await download.path())).toEqual(bytes);
    await expect(view).toBeVisible(); // a download, not a navigation away from the app
    // The operator's download is not an agent's fetch.
    expect((await filesApi(page)).find((f) => f.id === fileId)?.fetchCount).toBe(0);
    await expect(item.locator('li.mail-file-fetch')).toHaveCount(0);

    // The peer fetches it with the real tmx: the thread view says who took it and when.
    const fetched = tmxOnBox(tmx, peerPane, ['fetch', fileId]);
    expect(fetched.status, fetched.err).toBe(0);
    expect(fs.readFileSync(fetched.out.trim())).toEqual(bytes); // the box is this host
    const by = `fetched by localhost/${boxSession} `;
    await expect(item.locator('li.mail-file-fetch')).toHaveCount(1, { timeout: 10000 }); // the 5 s poll repaints it
    const line = await item.locator('li.mail-file-fetch').evaluate((n) => n.textContent ?? '');
    expect(line.startsWith(by), line).toBe(true);
    expect(line.slice(by.length)).toMatch(/^\d{4}-\d\d-\d\d \d\d:\d\d$/);
    await expect(item.locator('.mail-file-status')).toHaveText(`fetched ${line.slice(by.length)}`);

    await expect(view.locator('button.mail-back')).toHaveText('← Files');
    await view.locator('button.mail-back').click();
    await expect(row).toBeVisible();
    await expect(row.locator('button.mail-file-open')).toBeFocused();

    // A name that is markup cannot be attached: tmx refuses it before any request, and the
    // listener refuses it too, so no such file exists anywhere the page could show.
    const hostile = '<img src=x onerror=alert(1)>.txt';
    fs.writeFileSync(path.join(dir, hostile), 'x\n');
    const refused = tmxOnBox(tmx, pane, ['send', '--attach', path.join(dir, hostile), 'localhost', 'hostile name']);
    expect(refused.status, refused.out).toBe(2);
    expect(refused.err).toContain('a file name is letters, digits, space, . _ - ');
    expect(uploadFromBox('mailA', hostile, path.join(dir, hostile))).toBe(400);
    expect((await filesApi(page)).some((f) => f.name === hostile)).toBe(false);

    // A name with a space is shown as it is, as text, in the list and in its thread.
    fs.writeFileSync(path.join(dir, 'a b.txt'), 'spaced\n');
    const spaced = tmxOnBox(tmx, pane, ['send', '--attach', path.join(dir, 'a b.txt'), 'localhost', 'a spaced name']);
    expect(spaced.status, spaced.err).toBe(0);
    const spacedThread = /Thread (t-[a-z2-9]{8})\./.exec(spaced.out)?.[1] ?? '';
    threads.push(spacedThread);
    const spacedId = /^attached (f-[a-z2-9]{8}) {2}a b\.txt {2}/m.exec(spaced.out)?.[1] ?? '';
    expect(spacedId, spaced.out).toMatch(/^f-/);
    const spacedRow = panel.locator('li.mail-file', { has: page.locator(`button.mail-file-open[data-id="${spacedId}"]`) });
    await expect(spacedRow).toHaveCount(1, { timeout: 10000 }); // the 5 s poll brings it in
    const name = spacedRow.locator('.mail-file-name');
    await expect(name).toHaveText('a b.txt');
    expect(await name.evaluate((n) => n.innerHTML)).toBe('a b.txt');
    await expect(spacedRow.locator('a.mail-file-get')).toHaveAttribute('aria-label', 'Download a b.txt');
    await spacedRow.locator('button.mail-file-open').click();
    await expect(panel.locator(`.mail-thread[data-id="${spacedThread}"] li.mail-msg-file[data-id="${spacedId}"] .mail-file-name`))
      .toHaveText('a b.txt', { timeout: 10000 });
    expect(dialogs).toEqual([]);
  } finally {
    for (const t of threads) if (t) await page.request.post(`/api/mail/threads/${t}/close`).catch(() => {});
    stopAgent('mailA');
    stopAgent(boxSession);
    await resetMail(page, ids);
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(tmxDir(), { recursive: true, force: true });
    fs.rmSync(path.join(process.env.E2E_BOX_HOME!, '.tmuxifier-mail', 'files'), { recursive: true, force: true });
  }
});

// Everything about a file reaches the page as text. tmx and the listener refuse a name like this
// one, so the server never sends it; the answers are rewritten in flight to prove the drawer would
// show it as the literal string anyway: a file's name, type and removal reason, and the session
// in a fetch line.
test('a file\'s metadata and a fetch\'s session are shown as text, never as markup', async ({ page }) => {
  await login(page);
  const ids = await boxIds(page);
  const dialogs: string[] = [];
  page.on('dialog', (d) => { dialogs.push(d.message()); void d.dismiss(); });
  const H = '<img src=x onerror=alert(1)>';
  const at = Date.now() - 60000;
  const threadId = 't-abcdefgh';
  const local = { boxId: ids.localhost, session: boxSession };
  const removedFile = { id: 'f-abcdefgh', name: H, size: 2048, type: H, sha256: 'a'.repeat(64), removed: H };
  const heldFile = { id: 'f-bcdefghj', name: H, size: 10, type: 'text', sha256: 'b'.repeat(64) };
  const entry = (f: object, over: object) => ({ ...f, threadId, messageId: 'm-abcdefgh', at, from: local, to: local, state: 'delivered', ...over });
  await page.route('**/api/mail/files', (route) => route.fulfill({ json: { used: 0, limit: 5 * 1024 ** 3, files: [
    entry(removedFile, { fetchCount: 1, lastFetchAt: at }),
    entry({ ...heldFile, removed: null }, { fetchCount: 0, lastFetchAt: null }),
  ] } }));
  await page.route(`**/api/mail/threads/${threadId}`, (route) => route.fulfill({ json: { thread: {
    v: 1, id: threadId, starter: local, peer: local, state: 'open', createdAt: at, activeAt: at, dropped: 0,
    messages: [{ id: 'm-abcdefgh', kind: 'task', from: 'starter', body: 'two files', at, state: 'delivered', files: [
      { ...removedFile, fetches: [{ boxId: ids.localhost, session: H, at }], fetchCount: 1 },
      { ...heldFile, fetches: [], fetchCount: 0 },
    ] }],
  } } }));
  // The literal string, as the element's whole text, with no element made from it.
  const literal = async (loc: Locator, want: string) => {
    expect(await loc.evaluate((n) => ({ text: n.textContent, kids: n.children.length }))).toEqual({ text: want, kids: 0 });
  };

  await page.locator('#messages').click();
  const panel = page.locator('#messages-panel');
  await panel.locator('#messages-tab-files').click();
  const rows = panel.locator('li.mail-file');
  await expect(rows).toHaveCount(2, { timeout: 10000 });
  await literal(rows.nth(0).locator('.mail-file-name'), H);
  await literal(rows.nth(0).locator('.mail-file-type'), H);
  await literal(rows.nth(0).locator('.mail-file-status'), `removed: ${H}`);
  await expect(rows.nth(0).locator('a.mail-file-get')).toHaveCount(0); // removed: no download
  await literal(rows.nth(1).locator('.mail-file-name'), H);
  await expect(rows.nth(1).locator('a.mail-file-get')).toHaveAttribute('aria-label', `Download ${H}`);
  await expect(panel.locator('.messages-content img')).toHaveCount(0);

  await rows.nth(0).locator('button.mail-file-open').click();
  const plate = panel.locator(`.mail-thread[data-id="${threadId}"] li.mail-msg-file[data-id="f-abcdefgh"]`);
  await expect(plate).toBeVisible({ timeout: 10000 });
  await literal(plate.locator('.mail-file-name'), H);
  await literal(plate.locator('.mail-file-type'), H);
  await literal(plate.locator('.mail-file-status'), `removed: ${H}`);
  const fetchLine = await plate.locator('li.mail-file-fetch').evaluate((n) => ({ text: n.textContent ?? '', kids: n.children.length }));
  expect(fetchLine.kids).toBe(0);
  expect(fetchLine.text.startsWith(`fetched by localhost/${H} `), fetchLine.text).toBe(true);
  await expect(panel.locator('.messages-content img')).toHaveCount(0);
  expect(dialogs).toEqual([]);
});

// A note is Tmuxifier's own entry about the peer (kind `note`, no body), and a thread to a worker
// can close two new ways. A real note needs one to two minutes of an agent's quiet, so the server's
// answers are served by page.route as the file tests above do, shaped exactly as the store keeps
// them (agentMailStore.js `validMessage`, its close reasons) and as the list counts them (notes left
// out of `count`). The row shows the `count` the route answers: that the server leaves notes out of
// it is pinned by test/agentMailRoutes.test.js, not here.
test('a note reads as from Tmuxifier in its thread, the row shows the count the server sent, and a worker close reads in operator words', async ({ page }) => {
  await login(page);
  const ids = await boxIds(page);
  const at = Date.now() - 60000;
  const lead = { boxId: ids.localhost, session: boxSession };
  const worker = { boxId: ids.localhost, session: 'worker-api-1' };
  const noted = 't-bcdefghj';
  const idled = 't-cdefghjk';
  const summary = (id: string, over: object) => ({
    id, starter: lead, peer: worker, state: 'open', reason: null, createdAt: at, activeAt: at, dropped: 0, status: 'nothing new since the last reply', ...over,
  });
  await page.route('**/api/mail/threads', (route) => route.fulfill({ json: { threads: [
    summary(noted, { count: 1, status: 'delivered 60 s ago: localhost/worker-api-1 ended its turn without replying' }),
    summary(idled, { state: 'closed', reason: 'worker closed', count: 2, status: 'closed: the worker was closed after sitting idle' }),
  ] } }));
  await page.route(`**/api/mail/threads/${noted}`, (route) => route.fulfill({ json: { thread: {
    v: 1, id: noted, starter: lead, peer: worker, state: 'open', createdAt: at, activeAt: at, dropped: 0,
    messages: [
      { id: 'm-bcdefghj', kind: 'task', from: 'starter', body: 'run the tests', at, state: 'delivered', deliveredAt: at },
      { id: 'm-cdefghjk', kind: 'note', note: 'turn-ended', from: 'peer', body: '', at: at + 60000, state: 'queued' },
    ],
  } } }));
  await page.route(`**/api/mail/threads/${idled}`, (route) => route.fulfill({ json: { thread: {
    v: 1, id: idled, starter: lead, peer: worker, state: 'closed', reason: 'worker closed', createdAt: at, activeAt: at, dropped: 0,
    messages: [
      { id: 'm-defghjkm', kind: 'task', from: 'starter', body: 'build it', at, state: 'delivered', deliveredAt: at },
      { id: 'm-efghjkmn', kind: 'reply', from: 'peer', body: 'built', at, state: 'delivered', deliveredAt: at },
    ],
  } } }));

  await page.locator('#messages').click();
  const panel = page.locator('#messages-panel');
  await expect(panel).toHaveClass(/\bopen\b/);
  const row = panel.locator(`button.mail-thread-row[data-id="${noted}"]`);
  await expect(row).toBeVisible({ timeout: 10000 });
  // Two entries in the thread, one of them the note: the row counts the server's one message.
  await expect(row.locator('.mail-thread-meta')).toHaveText(/^1 message · /);
  await expect(row.locator('.mail-thread-status')).toHaveText('delivered 60 s ago: localhost/worker-api-1 ended its turn without replying');
  const closedRow = panel.locator(`button.mail-thread-row[data-id="${idled}"]`);
  await expect(closedRow.locator('.mail-thread-state')).toHaveText('closed: the worker was closed after sitting idle');
  await expect(closedRow.locator('.mail-thread-meta')).toHaveText(/^2 messages · /);

  await row.click();
  const view = panel.locator(`.mail-thread[data-id="${noted}"]`);
  await expect(view.locator('li.mail-msg')).toHaveCount(2, { timeout: 10000 });
  const note = view.locator('li.mail-msg').nth(1);
  // Tmuxifier is the sender, not the worker the note is about; the line is the server's wording.
  const textOnly = async (loc: Locator) => loc.evaluate((n) => ({ text: n.textContent, kids: n.children.length }));
  expect(await textOnly(note.locator('.mail-msg-who'))).toEqual({ text: 'Tmuxifier', kids: 0 });
  expect(await textOnly(note.locator('pre.mail-msg-body'))).toEqual({ text: 'localhost/worker-api-1 ended its turn without replying', kids: 0 });
  await expect(note.locator('.mail-msg-state')).toHaveText('waiting');
  await expect(view.locator('li.mail-msg').nth(0).locator('.mail-msg-who')).toHaveText(`localhost/${boxSession}`);

  await view.locator('button.mail-back').click();
  await closedRow.click();
  const closedView = panel.locator(`.mail-thread[data-id="${idled}"]`);
  await expect(closedView.locator('.mail-thread-head .mail-thread-state')).toHaveText('closed: the worker was closed after sitting idle', { timeout: 10000 });
  await expect(closedView.locator('button.mail-stop')).toBeHidden();
});

// The two groups are the server's `phase`, one heading and one list each. The list is served by
// page.route, so a poll can answer whatever the test needs next.
test('threads are grouped into In progress and Finished, and a poll keeps the focused row and the scroll', async ({ page }) => {
  await login(page);
  const ids = await boxIds(page);
  const now = Date.now();
  const side = (session: string) => ({ boxId: ids.localhost, session });
  const summary = (id: string, over: object) => ({
    id, starter: side(boxSession), peer: side('api'), state: 'open', reason: null, createdAt: now, activeAt: now, count: 2, dropped: 0,
    status: 'queued: localhost/api is working', phase: 'active', reportedAt: null, ...over,
  });
  const reported = (h: number) => ({ status: 'localhost/api reported back', phase: 'finished', reportedAt: now - h * 3600_000 });
  const going = 't-bcdefghj';
  const over = 't-cdefghjk';
  let threads = [summary(going, {}), summary(over, reported(3))];
  await page.route('**/api/mail/threads', (route) => route.fulfill({ json: { threads } }));

  await page.locator('#messages').click();
  const panel = page.locator('#messages-panel');
  const list = (name: RegExp) => panel.getByRole('list', { name });
  const row = (id: string) => `button.mail-thread-row[data-id="${id}"]`;
  await expect(panel.getByRole('heading', { name: 'In progress (1)' })).toBeVisible({ timeout: 10000 });
  await expect(panel.getByRole('heading', { name: 'Finished (1)' })).toBeVisible();
  await expect(list(/^In progress/).locator(row(going))).toHaveCount(1);
  await expect(list(/^Finished/).locator(row(over))).toHaveCount(1);
  await expect(panel.locator(row(over)).locator('.mail-thread-status')).toHaveText('localhost/api reported back 3 h ago');

  // The state chip is lit only while the thread is going: an open thread that finished is not live.
  await expect(panel.locator(row(going)).locator('.mail-thread-state')).toHaveClass('mail-thread-state open');
  await expect(panel.locator(row(over)).locator('.mail-thread-state')).toHaveClass('mail-thread-state');
  await expect(panel.locator(row(over)).locator('.mail-thread-state')).toHaveText('open');

  // The focused row finishes: it moves to the other list and keeps the focus.
  await panel.locator(row(going)).focus();
  threads = [summary(going, reported(2)), summary(over, reported(3))];
  await expect(list(/^Finished/).locator(row(going))).toBeFocused({ timeout: 10000 });
  await expect(panel.getByRole('heading', { name: /^In progress/ })).toHaveCount(0);

  // A poll that repaints a long list leaves it where it was scrolled to.
  const letters = 'abcdefghjk';
  const many = Array.from({ length: 60 }, (_, i) => summary(`t-many${letters[Math.floor(i / 10)]}${letters[i % 10]}aa`, reported(3)));
  threads = many;
  await expect(panel.getByRole('heading', { name: 'Finished (60)' })).toBeVisible({ timeout: 10000 });
  const scroller = panel.locator('.mail-threads');
  await scroller.evaluate((n) => { n.scrollTop = 200; });
  threads = [summary(many[0].id, reported(5)), ...many.slice(1)];
  await expect(panel.locator(row(many[0].id)).locator('.mail-thread-status')).toHaveText('localhost/api reported back 5 h ago', { timeout: 10000 });
  expect(await scroller.evaluate((n) => n.scrollTop)).toBe(200);

  // Both at once: the focused row resumes and moves to the top, out of sight. It keeps the focus and
  // the list does not jump to it.
  const resumed = many[8].id;
  await panel.locator(row(resumed)).evaluate((n) => (n as HTMLElement).focus({ preventScroll: true }));
  threads = [summary(resumed, {}), ...many.filter((t) => t.id !== resumed)];
  await expect(list(/^In progress/).locator(row(resumed))).toBeFocused({ timeout: 10000 });
  expect(await scroller.evaluate((n) => n.scrollTop)).toBe(200);
});

// A phone (390 px): a Files row is the open-thread button and, beside it, the download key, drawn
// 26 px with a 40 px hit area. The hit area must stay out of the button: a tap on the button's own
// right edge opens the thread, never downloads. The list and the thread are served by page.route,
// so no box is involved; the file itself is not (the real server answers its link), and any
// download the tap set off, whatever it brought back, would be recorded.
test.describe('at phone width', () => {
  test.use({ viewport: { width: 390, height: 844 }, hasTouch: true });

  test('a tap just left of a Files row\'s download key opens the thread, and the key keeps a 40 px hit area', async ({ page }) => {
    await page.goto('/');
    await page.fill('#pw', 'e2e');
    await page.click('button:has-text("Unlock")');
    await expect(page.locator('#phone-menu')).toBeVisible({ timeout: 10000 });
    const ids = await boxIds(page);
    const at = Date.now() - 60000;
    const threadId = 't-abcdefgh';
    const fileId = 'f-bcdefghj';
    const local = { boxId: ids.localhost, session: boxSession };
    const held = { id: fileId, name: 'migrate.sh', size: 3072, type: 'text', sha256: 'b'.repeat(64) };
    await page.route('**/api/mail/files', (route) => route.fulfill({ json: { used: 3072, limit: 5 * 1024 ** 3, files: [
      { ...held, threadId, messageId: 'm-abcdefgh', at, from: local, to: local, state: 'delivered', removed: null, fetchCount: 0, lastFetchAt: null },
    ] } }));
    await page.route(`**/api/mail/threads/${threadId}`, (route) => route.fulfill({ json: { thread: {
      v: 1, id: threadId, starter: local, peer: local, state: 'open', createdAt: at, activeAt: at, dropped: 0,
      messages: [{ id: 'm-abcdefgh', kind: 'task', from: 'starter', body: 'the script', at, state: 'delivered', files: [{ ...held, fetches: [], fetchCount: 0 }] }],
    } } }));
    const downloads: string[] = [];
    page.on('download', (d) => downloads.push(d.suggestedFilename()));

    // The Messages key lives in the drawer on a phone; it closes the drawer and opens the panel.
    const layout = page.locator('.layout');
    if (!(await layout.evaluate((el) => el.classList.contains('drawer-open')))) await page.click('#phone-menu');
    await expect(layout).toHaveClass(/drawer-open/);
    await page.locator('#messages').click();
    const panel = page.locator('#messages-panel');
    await expect(panel).toHaveClass(/\bopen\b/);
    await panel.locator('#messages-tab-files').click();
    await expect(panel.locator('.mail-files-usage .fleet-seam-count')).toHaveText('3 KB of 5 GB');
    const row = panel.locator('li.mail-file');
    await expect(row).toHaveCount(1, { timeout: 10000 });
    const open = row.locator('button.mail-file-open');
    const key = row.locator('a.mail-file-get');
    await expect(key).toBeVisible();

    // What a finger lands on, scanned pixel by pixel across the key's middle, both ways.
    const g = await row.evaluate((li) => {
      const a = li.querySelector('a.mail-file-get')!.getBoundingClientRect();
      const b = li.querySelector('button.mail-file-open')!.getBoundingClientRect();
      const cx = a.left + a.width / 2;
      const cy = a.top + a.height / 2;
      const what = (x: number, y: number) => {
        const el = document.elementFromPoint(x, y);
        return el?.closest('a.mail-file-get') ? 'key' : el?.closest('button.mail-file-open') ? 'open' : 'other';
      };
      const across: number[] = [];
      const down: number[] = [];
      for (let d = -30; d <= 30; d += 1) {
        if (what(cx + d, cy) === 'key') across.push(d);
        if (what(cx, cy + d) === 'key') down.push(d);
      }
      return {
        drawn: [a.width, a.height], cx, cy, openRight: b.right,
        across: across.length, down: down.length, hitLeft: cx + Math.min(...across),
        edge: what(b.right - 1, cy), // the button's last whole pixel (hit tests round a fraction)
      };
    });
    expect(g.drawn).toEqual([26, 26]); // the drawn key keeps its size
    expect(g.across).toBeGreaterThanOrEqual(40);
    expect(g.down).toBeGreaterThanOrEqual(40);
    expect(g.hitLeft).toBeGreaterThanOrEqual(g.openRight); // the hit area starts where the button ends
    expect(g.edge).toBe('open');

    // A tap just left of the key's hit area, on the button's own edge, opens the thread.
    await page.touchscreen.tap(g.openRight - 1, g.cy);
    const view = panel.locator(`.mail-thread[data-id="${threadId}"]`);
    await expect(view).toBeVisible();
    await expect(view.locator('button.mail-back')).toHaveText('← Files');
    expect(downloads).toEqual([]);

    // The thread view's plate still downloads through its own key.
    const plateKey = view.locator(`li.mail-msg-file[data-id="${fileId}"] a.mail-file-get`);
    await expect(plateKey).toBeVisible({ timeout: 10000 });
    expect(await plateKey.evaluate((n) => { const r = n.getBoundingClientRect(); return [r.width, r.height]; })).toEqual([26, 26]);
    const [download] = await Promise.all([page.waitForEvent('download'), plateKey.click()]);
    expect(new URL(download.url()).pathname).toBe(`/api/mail/files/${fileId}`);
    await expect(view).toBeVisible();
  });
});
