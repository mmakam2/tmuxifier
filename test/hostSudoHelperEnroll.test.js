// `enroll`: how the root-owned configuration of the sudo helper is written from
// the server's passkey store. Run as the real helper process (a per-test COPY,
// see test/helpers/hostSudoHelperBench.js) against real passkey files made from
// real keys; where a configuration has to work, the `auth` run is started on it
// and answers a real signature.
//
// The passkey store is written by the service user, so everything in it is
// hostile to the root terminal that reads it: labels, dates, ids and keys are
// checked and cleaned before they are printed or stored, and a refusal writes
// nothing at all.
import { afterEach, describe, expect, test } from 'vitest';
import { spawnSync } from 'node:child_process';
import { createHash, generateKeyPairSync, randomBytes, sign as cryptoSign } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { HELPER_VERSION, coseToJwk, verifyApproval } from '../deploy/tmuxifier-sudo-helper.mjs';
import { enc } from './helpers/cbor.js';
import {
  HELPER, ORIGIN, RP, SERVICE_USER, answerFor, authenticator, makeWorld, peer, runCleanups, runHelper,
} from './helpers/hostSudoHelperBench.js';
import { b64u, buildAuthData, buildClientData, FLAG_UP, FLAG_UV, makeAuthenticator } from './helpers/webauthnFixtures.js';

afterEach(runCleanups);

const chars = (...codes) => String.fromCodePoint(...codes);
const CUT = chars(0x2026);
const MiB = 1024 * 1024;

// ---- fixtures -------------------------------------------------------------

// An entry the way `passkeyStore.js` writes it.
const entryOf = (auth, over = {}) => ({
  id: auth.id, label: 'laptop', publicKey: auth.cose.toString('base64url'), alg: -7,
  signCount: 0, transports: ['internal'], created: Date.UTC(2026, 11, 1, 12), lastUsed: null, ...over,
});
const storeOf = (credentials, over = {}) => ({
  version: 1, passkeyOnly: false, rpId: RP, userHandle: 'AAAAAAAAAAAAAAAAAAAAAA', credentials, ...over,
});

// A world with a passkeys file; `store` is an object (written as JSON) or the
// exact text of the file.
function worldWith(store) {
  const world = makeWorld();
  world.passkeysPath = path.join(world.dir, 'passkeys.json');
  fs.writeFileSync(world.passkeysPath, typeof store === 'string' ? store : JSON.stringify(store), { mode: 0o600 });
  return world;
}

const baseArgs = (world, extra = []) => [
  '--passkeys', world.passkeysPath, '--service-user', SERVICE_USER, '--socket', world.socketPath,
  '--config', world.configPath, '--state-dir', world.stateDir, ...extra,
];

// `{ status, stdout, stderr }`. Nothing is on stdin (no terminal), and the
// process has no environment: `enroll` needs none. `umask` runs it under a
// shell that has set one, to show the modes are the helper's own doing.
function enroll(world, args, { umask } = {}) {
  const argv = [world.helper, 'enroll', ...args];
  const r = umask === undefined
    ? spawnSync(process.execPath, argv, { env: {}, encoding: 'utf8', timeout: 20000, stdio: ['ignore', 'pipe', 'pipe'] })
    : spawnSync('/bin/sh', ['-c', `umask ${umask} && exec "$0" "$@"`, process.execPath, ...argv], {
      env: {}, encoding: 'utf8', timeout: 20000, stdio: ['ignore', 'pipe', 'pipe'],
    });
  expect(r.error).toBeUndefined();
  return r;
}

const readConfig = (world) => JSON.parse(fs.readFileSync(world.configPath, 'utf8'));
const fingerprintOf = (publicKey) => `SHA256:${createHash('sha256').update(publicKey.export({ type: 'spki', format: 'der' })).digest('base64').replace(/=+$/, '')}`;

// Paths that do not exist yet: a refusal must leave them that way.
function freshPaths(world) {
  return {
    cfgDir: path.join(world.dir, 'newcfg'),
    configPath: path.join(world.dir, 'newcfg', 'config.json'),
    stateDir: path.join(world.dir, 'newstate'),
  };
}
const argsAt = (world, p, extra = []) => [
  '--passkeys', world.passkeysPath, '--service-user', SERVICE_USER, '--socket', world.socketPath,
  '--config', p.configPath, '--state-dir', p.stateDir, ...extra,
];
function expectNothingWritten(p) {
  expect(fs.existsSync(p.cfgDir), 'the configuration directory was created').toBe(false);
  expect(fs.existsSync(p.stateDir), 'the state directory was created').toBe(false);
}

// A passkey of another algorithm, with a COSE key built here.
const ed25519 = () => {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const x = Buffer.from(publicKey.export({ format: 'jwk' }).x, 'base64url');
  return { publicKey, privateKey, x, cose: enc(new Map([[1, 1], [3, -8], [-1, 6], [-2, x]])), id: b64u(Buffer.from('cred-ed25519')) };
};
const rsa = () => {
  const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const jwk = publicKey.export({ format: 'jwk' });
  const n = Buffer.from(jwk.n, 'base64url');
  const e = Buffer.from(jwk.e, 'base64url');
  return { publicKey, privateKey, jwk, cose: enc(new Map([[1, 3], [3, -257], [-1, n], [-2, e]])), id: b64u(Buffer.from('cred-rs256')) };
};

// ---- what a run writes ----------------------------------------------------

