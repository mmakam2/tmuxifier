import { test, expect, type BrowserContext, type CDPSession, type Locator, type Page } from '@playwright/test';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// Passkey-approved `sudo` on the Host Shell, the whole chain at once: the REAL root-run helper
// (deploy/tmuxifier-sudo-helper.mjs, started the way pam_exec starts it), the REAL server relay
// (the e2e server runs with TMUXIFIER_HOST_SUDO_APPROVAL=on, global-setup.js) and a real Chromium
// answering with a virtual authenticator. The unit suites pin each part against its own stand-ins;
// what only a browser can show is here: where focus lands when the prompt opens over a terminal
// someone is typing into, that a key typed at once does nothing, that a keyboard press on a
// focused button does act once the prompt is armed, that text from the host stays text, and that
// the prompt fits a phone screen.
//
// WHY localhost, NOT THE CONFIG'S baseURL. The e2e server is plain HTTP with no external URL, so
// its relying party id is `localhost` (config.js, resolveRpId), and an IP address cannot be one:
// the spec browses http://localhost:7438, never http://127.0.0.1:7438.
//
// THE ORDER OF THE TESTS IS PART OF THEM (the file runs serially). A request nobody claims within
// 3 s is answered "none"; one that is claimed and then ends in a denial, a deadline or a hang-up
// starts 30 s of cooling, in which every new request is answered "none" at once. An approval
// starts none. So every test that ends in an approval comes first, then the denial, and the
// last test (the helper going away) waits out the denial's cooling before it begins.
//
// EVERY HELPER RUN GETS A FRESH WORLD. The helper allows one request per parent process and state
// dir (a mark named for the parent's pid), and the parent is this Playwright worker every time, so
// each run enrolls into its own config dir and state dir.

const ORIGIN = 'http://localhost:7438';
const HELPER_SRC = fileURLToPath(new URL('../../deploy/tmuxifier-sudo-helper.mjs', import.meta.url));
const USER = os.userInfo().username;
const DATA_DIR = process.env.E2E_DATA_DIR ?? '';

// The prompt arms 700 ms after it opens (hostSudo.ts ARM_MS): a click or key before that is
// ignored by design. 800 ms is that, plus margin.
const ARM_WAIT_MS = 800;
// The relay's cooling after a claimed denial is 30 s; 31 s is that, plus margin.
const COOLING_WAIT_MS = 31_000;
// How long a helper that was answered gets to exit.
const EXIT_WITHIN_MS = 10_000;

const HEADING = 'Approve sudo on this host?';
const CAVEAT = 'Shown as the request states it. Approving gives root to whatever asked.';
const KEY_LABEL = 'e2e virtual key';

// pam_exec runs a helper's parent's command line through /proc, so a test that wants a command
// of its own runs the helper under this small parent. It must stay alive until the helper exits
// (the helper exits 1 when its parent goes away) and exits with the helper's own code. Its first
// argument is only text: the line the prompt shows is this process's own command line.
const PARENT_SCRIPT = `
import { spawn } from 'node:child_process';
const [, , , helper, config] = process.argv;
const child = spawn(process.execPath, [helper, 'auth', '--config', config], { stdio: ['ignore', 'inherit', 'inherit'], env: process.env });
child.on('exit', (code) => process.exit(code ?? 1));
`;

interface Helper {
  child: ChildProcess;
  /** The helper's exit code (null when a signal ended it). */
  exit: Promise<number | null>;
  done(): boolean;
  /** What it wrote, for a failure message. */
  log(): string;
}

let root = '';                 // every temp dir this spec makes lives under it
let helperCopy = '';           // the helper at mode 0644: it refuses to run from a file others can write
let parentScript = '';
let worlds = 0;
const running = new Set<Helper>();

let context: BrowserContext;
let page: Page;
let cdp: CDPSession | null = null;
let authenticatorId: string | null = null;
let enrolled = false;
let coolingFrom: number | null = null; // when the denial that starts the 30 s cooling was made

const heading = (): Locator => page.getByRole('heading', { name: HEADING });
const dialog = (): Locator => page.getByRole('alertdialog', { name: HEADING });
const approveButton = (): Locator => page.getByRole('button', { name: 'Approve with passkey' });
const denyButton = (): Locator => page.getByRole('button', { name: 'Deny' });

