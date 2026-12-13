// The helper run as a real process, the way PAM runs it. Under
// `auth sufficient pam_exec.so` an exit status of 0 IS an approval, so every
// run that has not recorded a verified approval must exit 1, however the file
// was reached: by its real path, through a symlinked directory or through a
// symlinked file. Node gives `import.meta.url` the resolved real path while
// `process.argv[1]` keeps the path as typed, so a guard that compares them
// without resolving both once exited 0 here and approved every sudo.
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const HELPER = path.resolve(import.meta.dirname, '../deploy/tmuxifier-sudo-helper.mjs');
const HELPER_URL = pathToFileURL(HELPER).href;

let tmp;
let linkedDir;
let linkedFile;
let wrapper;

beforeAll(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tmuxifier-sudo-proc-'));
  linkedDir = path.join(tmp, 'linked-dir');
  fs.symlinkSync(path.dirname(HELPER), linkedDir, 'dir');
  linkedFile = path.join(tmp, 'linked-helper.mjs');
  fs.symlinkSync(HELPER, linkedFile, 'file');
  wrapper = path.join(tmp, 'wrapper.mjs');
  fs.writeFileSync(wrapper, `import ${JSON.stringify(HELPER_URL)};\n`);
});

afterAll(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
});

function run(file, args = []) {
  const r = spawnSync(process.execPath, [file, ...args], { encoding: 'utf8', timeout: 15000, stdio: ['ignore', 'pipe', 'pipe'] });
  expect(r.error).toBeUndefined();
  return r;
}

describe('a run of the helper as a script fails closed', () => {
  test.each(['auth', 'enroll', 'bogus'])('by its real path with `%s` exits 1 and prints nothing', (arg) => {
    const r = run(HELPER, [arg]);
    expect(r.status).toBe(1);
    expect(r.stdout).toBe('');
    expect(r.stderr).toBe('');
  });

  test('by its real path with no arguments exits 1', () => {
    expect(run(HELPER).status).toBe(1);
  });

  test('through a symlinked directory with `auth` exits 1', () => {
    const r = run(path.join(linkedDir, path.basename(HELPER)), ['auth']);
    expect(r.status).toBe(1);
    expect(r.stdout).toBe('');
    expect(r.stderr).toBe('');
  });

  test('through a symlinked file with `auth` exits 1', () => {
    const r = run(linkedFile, ['auth']);
    expect(r.status).toBe(1);
    expect(r.stdout).toBe('');
    expect(r.stderr).toBe('');
  });

  // Through a symlink with NO argument the script path still resolves to the
  // helper, so it runs as the main script and exits 1 as well. That is not
  // what the fix relies on: PAM always passes `auth`, and the `auth` / `enroll`
  // argument alone makes the helper run whenever the path comparison cannot
  // (see the wrapper test). It is pinned here so a regression is visible.
  test('through a symlink with no argument also exits 1', () => {
    expect(run(linkedFile).status).toBe(1);
    expect(run(path.join(linkedDir, path.basename(HELPER))).status).toBe(1);
  });

  test.each(['auth', 'enroll'])('a wrapper that imports it and is run with `%s` still exits 1', (arg) => {
    expect(run(wrapper, [arg]).status).toBe(1);
  });
});

describe('importing the helper runs nothing', () => {
  test('a script that imports it exits 0 with exitCode untouched', () => {
    const r = run(wrapper);
    expect(r.status).toBe(0);
    expect(r.stdout).toBe('');
    expect(r.stderr).toBe('');
  });

  test('imported in-process it leaves process.exitCode undefined', async () => {
    const before = process.exitCode;
    await import('../deploy/tmuxifier-sudo-helper.mjs');
    expect(before).toBeUndefined();
    expect(process.exitCode).toBeUndefined();
  });
});