describe('enroll writes the configuration', () => {
  test('--all writes a config the auth run accepts', async () => {
    const world = worldWith(storeOf([entryOf(authenticator)]));
    const r = enroll(world, baseArgs(world, ['--all']));
    expect(r.status, r.stderr).toBe(0);
    expect(readConfig(world)).toEqual({
      version: 1, serviceUser: SERVICE_USER, socketPath: world.socketPath, rpId: RP, stateDir: world.stateDir,
      credentials: [{ id: authenticator.id, label: 'laptop', alg: -7, jwk: authenticator.publicKey.export({ format: 'jwk' }) }],
    });
    // The control that this is a configuration and not just a file: the real
    // `auth` run reads it and approves a real signature.
    const p = await peer(world, (req, reply) => reply(answerFor(req)));
    const run = await runHelper(world);
    expect(p.requests).toHaveLength(1);
    expect(p.requests[0].credentialIds).toEqual([authenticator.id]);
    expect(run.code).toBe(0);
    // No terminal on stdin (a script): the flags write without asking.
    expect(r.stdout).not.toContain('[y/N]');
  });

  // The line is the number, the date, the fingerprint and last the label in
  // quotes: the label is the only part that came out of the file as text, so
  // nothing a label says can sit in front of the real date and fingerprint.
  test('lists date added, fingerprint and label, one line per passkey', () => {
    const phone = makeAuthenticator({ credentialId: Buffer.from('cred-0002') });
    const world = worldWith(storeOf([
      entryOf(authenticator),
      entryOf(phone, { label: 'phone', created: Date.UTC(2026, 10, 3, 8) }),
    ]));
    const r = enroll(world, baseArgs(world, ['--all']));
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toMatch(/^ 1\. \d{4}-\d{2}-\d{2}  SHA256:[A-Za-z0-9+/]{43}  "laptop"$/m);
    const lines = r.stdout.split('\n').filter((l) => /^ \d+\. /.test(l));
    expect(lines).toHaveLength(2);
    expect(lines[0]).toBe(` 1. 2026-12-01  ${fingerprintOf(authenticator.publicKey)}  "laptop"`);
    expect(lines[1]).toBe(` 2. 2026-11-03  ${fingerprintOf(phone.publicKey)}  "phone"`);
    expect(r.stdout).toContain(RP);
  });

  test('with ten passkeys the number takes two characters and is not padded', () => {
    const keys = Array.from({ length: 10 }, (_, i) => makeAuthenticator({ credentialId: Buffer.from(`cred-${String(i).padStart(4, '0')}`) }));
    const world = worldWith(storeOf(keys.map((a, i) => entryOf(a, { label: `key ${i + 1}` }))));
    const p = freshPaths(world);
    const r = enroll(world, argsAt(world, p, ['--pick', '1']));
    expect(r.status, r.stderr).toBe(0);
    const lines = r.stdout.split('\n').filter((l) => /^ \d+\. /.test(l));
    expect(lines).toHaveLength(10);
    expect(lines[0]).toBe(` 1. 2026-12-01  ${fingerprintOf(keys[0].publicKey)}  "key 1"`);
    expect(lines[9]).toBe(` 10. 2026-12-01  ${fingerprintOf(keys[9].publicKey)}  "key 10"`);
  });

  test('a label that imitates a fingerprint or ends in wide blanks cannot move the real date and fingerprint', () => {
    const fingerprint = fingerprintOf(authenticator.publicKey);
    const wide = String.fromCharCode(0x3000);
    const labels = [
      // (a) the label says what the fingerprint column says (the key is public)
      `laptop ${fingerprint}`,
      // (b) the label fills an 80-column row, so that what follows it wraps
      `${fingerprint}${wide.repeat(13)}`,
    ];
    const front = ` 1. 2026-12-01  ${fingerprint}  "`;
    for (const label of labels) {
      const world = worldWith(storeOf([entryOf(authenticator, { label })]));
      const r = enroll(world, baseArgs(world, ['--all']));
      expect(r.status, r.stderr).toBe(0);
      const rows = r.stdout.split('\n').filter((l) => /^ \d+\. /.test(l));
      expect(rows).toHaveLength(1);
      // The number, the real date and the real fingerprint come first, and the
      // label's text only after them, inside the quotes, last on the line.
      expect(rows[0].startsWith(front)).toBe(true);
      expect(rows[0].slice(front.length)).toBe(`${label}"`);
      expect(readConfig(world).credentials[0].label).toBe(label);
    }
  });

  test('--pick 2 keeps only the second', () => {
    const phone = makeAuthenticator({ credentialId: Buffer.from('cred-0002') });
    const world = worldWith(storeOf([entryOf(authenticator), entryOf(phone, { label: 'phone' })]));
    const r = enroll(world, baseArgs(world, ['--pick', '2']));
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).not.toContain('[y/N]');
    const { credentials } = readConfig(world);
    expect(credentials.map((c) => [c.id, c.label])).toEqual([[phone.id, 'phone']]);
  });

  test('--pick keeps the order of the list, however it is written', () => {
    const phone = makeAuthenticator({ credentialId: Buffer.from('cred-0002') });
    const world = worldWith(storeOf([entryOf(authenticator), entryOf(phone, { label: 'phone' })]));
    expect(enroll(world, baseArgs(world, ['--pick', '2,1'])).status).toBe(0);
    expect(readConfig(world).credentials.map((c) => c.id)).toEqual([authenticator.id, phone.id]);
  });

  test('enrolls an Ed25519 key that then verifies', () => {
    const key = ed25519();
    const world = worldWith(storeOf([{ ...entryOf(authenticator), id: key.id, publicKey: key.cose.toString('base64url'), alg: -8 }]));
    const r = enroll(world, baseArgs(world, ['--all']));
    expect(r.status, r.stderr).toBe(0);
    const config = readConfig(world);
    expect(config.credentials).toEqual([{ id: key.id, label: 'laptop', alg: -8, jwk: { kty: 'OKP', crv: 'Ed25519', x: b64u(key.x) } }]);
    // Ed25519 signs authData || sha256(clientDataJSON) itself, no prehash.
    const nonce = randomBytes(32);
    const authData = buildAuthData({ rpId: RP, flags: FLAG_UP | FLAG_UV, signCount: 3 });
    const clientDataJSON = buildClientData({ type: 'webauthn.get', challenge: nonce, origin: ORIGIN });
    const signature = cryptoSign(null, Buffer.concat([authData, createHash('sha256').update(clientDataJSON).digest()]), key.privateKey);
    const answer = { v: 1, status: 'answer', id: key.id, clientDataJSON: b64u(clientDataJSON), authenticatorData: b64u(authData), signature: b64u(signature) };
    expect(verifyApproval({ answer, nonce, config, storedSignCount: 0 }).signCount).toBe(3);
  });

  test('enrolls an RS256 key', () => {
    const key = rsa();
    const world = worldWith(storeOf([{ ...entryOf(authenticator), id: key.id, publicKey: key.cose.toString('base64url'), alg: -257 }]));
    const r = enroll(world, baseArgs(world, ['--all']));
    expect(r.status, r.stderr).toBe(0);
    const config = readConfig(world);
    expect(config.credentials).toEqual([{ id: key.id, label: 'laptop', alg: -257, jwk: { kty: 'RSA', n: key.jwk.n, e: key.jwk.e } }]);
    const nonce = randomBytes(32);
    const authData = buildAuthData({ rpId: RP, flags: FLAG_UP | FLAG_UV, signCount: 1 });
    const clientDataJSON = buildClientData({ type: 'webauthn.get', challenge: nonce, origin: ORIGIN });
    const signature = cryptoSign('sha256', Buffer.concat([authData, createHash('sha256').update(clientDataJSON).digest()]), key.privateKey);
    const answer = { v: 1, status: 'answer', id: key.id, clientDataJSON: b64u(clientDataJSON), authenticatorData: b64u(authData), signature: b64u(signature) };
    expect(verifyApproval({ answer, nonce, config, storedSignCount: 0 }).signCount).toBe(1);
  });

  test('enrolling again replaces the list', () => {
    const phone = makeAuthenticator({ credentialId: Buffer.from('cred-0002') });
    const world = worldWith(storeOf([entryOf(authenticator), entryOf(phone, { label: 'phone' })]));
    expect(enroll(world, baseArgs(world, ['--all'])).status).toBe(0);
    expect(readConfig(world).credentials).toHaveLength(2);
    expect(enroll(world, baseArgs(world, ['--pick', '1'])).status).toBe(0);
    expect(readConfig(world).credentials.map((c) => c.id)).toEqual([authenticator.id]);
    // Replaced atomically, and nothing is left beside it.
    expect(fs.readdirSync(world.cfgDir)).toEqual(['config.json']);
  });

  test('a symlink where the configuration goes is replaced, never written through', () => {
    const world = worldWith(storeOf([entryOf(authenticator)]));
    const victim = path.join(world.dir, 'victim');
    fs.writeFileSync(victim, 'untouched');
    fs.symlinkSync(victim, world.configPath);
    const r = enroll(world, baseArgs(world, ['--all']));
    expect(r.status, r.stderr).toBe(0);
    expect(fs.readFileSync(victim, 'utf8')).toBe('untouched');
    expect(fs.lstatSync(world.configPath).isFile()).toBe(true);
    expect(readConfig(world).credentials).toHaveLength(1);
  });

  test('the written config and state dir are 0644 / 0700 and owned by the caller, whatever the umask', () => {
    const world = worldWith(storeOf([entryOf(authenticator)]));
    const p = freshPaths(world);
    const r = enroll(world, argsAt(world, p, ['--all']), { umask: '077' });
    expect(r.status, r.stderr).toBe(0);
    const uid = process.geteuid();
    for (const [file, mode] of [[p.configPath, 0o644], [p.stateDir, 0o700], [p.cfgDir, 0o755]]) {
      const st = fs.statSync(file);
      expect(st.mode & 0o777, file).toBe(mode);
      expect(st.uid, file).toBe(uid);
    }
    expect(fs.readdirSync(p.cfgDir)).toEqual(['config.json']);
    expect(fs.readdirSync(p.stateDir)).toEqual([]);
  });

  test('an existing state dir is kept as it is, with what is in it', () => {
    const world = worldWith(storeOf([entryOf(authenticator)]));
    fs.writeFileSync(path.join(world.stateDir, 'counters.json'), '{"x":4}', { mode: 0o600 });
    expect(enroll(world, baseArgs(world, ['--all'])).status).toBe(0);
    expect(fs.readFileSync(path.join(world.stateDir, 'counters.json'), 'utf8')).toBe('{"x":4}');
    expect(fs.statSync(world.stateDir).mode & 0o777).toBe(0o700);
  });

  test('without --state-dir the default is /var/lib/tmuxifier-sudo', () => {
    expect(fs.readFileSync(HELPER, 'utf8')).toContain("'/var/lib/tmuxifier-sudo'");
  });
});