// A fresh config dir and state dir for one run, enrolled from the server's own passkey store with
// the helper's `enroll --all`. No terminal on stdin, so --all writes without asking.
function enrolledWorld(): { config: string } {
  worlds += 1;
  const dir = path.join(root, `w${worlds}`);
  fs.mkdirSync(path.join(dir, 'cfg'), { recursive: true, mode: 0o700 });
  const config = path.join(dir, 'cfg', 'config.json');
  const r = spawnSync(process.execPath, [
    helperCopy, 'enroll',
    '--passkeys', path.join(DATA_DIR, 'passkeys.json'),
    '--service-user', USER,
    '--socket', path.join(DATA_DIR, 'host-sudo.sock'),
    '--config', config,
    '--state-dir', path.join(dir, 'state'),
    '--all',
  ], { stdio: ['ignore', 'pipe', 'pipe'], encoding: 'utf8', env: { PATH: process.env.PATH ?? '' } });
  if (r.status !== 0) throw new Error(`the helper's enroll exited ${r.status}: ${r.stderr}${r.stdout}`);
  return { config };
}

// The helper's `auth` run, started the way pam_exec starts it: exactly the five PAM_* variables
// (plus PATH), stdin closed at once. `command` runs it under a parent whose own argv starts with
// that text, which is what the prompt then shows. Its exit is the answer.
function startHelper({ tty = '/dev/pts/9', command }: { tty?: string; command?: string } = {}): Helper {
  const { config } = enrolledWorld();
  const env = {
    PAM_RUSER: USER, PAM_SERVICE: 'sudo', PAM_TTY: tty, PAM_TYPE: 'auth', PAM_USER: USER, PATH: process.env.PATH ?? '',
  };
  const argv = command === undefined
    ? [helperCopy, 'auth', '--config', config]
    : [parentScript, command, helperCopy, config];
  const child = spawn(process.execPath, argv, { env, stdio: ['ignore', 'pipe', 'pipe'] });
  let out = '';
  child.stdout?.on('data', (d) => { out += d; });
  child.stderr?.on('data', (d) => { out += d; });
  let finished = false;
  const h: Helper = {
    child,
    exit: new Promise((resolve) => child.once('exit', (code) => { finished = true; resolve(code); })),
    done: () => finished,
    log: () => out,
  };
  running.add(h);
  void h.exit.then(() => running.delete(h));
  return h;
}

// The prompt is up: its heading shows within the 3 s the relay holds an unclaimed request. A
// helper that gave up first is named, so a missed claim is not read as a slow page.
async function promptOpens(h: Helper): Promise<void> {
  await Promise.race([
    heading().waitFor({ state: 'visible', timeout: 5000 }),
    h.exit.then((code) => { throw new Error(`the helper exited ${code} before the prompt appeared. Its output: ${JSON.stringify(h.log())}`); }),
  ]);
}

async function exitCodeOf(h: Helper, ms = EXIT_WITHIN_MS): Promise<number | null | 'timeout'> {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<'timeout'>((resolve) => { timer = setTimeout(() => resolve('timeout'), ms); });
  try { return await Promise.race([h.exit, late]); } finally { clearTimeout(timer); }
}

// The documented arming window, then a real pointer click (a script-made click is ignored by design).
async function approveByClick(): Promise<void> {
  await page.waitForTimeout(ARM_WAIT_MS);
  await approveButton().click();
}

async function openSettingsPasskeys(): Promise<void> {
  await page.click('#settings');
  await page.click('[data-tab="passkeys"]');
  await expect(page.getByRole('heading', { name: 'Passkeys' })).toBeVisible();
}

test.describe.configure({ mode: 'serial' });