// ---- what it refuses ------------------------------------------------------

describe('enroll refuses, and writes nothing', () => {
  const good = () => entryOf(authenticator);
  const text = (obj) => JSON.stringify(obj);
  const padded = (to) => {
    const body = text(storeOf([good()]));
    return body + ' '.repeat(to - Buffer.byteLength(body));
  };

  test.each([
    ['no rpId', () => storeOf([good()], { rpId: undefined })],
    ['an rpId that is not a string', () => storeOf([good()], { rpId: 7 })],
    ['an empty rpId', () => storeOf([good()], { rpId: '' })],
    ['an rpId with a slash in it', () => storeOf([good()], { rpId: 'example.com/x' })],
    ['an rpId with a control character in it', () => storeOf([good()], { rpId: `HOSTILE${chars(0x1b)}[2J` })],
    ['an rpId of 254 characters', () => storeOf([good()], { rpId: `${'a'.repeat(250)}.com` })],
    // The relay takes a relying party id in lower case only; enroll never rewrites one.
    ['an rpId in upper case', () => storeOf([good()], { rpId: 'Tmuxifier.Example.com' })],
    ['no credentials key', () => { const s = storeOf([good()]); delete s.credentials; return s; }],
    ['credentials that are not a list', () => storeOf([good()], { credentials: { a: 1 } })],
    ['an empty list of credentials', () => storeOf([])],
    ['more than 256 entries', () => storeOf(Array.from({ length: 257 }, () => ({ nothing: true })))],
    ['two entries with the same id', () => storeOf([good(), { ...good(), label: 'again' }])],
    ['nothing in it that can be used', () => storeOf([{ ...good(), publicKey: 'AAAA' }, 'junk', null])],
    ['text that is not JSON', () => '{"rpId":'],
    ['JSON that is not an object', () => '[]'],
    ['JSON null', () => 'null'],
    ['an empty file', () => ''],
    ['a file of 1 MiB and one byte', () => padded(MiB + 1)],
  ])('a passkeys file with %s', (_name, make) => {
    const world = worldWith(make());
    const p = freshPaths(world);
    const r = enroll(world, argsAt(world, p, ['--all']));
    expect(r.status).toBe(1);
    expectNothingWritten(p);
    expect(r.stderr).toMatch(/^[^\n]+\n$/); // one fixed line
    expect(r.stdout + r.stderr).not.toContain('HOSTILE');
  });

  test('a passkeys file of exactly 1 MiB is read', () => {
    const world = worldWith(padded(MiB));
    expect(fs.statSync(world.passkeysPath).size).toBe(MiB);
    expect(enroll(world, baseArgs(world, ['--all'])).status).toBe(0);
  });

  test('a passkeys file that is a symlink is not followed', () => {
    const world = worldWith(storeOf([good()]));
    const real = path.join(world.dir, 'real.json');
    fs.renameSync(world.passkeysPath, real);
    fs.symlinkSync(real, world.passkeysPath);
    const p = freshPaths(world);
    expect(enroll(world, argsAt(world, p, ['--all'])).status).toBe(1);
    expectNothingWritten(p);
  });

  test.each([
    ['a directory', (world) => { fs.rmSync(world.passkeysPath); fs.mkdirSync(world.passkeysPath); }],
    ['no file at all', (world) => { fs.rmSync(world.passkeysPath); }],
    ['a named pipe (which would block a plain open)', (world) => {
      fs.rmSync(world.passkeysPath);
      expect(spawnSync('mkfifo', [world.passkeysPath]).status).toBe(0);
    }],
  ])('a passkeys path that is %s', (_name, change) => {
    const world = worldWith(storeOf([good()]));
    change(world);
    const p = freshPaths(world);
    const r = enroll(world, argsAt(world, p, ['--all']));
    expect(r.status).toBe(1);
    expectNothingWritten(p);
  });

  test('a refusal leaves a configuration that is already there exactly as it was', () => {
    const world = worldWith(storeOf([], {}));
    fs.writeFileSync(world.configPath, 'the old configuration', { mode: 0o644 });
    expect(enroll(world, baseArgs(world, ['--all'])).status).toBe(1);
    expect(fs.readFileSync(world.configPath, 'utf8')).toBe('the old configuration');
    expect(fs.readdirSync(world.cfgDir)).toEqual(['config.json']);
  });

  const many = (n) => Array.from({ length: n }, (_, i) => makeAuthenticator({ credentialId: Buffer.from(`cred-${String(i).padStart(4, '0')}`) }));

  test('a selection of more than 16 passkeys is refused (the relay accepts at most 16 ids)', () => {
    const world = worldWith(storeOf(many(17).map((a, i) => entryOf(a, { label: `key ${i + 1}` }))));
    const p = freshPaths(world);
    expect(enroll(world, argsAt(world, p, ['--all'])).status).toBe(1);
    expectNothingWritten(p);
    const all = Array.from({ length: 17 }, (_, i) => i + 1).join(',');
    expect(enroll(world, argsAt(world, p, ['--pick', all])).status).toBe(1);
    expectNothingWritten(p);
  });

  test('16 passkeys are the most that can be enrolled, from a longer list too', () => {
    const world = worldWith(storeOf(many(17).map((a, i) => entryOf(a, { label: `key ${i + 1}` }))));
    const first16 = Array.from({ length: 16 }, (_, i) => i + 1).join(',');
    expect(enroll(world, baseArgs(world, ['--pick', first16])).status).toBe(0);
    expect(readConfig(world).credentials).toHaveLength(16);
    const world16 = worldWith(storeOf(many(16).map((a, i) => entryOf(a, { label: `key ${i + 1}` }))));
    expect(enroll(world16, baseArgs(world16, ['--all'])).status).toBe(0);
    expect(readConfig(world16).credentials).toHaveLength(16);
  });

  // The relay reads a request line of at most 4096 bytes, and the auth run refuses a configuration
  // whose longest request could pass that: enroll refuses to write one, and says what to do.
  test('passkeys whose ids together could not fit one request are refused with what to do, and fewer of them are written', () => {
    const big = Array.from({ length: 4 }, (_, i) => makeAuthenticator({ credentialId: Buffer.alloc(600, i + 1) }));
    expect(big[0].id).toHaveLength(800);
    const world = worldWith(storeOf(big.map((a, i) => entryOf(a, { label: `key ${i + 1}` }))));
    const p = freshPaths(world);
    const r = enroll(world, argsAt(world, p, ['--all']));
    expect(r.status).toBe(1);
    expectNothingWritten(p);
    expect(r.stderr).toBe('tmuxifier-sudo-helper enroll: the passkeys chosen have ids too long to fit one request together: choose fewer with --pick\n');
    expect(enroll(world, argsAt(world, p, ['--pick', '1,2,3'])).status).toBe(1);
    expectNothingWritten(p);
    const two = enroll(world, baseArgs(world, ['--pick', '1,2']));
    expect(two.status, two.stderr).toBe(0);
    expect(readConfig(world).credentials.map((c) => c.id)).toEqual([big[0].id, big[1].id]);
  });

  test.each([
    ['no --passkeys', (w) => baseArgs(w, ['--all']).slice(2)],
    ['no --service-user', (w) => baseArgs(w, ['--all']).filter((_, i) => i !== 2 && i !== 3)],
    ['no --socket', (w) => baseArgs(w, ['--all']).filter((_, i) => i !== 4 && i !== 5)],
    ['no --config', (w) => baseArgs(w, ['--all']).filter((_, i) => i !== 6 && i !== 7)],
    ['a relative --passkeys', (w) => ['--passkeys', 'passkeys.json', ...baseArgs(w, ['--all']).slice(2)]],
    ['a relative --config', (w) => [...baseArgs(w, ['--all']).slice(0, 6), '--config', 'config.json', ...baseArgs(w, ['--all']).slice(8)]],
    ['a relative --socket', (w) => [...baseArgs(w, ['--all']).slice(0, 4), '--socket', 's', ...baseArgs(w, ['--all']).slice(6)]],
    ['a relative --state-dir', (w) => [...baseArgs(w, ['--all']).slice(0, 8), '--state-dir', 'state', '--all']],
    ['an unknown argument', (w) => [...baseArgs(w, ['--all']), '--surprise', '1']],
    ['an argument given twice', (w) => [...baseArgs(w, ['--all']), '--config', w.configPath]],
    ['--all twice', (w) => baseArgs(w, ['--all', '--all'])],
    ['--all with --pick', (w) => baseArgs(w, ['--all', '--pick', '1'])],
    ['a value missing at the end', (w) => [...baseArgs(w, ['--all']), '--pick']],
    ['a stray word', (w) => [...baseArgs(w, ['--all']), 'now']],
    ['a service user that is a command', (w) => [...baseArgs(w, ['--all']).slice(0, 2), '--service-user', 'x; rm -rf /', ...baseArgs(w, ['--all']).slice(4)]],
    ['an empty service user', (w) => [...baseArgs(w, ['--all']).slice(0, 2), '--service-user', '', ...baseArgs(w, ['--all']).slice(4)]],
    ['--pick of 0', (w) => baseArgs(w, ['--pick', '0'])],
    ['--pick past the end of the list', (w) => baseArgs(w, ['--pick', '2'])],
    ['--pick of the same number twice', (w) => baseArgs(w, ['--pick', '1,1'])],
    ['--pick of nothing', (w) => baseArgs(w, ['--pick', ''])],
    ['--pick with a trailing comma', (w) => baseArgs(w, ['--pick', '1,'])],
    ['--pick with words', (w) => baseArgs(w, ['--pick', 'all'])],
    ['--pick with a leading zero', (w) => baseArgs(w, ['--pick', '01'])],
    ['--pick with a space', (w) => baseArgs(w, ['--pick', '1, 2'])],
    ['neither --all nor --pick and no terminal to ask on', (w) => baseArgs(w)],
  ])('%s', (_name, argsOf) => {
    const world = worldWith(storeOf([good()]));
    const p = freshPaths(world);
    // The same arguments, pointed at paths that must stay unborn.
    const args = argsOf(world).map((a) => (a === world.configPath ? p.configPath : a === world.stateDir ? p.stateDir : a));
    const r = enroll(world, args);
    expect(r.status).toBe(1);
    expectNothingWritten(p);
    expect(fs.existsSync(world.configPath)).toBe(false);
    expect(r.stderr).not.toBe('');
  });

  test('a state dir that exists but is writable by others is refused, and no configuration is left', () => {
    const world = worldWith(storeOf([good()]));
    fs.chmodSync(world.stateDir, 0o777);
    const r = enroll(world, baseArgs(world, ['--all']));
    expect(r.status).toBe(1);
    expect(fs.readdirSync(world.cfgDir)).toEqual([]);
  });

  test('a state dir that is a file is refused', () => {
    const world = worldWith(storeOf([good()]));
    fs.rmdirSync(world.stateDir);
    fs.writeFileSync(world.stateDir, '');
    const r = enroll(world, baseArgs(world, ['--all']));
    expect(r.status).toBe(1);
    expect(fs.readdirSync(world.cfgDir)).toEqual([]);
  });

  // The configuration is only worth writing if the `auth` run will read it, and
  // `enroll` asks the very code that will: the configuration reader, on the
  // file it has just written, before that file is put in place.
  test('a helper file that is writable by group (the auth run would refuse to start) is refused, and nothing is written', () => {
    const world = worldWith(storeOf([good()]));
    fs.chmodSync(world.helper, 0o664);
    const p = freshPaths(world);
    expect(enroll(world, argsAt(world, p, ['--all'])).status).toBe(1);
    expectNothingWritten(p);
  });

  test('a configuration directory that is writable by others is refused, and nothing is left in it', () => {
    const world = worldWith(storeOf([good()]));
    fs.chmodSync(world.cfgDir, 0o777);
    expect(enroll(world, baseArgs(world, ['--all'])).status).toBe(1);
    expect(fs.readdirSync(world.cfgDir)).toEqual([]);
  });

  test('a configuration path that is a directory is refused, and nothing is left beside it', () => {
    const world = worldWith(storeOf([good()]));
    fs.mkdirSync(world.configPath);
    expect(enroll(world, baseArgs(world, ['--all'])).status).toBe(1);
    expect(fs.readdirSync(world.cfgDir)).toEqual(['config.json']);
    expect(fs.readdirSync(world.configPath)).toEqual([]);
  });
});

// ---- what comes out of the file -------------------------------------------

describe('enroll treats the passkey store as hostile', () => {
  const RLO = chars(0x202e);
  // Everything that may not reach a terminal, as a test of a whole output:
  // controls other than the newline between lines, DEL, C1, the separators and
  // the bidi controls.
  const hazards = (text) => {
    const found = [];
    for (const ch of text) {
      const c = ch.codePointAt(0);
      if ((c < 0x20 && c !== 0x0a) || (c >= 0x7f && c <= 0x9f) || c === 0x2028 || c === 0x2029
        || c === 0x061c || c === 0x200e || c === 0x200f
        || (c >= 0x202a && c <= 0x202e) || (c >= 0x2066 && c <= 0x2069)) found.push(c.toString(16));
    }
    return found;
  };

  test('a label loses the left-to-right, right-to-left and Arabic letter marks, in the list and in the config', () => {
    const label = `la${chars(0x200e)}p${chars(0x200f)}to${chars(0x061c)}p${chars(0x200f, 0x061c, 0x200e)}`;
    const world = worldWith(storeOf([entryOf(authenticator, { label })]));
    const r = enroll(world, baseArgs(world, ['--all']));
    expect(r.status, r.stderr).toBe(0);
    expect(hazards(r.stdout + r.stderr)).toEqual([]);
    expect(r.stdout).toMatch(/^ 1\. \d{4}-\d{2}-\d{2}  SHA256:[A-Za-z0-9+/]{43}  "laptop"$/m);
    expect(readConfig(world).credentials[0].label).toBe('laptop');
    expect(hazards(fs.readFileSync(world.configPath, 'utf8'))).toEqual([]);
  });

  test('a label is cleaned before it is printed and before it is stored', () => {
    const label = `evil${chars(0x1b)}[2J${RLO}name${chars(7)}${chars(0x85)}\nsecond line${chars(0x2028)}`;
    const world = worldWith(storeOf([entryOf(authenticator, { label })]));
    const r = enroll(world, baseArgs(world, ['--all']));
    expect(r.status, r.stderr).toBe(0);
    expect(hazards(r.stdout)).toEqual([]);
    expect(hazards(r.stderr)).toEqual([]);
    expect(r.stdout).toContain('evil[2Jnamesecond line');
    const config = readConfig(world);
    expect(config.credentials[0].label).toBe('evil[2Jnamesecond line');
    expect(hazards(fs.readFileSync(world.configPath, 'utf8'))).toEqual([]);
  });

  test('a label of 100000 characters is cut to 64, mark included, in the list and in the config', () => {
    const world = worldWith(storeOf([entryOf(authenticator, { label: 'x'.repeat(100000) })]));
    const r = enroll(world, baseArgs(world, ['--all']));
    expect(r.status, r.stderr).toBe(0);
    expect(readConfig(world).credentials[0].label).toBe(`${'x'.repeat(63)}${CUT}`);
    expect(r.stdout).toContain(`${'x'.repeat(63)}${CUT}`);
    expect(r.stdout).not.toContain('x'.repeat(64));
  });

  test.each([
    ['no label', undefined],
    ['a label that is a number', 7],
    ['a label that is an object', { a: 1 }],
  ])('%s is an empty label, and the line still reads', (_name, label) => {
    const world = worldWith(storeOf([entryOf(authenticator, { label })]));
    const r = enroll(world, baseArgs(world, ['--all']));
    expect(r.status, r.stderr).toBe(0);
    expect(readConfig(world).credentials[0].label).toBe('');
    expect(r.stdout).toMatch(/^ 1\. \d{4}-\d{2}-\d{2}  SHA256:[A-Za-z0-9+/]{43}  ""$/m);
  });

  test.each([
    ['text', `2026-01-01${chars(0x1b)}[2JHOSTILE`],
    ['a negative number', -1],
    ['a number past year 9999', 253402300800000],
    ['a number that is not whole', 1.5],
    ['an object', { a: 1 }],
    ['nothing', undefined],
  ])('a date added that is %s prints as a row of dashes, as wide as a date', (_name, created) => {
    const world = worldWith(storeOf([entryOf(authenticator, { created })]));
    const r = enroll(world, baseArgs(world, ['--all']));
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toMatch(/^ 1\. -{10}  SHA256:[A-Za-z0-9+/]{43}  "laptop"$/m);
    expect(r.stdout).not.toContain('HOSTILE');
  });

  test('the first and the last date it can print', () => {
    const phone = makeAuthenticator({ credentialId: Buffer.from('cred-0002') });
    const world = worldWith(storeOf([
      entryOf(authenticator, { created: 0 }),
      entryOf(phone, { created: 253402300799999 }),
    ]));
    const r = enroll(world, baseArgs(world, ['--all']));
    expect(r.stdout).toMatch(/^ 1\. 1970-01-01  SHA256:[A-Za-z0-9+/]{43}  "laptop"$/m);
    expect(r.stdout).toMatch(/^ 2\. 9999-12-31  SHA256:[A-Za-z0-9+/]{43}  "laptop"$/m);
  });

  test.each([
    ['an id with a control character', (a) => entryOf(a, { id: `HOSTILE${chars(0x1b)}[2J` })],
    ['an id with a space', (a) => entryOf(a, { id: 'not base64url' })],
    ['an id of 4n + 1 characters', (a) => entryOf(a, { id: 'AAAAA' })],
    ['an id that is not a string', (a) => entryOf(a, { id: 12 })],
    ['an id that is far too long', (a) => entryOf(a, { id: 'A'.repeat(2000) })],
    ['an id longer than the relay takes (1028 characters)', (a) => entryOf(a, { id: 'A'.repeat(1028) })],
    ['a public key that is not base64url', (a) => entryOf(a, { publicKey: 'HOSTILE!!' })],
    ['a public key that is not CBOR', (a) => entryOf(a, { publicKey: 'AAAAAAAA' })],
    ['a public key of another algorithm than the entry says', (a) => entryOf(a, { alg: -8 })],
    ['an algorithm that is not supported', (a) => entryOf(a, { alg: -35 })],
    ['an entry that is not an object', () => 'HOSTILE'],
  ])('an entry with %s is skipped with a fixed notice, and what it holds is never printed', (_name, make) => {
    const phone = makeAuthenticator({ credentialId: Buffer.from('cred-0002') });
    const world = worldWith(storeOf([make(authenticator), entryOf(phone, { label: 'phone' })]));
    const r = enroll(world, baseArgs(world, ['--all']));
    expect(r.status, r.stderr).toBe(0);
    expect(readConfig(world).credentials.map((c) => c.id)).toEqual([phone.id]);
    // The list counts only what can be enrolled, so `--pick 1` means the phone.
    expect(r.stdout).toMatch(/^ 1\. \d{4}-\d{2}-\d{2}  SHA256:[A-Za-z0-9+/]{43}  "phone"$/m);
    expect(r.stderr).toBe('skipped 1 entry of the passkeys file that cannot be used\n');
    expect(r.stdout + r.stderr).not.toContain('HOSTILE');
    expect(hazards(r.stdout + r.stderr)).toEqual([]);
  });

  test('a key that is not on its curve is skipped', () => {
    const x = Buffer.alloc(32, 7);
    const cose = enc(new Map([[1, 2], [3, -7], [-1, 1], [-2, x], [-3, x]]));
    const world = worldWith(storeOf([entryOf(authenticator, { publicKey: cose.toString('base64url') })]));
    const p = freshPaths(world);
    expect(enroll(world, argsAt(world, p, ['--all'])).status).toBe(1);
    expectNothingWritten(p);
  });

  test('the passkeys file is never named, and neither is any text of it, when it fails', () => {
    const world = worldWith('HOSTILE {');
    const r = enroll(world, baseArgs(world, ['--all']));
    expect(r.status).toBe(1);
    expect(r.stdout + r.stderr).not.toContain('HOSTILE');
    expect(r.stdout + r.stderr).not.toContain(world.passkeysPath);
  });
});