test.beforeAll(async ({ browser }) => {
  expect(DATA_DIR, 'global-setup.js exports the e2e data dir as E2E_DATA_DIR').not.toBe('');
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'hs-e2e-'));
  helperCopy = path.join(root, 'helper.mjs');
  fs.copyFileSync(HELPER_SRC, helperCopy);
  fs.chmodSync(helperCopy, 0o644);
  parentScript = path.join(root, 'parent.mjs');
  fs.writeFileSync(parentScript, PARENT_SCRIPT, { mode: 0o644 });

  context = await browser.newContext({ baseURL: ORIGIN });
  page = await context.newPage();

  // A virtual authenticator that answers every ceremony by itself: resident, user-verifying.
  cdp = await context.newCDPSession(page);
  await cdp.send('WebAuthn.enable');
  const added = await cdp.send('WebAuthn.addVirtualAuthenticator', {
    options: {
      protocol: 'ctap2', transport: 'internal', hasResidentKey: true, hasUserVerification: true,
      isUserVerified: true, automaticPresenceSimulation: true,
    },
  });
  authenticatorId = added.authenticatorId;

  await page.goto('/');
  await page.fill('#pw', 'e2e');
  await page.click('button:has-text("Unlock")');
  await expect(page.locator('.box .name', { hasText: 'localhost' })).toBeVisible({ timeout: 10000 });

  // Enroll a passkey through Settings -> Passkeys, the way an operator does.
  await openSettingsPasskeys();
  await page.getByRole('button', { name: 'Add passkey' }).click();
  const addModal = page.locator('.modal', { hasText: 'Add a passkey' });
  await addModal.getByLabel('Name').fill(KEY_LABEL);
  await addModal.getByRole('button', { name: 'Create' }).click();
  await expect(page.locator('.pve-row', { hasText: KEY_LABEL })).toBeVisible();
  enrolled = true;
  await page.getByRole('button', { name: 'Close settings' }).click();

  // The prompt appears while the operator is working in the Host Shell: open it, and prove the
  // terminal takes keys before any test relies on that.
  await page.locator('.local-name').click();
  await expect(page.locator('.xterm-rows').first()).toContainText(/[#$%>]/, { timeout: 15000 });
});

test.afterEach(async () => {
  // A helper a failed test left running must not outlive it (and not hold a request at the relay).
  for (const h of [...running]) {
    h.child.kill('SIGKILL');
    await h.exit;
  }
});

test.afterAll(async () => {
  for (const h of [...running]) { h.child.kill('SIGKILL'); await h.exit; }
  // The passkey goes the way it came, so the specs that run after this one meet a store as it was.
  if (enrolled) {
    try {
      await openSettingsPasskeys();
      await page.locator('.pve-row', { hasText: KEY_LABEL }).getByRole('button', { name: 'Remove' }).click();
      await page.locator('.modal', { hasText: 'Remove passkey' }).getByRole('button', { name: 'Remove' }).click();
      await expect(page.locator('.pve-row', { hasText: KEY_LABEL })).toHaveCount(0);
    } catch (e) {
      console.error(`hostSudo.spec: could not remove the enrolled passkey through the UI: ${String((e as Error)?.message ?? e)}`);
    }
  }
  try {
    if (cdp && authenticatorId) await cdp.send('WebAuthn.removeVirtualAuthenticator', { authenticatorId });
    if (cdp) await cdp.send('WebAuthn.disable');
  } catch { /* the page may already be gone */ }
  try { await cdp?.detach(); } catch { /* same */ }
  await context?.close();
  if (root) fs.rmSync(root, { recursive: true, force: true });
});

test('approving in the prompt makes the helper exit 0', async () => {
  const h = startHelper();
  await promptOpens(h);
  await approveByClick();
  expect(await exitCodeOf(h), `the helper's output: ${JSON.stringify(h.log())}`).toBe(0);
  await expect(heading()).toBeHidden();
});

test('on open, focus is on the dialog and keys typed at once do nothing', async () => {
  const h = startHelper();
  await promptOpens(h);

  // Focus is on the panel itself, never on a button: the operator was typing into a terminal, and
  // a browser clicks the focused button on Enter and on Space.
  await expect(dialog()).toBeFocused();
  expect(await page.evaluate(() => document.activeElement?.tagName)).toBe('DIV');

  // Typed at once (inside the arming window), and again once it has passed with focus unchanged.
  await page.keyboard.press('Enter');
  await page.keyboard.press('Space');
  await expect(heading()).toBeVisible();
  expect(h.done()).toBe(false);

  await page.waitForTimeout(ARM_WAIT_MS);
  await expect(dialog()).toBeFocused();
  await page.keyboard.press('Enter');
  await page.keyboard.press('Space');
  await expect(heading()).toBeVisible();
  expect(h.done()).toBe(false);

  // Still pending and answerable: a pointer click on Approve ends it.
  await approveButton().click();
  expect(await exitCodeOf(h), `the helper's output: ${JSON.stringify(h.log())}`).toBe(0);
  await expect(heading()).toBeHidden();
});