// ---- asking at a terminal -------------------------------------------------

// A terminal for the run's stdin and stdout, made by script(1): the helper
// sees a tty, the test types an answer.
const hasScript = spawnSync('script', ['--version']).status === 0;
describe.skipIf(!hasScript)('enroll at a terminal', () => {
  function atTerminal(world, args, typed) {
    const quote = (a) => `'${a.replaceAll("'", "'\\''")}'`;
    const command = [process.execPath, world.helper, 'enroll', ...args].map(quote).join(' ');
    const r = spawnSync('script', ['--quiet', '--return', '--command', command, '/dev/null'], {
      input: typed, env: { PATH: process.env.PATH }, encoding: 'utf8', timeout: 20000,
    });
    expect(r.error).toBeUndefined();
    return r;
  }
  const two = () => {
    const phone = makeAuthenticator({ credentialId: Buffer.from('cred-0002') });
    return { phone, world: worldWith(storeOf([entryOf(authenticator), entryOf(phone, { label: 'phone' })])) };
  };

  test('a number picks that passkey, after the list is shown', () => {
    const { phone, world } = two();
    const r = atTerminal(world, baseArgs(world), '2\n');
    expect(r.status, r.stdout).toBe(0);
    expect(r.stdout).toMatch(/ 1\. \d{4}-\d{2}-\d{2}  SHA256:\S{43}  "laptop"/);
    expect(r.stdout).toMatch(/ 2\. \d{4}-\d{2}-\d{2}  SHA256:\S{43}  "phone"/);
    expect(readConfig(world).credentials.map((c) => c.id)).toEqual([phone.id]);
  });

  test('"all" picks every passkey', () => {
    const { world } = two();
    const r = atTerminal(world, baseArgs(world), 'all\n');
    expect(r.status, r.stdout).toBe(0);
    expect(readConfig(world).credentials).toHaveLength(2);
  });

  test.each([['nonsense', 'banana\n'], ['a number past the list', '3\n'], ['nothing but Enter', '\n'], ['Ctrl-D at the prompt', chars(4)]])('without --all or --pick, %s refuses and writes nothing', (_name, typed) => {
    const { world } = two();
    const p = freshPaths(world);
    const r = atTerminal(world, argsAt(world, p), typed);
    expect(r.status).toBe(1);
    expectNothingWritten(p);
  });

  test('without --all or --pick the numbered choice is the confirmation: no second question', () => {
    const { world } = two();
    const r = atTerminal(world, baseArgs(world), '1\n');
    expect(r.status, r.stdout).toBe(0);
    expect(r.stdout).not.toContain('[y/N]');
  });

  // --all and --pick name what to write, but a person at a terminal is shown
  // exactly what that comes to (from the one read of the file) and says yes.
  // The listing the numbers refer to is the one the question repeats from.
  describe('with --all or --pick, it shows what will be written and asks', () => {
    const tail = (out) => out.slice(out.indexOf('To be written:'));

    test.each([['y\n'], ['yes\n'], ['Y\n'], ['  YES  \n'], ['\tYeS\n']])('an answer of %j writes', (typed) => {
      const { world } = two();
      const r = atTerminal(world, baseArgs(world, ['--all']), typed);
      expect(r.status, r.stdout).toBe(0);
      expect(r.stdout).toContain('Write these 2 passkeys? [y/N] ');
      expect(readConfig(world).credentials).toHaveLength(2);
    });

    test.each([
      ['n', 'n\n'], ['no', 'no\n'], ['an empty line', '\n'], ['yes please', 'yes please\n'], ['ye', 'ye\n'],
      ['y and a word', 'y n\n'], ['a digit', '1\n'], ['end of input', chars(4)],
    ])('an answer of %s writes nothing: no config, no state dir, exit 1', (_name, typed) => {
      const { world } = two();
      const p = freshPaths(world);
      const r = atTerminal(world, argsAt(world, p, ['--all']), typed);
      expect(r.status).toBe(1);
      expect(r.stdout).toContain('Write these 2 passkeys? [y/N] ');
      expectNothingWritten(p);
    });

    test('--pick 2 shows only the second passkey in the question\'s listing, and writes it on yes', () => {
      const { phone, world } = two();
      const r = atTerminal(world, baseArgs(world, ['--pick', '2']), 'yes\n');
      expect(r.status, r.stdout).toBe(0);
      // The full listing comes first; the question's own is the one after the marker.
      expect(r.stdout.indexOf('"laptop"')).toBeGreaterThan(-1);
      const shown = tail(r.stdout);
      expect(shown).toMatch(/ 2\. \d{4}-\d{2}-\d{2}  SHA256:\S{43}  "phone"/);
      expect(shown).not.toContain('"laptop"');
      expect(shown).not.toMatch(/ 1\. /);
      expect(shown).toContain('Write this 1 passkey? [y/N] ');
      expect(readConfig(world).credentials.map((c) => c.id)).toEqual([phone.id]);
    });

    test('--pick 2 refused at the question writes nothing', () => {
      const { world } = two();
      const p = freshPaths(world);
      const r = atTerminal(world, argsAt(world, p, ['--pick', '2']), 'n\n');
      expect(r.status).toBe(1);
      expect(tail(r.stdout)).toContain('Write this 1 passkey? [y/N] ');
      expectNothingWritten(p);
    });

    test('a selection it would refuse anyway is refused before anything is asked', () => {
      const keys = Array.from({ length: 17 }, (_, i) => makeAuthenticator({ credentialId: Buffer.from(`cred-${String(i).padStart(4, '0')}`) }));
      const world = worldWith(storeOf(keys.map((a, i) => entryOf(a, { label: `key ${i + 1}` }))));
      const p = freshPaths(world);
      const r = atTerminal(world, argsAt(world, p, ['--all']), 'y\n');
      expect(r.status).toBe(1);
      expect(r.stdout).not.toContain('[y/N]');
      expectNothingWritten(p);
    });
  });
});

// ---- the key reader -------------------------------------------------------

describe('coseToJwk', () => {
  const ed = ed25519();
  const rs = rsa();
  const modulus = Buffer.from(rs.jwk.n, 'base64url');
  const rsaWith = (n, e) => enc(new Map([[1, 3], [3, -257], [-1, n], [-2, e]]));
  const ec = () => {
    const jwk = authenticator.publicKey.export({ format: 'jwk' });
    return { x: Buffer.from(jwk.x, 'base64url'), y: Buffer.from(jwk.y, 'base64url'), jwk };
  };
  const es256 = (over = []) => {
    const { x, y } = ec();
    return new Map([[1, 2], [3, -7], [-1, 1], [-2, x], [-3, y], ...over]);
  };

  test('reads the three key types the login verifier accepts', () => {
    const { x, y } = ec().jwk;
    expect(coseToJwk(authenticator.cose)).toEqual({ alg: -7, jwk: { kty: 'EC', crv: 'P-256', x, y } });
    expect(coseToJwk(ed.cose)).toEqual({ alg: -8, jwk: { kty: 'OKP', crv: 'Ed25519', x: b64u(ed.x) } });
    expect(coseToJwk(rs.cose)).toEqual({ alg: -257, jwk: { kty: 'RSA', n: rs.jwk.n, e: rs.jwk.e } });
  });

  test('a label it does not use is ignored, as the login verifier does', () => {
    expect(coseToJwk(enc(es256([[99, 'whatever'], [100, -5]]))).alg).toBe(-7);
  });

  test.each([
    ['nothing', () => Buffer.alloc(0)],
    ['not a buffer', () => 'AAAA'],
    ['a key of 2049 bytes', () => enc(es256([[99, Buffer.alloc(2000)]]))],
    ['an integer, not a map', () => enc(5)],
    ['a byte string, not a map', () => enc(Buffer.alloc(40))],
    ['an array, not a map', () => enc([1, 2])],
    ['bytes after the map', () => Buffer.concat([enc(es256()), Buffer.from([0])])],
    ['a map cut short', () => enc(es256()).subarray(0, 40)],
    ['an array inside the map (key_ops)', () => enc(es256([[4, [1]]]))],
    ['a map key that is a byte string', () => enc(new Map([[Buffer.from('a'), 1]]))],
    ['a map key given twice', () => Buffer.concat([Buffer.from([0xa2, 0x01, 0x02, 0x01, 0x02])])],
    ['a tag', () => Buffer.concat([Buffer.from([0xa1, 0x01, 0xc1, 0x02])])],
    ['a float', () => Buffer.concat([Buffer.from([0xa1, 0x01, 0xf9, 0x3c, 0x00])])],
    ['a simple value (null)', () => Buffer.concat([Buffer.from([0xa1, 0x01, 0xf6])])],
    ['an indefinite-length map', () => Buffer.concat([Buffer.from([0xbf, 0x01, 0x02, 0xff])])],
    ['an indefinite-length byte string', () => Buffer.concat([Buffer.from([0xa1, 0x01, 0x5f, 0x41, 0x00, 0xff])])],
    ['an eight-byte integer', () => Buffer.concat([Buffer.from([0xa1, 0x01, 0x1b]), Buffer.alloc(8, 1)])],
    ['a reserved additional information', () => Buffer.concat([Buffer.from([0xa1, 0x01, 0x1c])])],
    ['a byte string that claims more bytes than there are', () => Buffer.concat([Buffer.from([0xa1, 0x01, 0x59, 0xff, 0xff, 0x00])])],
    ['a byte string that claims four billion bytes', () => Buffer.concat([Buffer.from([0xa1, 0x01, 0x5a, 0xff, 0xff, 0xff, 0xff])])],
    ['a map that claims four billion entries', () => Buffer.from([0xba, 0xff, 0xff, 0xff, 0xff])],
    ['a map that claims more entries than there are bytes', () => Buffer.from([0xa5, 0x01, 0x02])],
    ['an ES256 key with no x', () => { const m = es256(); m.delete(-2); return enc(m); }],
    ['an ES256 key with a short x', () => { const m = es256(); m.set(-2, Buffer.alloc(31)); return enc(m); }],
    ['an ES256 key with a long y', () => { const m = es256(); m.set(-3, Buffer.alloc(33)); return enc(m); }],
    ['an ES256 key on another curve', () => { const m = es256(); m.set(-1, 2); return enc(m); }],
    ['an ES256 key of the wrong key type', () => { const m = es256(); m.set(1, 1); return enc(m); }],
    ['an ES256 point that is not on the curve', () => { const m = es256(); m.set(-2, Buffer.alloc(32, 7)); m.set(-3, Buffer.alloc(32, 7)); return enc(m); }],
    ['an ES256 coordinate that is text', () => { const m = es256(); m.set(-2, 'x'.repeat(32)); return enc(m); }],
    ['an unsupported algorithm', () => { const m = es256(); m.set(3, -35); return enc(m); }],
    ['no algorithm', () => { const m = es256(); m.delete(3); return enc(m); }],
    ['an algorithm that is text', () => { const m = es256(); m.set(3, '-7'); return enc(m); }],
    ['an Ed25519 key with a short x', () => enc(new Map([[1, 1], [3, -8], [-1, 6], [-2, Buffer.alloc(31)]]))],
    ['an Ed25519 key on another curve', () => enc(new Map([[1, 1], [3, -8], [-1, 7], [-2, ed.x]]))],
    ['an Ed25519 key of the wrong key type', () => enc(new Map([[1, 2], [3, -8], [-1, 6], [-2, ed.x]]))],
    ['an RSA key of 1024 bits', () => rsaWith(Buffer.alloc(128, 0xff), Buffer.from([1, 0, 1]))],
    ['an RSA key of 8200 bits', () => rsaWith(Buffer.alloc(1025, 0xff), Buffer.from([1, 0, 1]))],
    ['an RSA modulus with a leading zero', () => rsaWith(Buffer.concat([Buffer.from([0]), modulus.subarray(1)]), Buffer.from([1, 0, 1]))],
    ['an RSA exponent of zero', () => rsaWith(modulus, Buffer.from([0]))],
    ['an RSA exponent of one', () => rsaWith(modulus, Buffer.from([1]))],
    ['an even RSA exponent', () => rsaWith(modulus, Buffer.from([4]))],
    ['an empty RSA exponent', () => rsaWith(modulus, Buffer.alloc(0))],
    ['an RSA exponent of nine bytes', () => rsaWith(modulus, Buffer.from([1, 0, 0, 0, 0, 0, 0, 0, 1]))],
  ])('refuses %s', (_name, make) => {
    expect(() => coseToJwk(make())).toThrow();
  });

  // A map inside a map inside a map ...: the reader goes down a fixed number
  // of levels and no further, with an ordinary error and not a stack overflow.
  const nested = (levels) => {
    let inner = new Map();
    for (let i = 1; i < levels; i += 1) inner = new Map([[1, inner]]);
    return enc(es256([[99, inner]]));
  };
  test('nesting is allowed 8 levels deep and refused at 9', () => {
    expect(coseToJwk(nested(8)).alg).toBe(-7);
    expect(() => coseToJwk(nested(9))).toThrow();
  });

  test('a thousand levels of nesting is an ordinary refusal', () => {
    const deep = Buffer.concat([Buffer.from(Array.from({ length: 1000 }, () => [0xa1, 0x01]).flat()), Buffer.from([0xa0])]);
    expect(() => coseToJwk(deep)).toThrow(/bad key/);
  });

  test('a length that lies is refused at once, not looped over', () => {
    const started = Date.now();
    expect(() => coseToJwk(Buffer.from([0xba, 0xff, 0xff, 0xff, 0xff]))).toThrow(/bad key/);
    expect(Date.now() - started).toBeLessThan(500);
  });

  test('the error says nothing about the input', () => {
    for (const make of [() => Buffer.from('HOSTILE'), () => enc(new Map([['HOSTILE', 1]]))]) {
      let message = '';
      try { coseToJwk(make()); } catch (e) { message = e.message; }
      expect(message).toBe('bad key');
    }
  });
});

// ---- the pinned checksum --------------------------------------------------

describe('the helper version pin', () => {
  const versions = () => JSON.parse(fs.readFileSync(path.resolve(import.meta.dirname, '../deploy/tmuxifier-sudo-helper.versions.json'), 'utf8'));

  test('the helper file matches the checksum recorded for its HELPER_VERSION', () => {
    const sha = createHash('sha256').update(fs.readFileSync(HELPER)).digest('hex');
    expect(versions()[String(HELPER_VERSION)], 'the helper changed: bump HELPER_VERSION and add its sha256 to deploy/tmuxifier-sudo-helper.versions.json; never edit an older entry').toBe(sha);
  });

  test('the versions file is a map of version number to a sha256 in hex, and nothing else', () => {
    for (const [version, sha] of Object.entries(versions())) {
      expect(version).toMatch(/^[1-9][0-9]*$/);
      expect(sha).toMatch(/^[0-9a-f]{64}$/);
    }
    expect(Object.keys(versions())).toContain(String(HELPER_VERSION));
  });
});