test('the terminal behind does not receive what is typed while the prompt is open', async () => {
  const terminal = page.locator('.xterm-rows').first();
  // The terminal takes typing when nothing is in the way: the control for what follows.
  await page.keyboard.type('echo HSP_BEFORE\n');
  await expect(terminal).toContainText('HSP_BEFORE');

  const h = startHelper();
  await promptOpens(h);
  await page.keyboard.type('echo HSP_LEAK\n');
  await expect(dialog()).toBeFocused();
  expect(await page.evaluate(() => document.activeElement?.closest('[role="alertdialog"]') !== null)).toBe(true);

  await approveByClick();
  expect(await exitCodeOf(h), `the helper's output: ${JSON.stringify(h.log())}`).toBe(0);
  await expect(heading()).toBeHidden();

  // Keys reach the terminal in order, so once its echo of a later line is on screen, anything the
  // prompt had let through would be too. Focus went back to the terminal when the prompt closed.
  await page.keyboard.type('echo HSP_AFTER\n');
  await expect(terminal).toContainText('HSP_AFTER');
  await expect(terminal).not.toContainText('HSP_LEAK');
});

test('the prompt fits a phone screen', async () => {
  await page.setViewportSize({ width: 390, height: 844 });
  try {
    const h = startHelper();
    await promptOpens(h);

    const box = await dialog().boundingBox();
    expect(box, 'the dialog has a box').not.toBeNull();
    expect(box!.x).toBeGreaterThanOrEqual(0);
    expect(box!.y).toBeGreaterThanOrEqual(0);
    expect(box!.x + box!.width).toBeLessThanOrEqual(390);
    expect(box!.y + box!.height).toBeLessThanOrEqual(844);
    for (const button of [denyButton(), approveButton()]) {
      await expect(button).toBeVisible();
      await expect(button).toBeInViewport({ ratio: 1 });
    }

    await approveByClick();
    expect(await exitCodeOf(h), `the helper's output: ${JSON.stringify(h.log())}`).toBe(0);
    await expect(heading()).toBeHidden();
  } finally {
    await page.setViewportSize({ width: 1280, height: 720 });
  }
});

test('the command is shown as text, not markup', async () => {
  const markup = '<img src=x onerror="window.__hsXss=1">';
  const tty = '/dev/pts/7';
  const h = startHelper({ tty, command: markup });
  await promptOpens(h);

  // The literal characters are on the page as the command line, and nothing was made of them.
  await expect(page.locator('#hsp-command')).toContainText(markup);
  await expect(page.locator('#hsp-command > *')).toHaveCount(0);
  await expect(page.locator('img[src="x"]')).toHaveCount(0);
  expect(await page.evaluate(() => (window as unknown as { __hsXss?: number }).__hsXss)).toBeUndefined();

  // The terminal line and the caution that the words are the asker's own.
  await expect(page.locator('#hsp-asked')).toHaveText(`asked from ${tty}`);
  await expect(page.getByText(CAVEAT, { exact: true })).toBeVisible();

  await approveByClick();
  expect(await exitCodeOf(h), `the helper's output: ${JSON.stringify(h.log())}`).toBe(0);
  await expect(heading()).toBeHidden();
});

test('denying with the keyboard makes the helper exit 1 and closes the prompt', async () => {
  const h = startHelper();
  await promptOpens(h);

  // Tab from the panel reaches Deny before Approve; an Enter that began on Deny, once the prompt
  // is armed, acts. A command long enough to scroll is a Tab stop of its own in Chromium (a
  // scroller with nothing focusable inside is keyboard focusable), so Deny is one press away for a
  // short command and two for a long one: the test walks until it gets there, and fails if
  // Approve comes first.
  await page.waitForTimeout(ARM_WAIT_MS);
  for (let presses = 0; presses < 3 && !(await denyButton().evaluate((b) => b === document.activeElement)); presses += 1) {
    await page.keyboard.press('Tab');
    await expect(approveButton()).not.toBeFocused();
  }
  await expect(denyButton()).toBeFocused();
  coolingFrom = Date.now();
  await page.keyboard.press('Enter');

  expect(await exitCodeOf(h), `the helper's output: ${JSON.stringify(h.log())}`).toBe(1);
  await expect(heading()).toBeHidden();
});

test('the helper going away closes the prompt', async () => {
  test.setTimeout(90_000);
  // The denial above started 30 s of cooling, in which a request is answered "none" at once.
  if (coolingFrom !== null) {
    const left = COOLING_WAIT_MS - (Date.now() - coolingFrom);
    if (left > 0) await page.waitForTimeout(left);
  }

  const h = startHelper();
  await promptOpens(h);
  h.child.kill('SIGKILL');
  await h.exit;
  await expect(heading()).toBeHidden({ timeout: 5000 });
});
