import fs from 'node:fs';
import { describe, expect, test } from 'vitest';
import {
  GH_DIR, INCLUDE_TAG, SCRIPT_MAX_BYTES, buildPushScript, encodePushInput, parsePushReport,
} from '../src/server/githubBoxPush.js';
import { binPathBlock } from '../src/server/boxActions.js';

const asset = (name) => fs.readFileSync(new URL(`../src/server/assets/${name}`, import.meta.url), 'utf8');
const helper = asset('tmuxifier-git-credential.sh');
const wrapper = asset('tmuxifier-gh-wrapper.sh');
const TOKEN = `ghs_123456_aB.${'x-Y_z~+/'.repeat(48)}==`;

const input = (over = {}) => ({
  ttlSec: 3000,
  sshRewrite: true,
  tokens: [{ slot: 1, level: 'read', token: TOKEN }, { slot: 1, level: 'write', token: 'ghs_w' }],
  table: [
    { level: 'write', slot: 1, fullName: 'you/billing-api' },
    { level: 'read', slot: 1, fullName: 'you/shared-protos' },
  ],
  ...over,
});
const encode = (over) => encodePushInput(input(over)).toString();

describe('encodePushInput', () => {
  test('is lines only, tokens before the repos that use them, closed by end', () => {
    expect(encodePushInput(input())).toBeInstanceOf(Buffer);
    expect(encode()).toBe([
      'ttl 3000', 'rewrite 1', `token 1 read ${TOKEN}`, 'token 1 write ghs_w',
      'repo write 1 you/billing-api', 'repo read 1 you/shared-protos', 'end', '',
    ].join('\n'));
    expect(encode({ sshRewrite: false })).toContain('\nrewrite 0\n');
  });

  test('the removal has one encoding, whatever ttlSec and sshRewrite say', () => {
    for (const ttlSec of [undefined, 0, 3000, 99999]) {
      for (const sshRewrite of [true, false]) {
        expect(encode({ ttlSec, sshRewrite, tokens: [], table: [] })).toBe('ttl 0\nrewrite 0\nend\n');
      }
    }
  });

  test('a token is bearer token characters, at most 4096 of them', () => {
    const one = (token) => encode({ tokens: [{ slot: 1, level: 'read', token }], table: [{ level: 'read', slot: 1, fullName: 'you/x' }] });
    expect(one('a'.repeat(4096))).toContain(' aaaa');
    for (const bad of ["ghs_'x", 'ghs_"x', 'ghs_x\n', 'ghs\nend', 'ghs_ x', 'ghs_\tx', 'ghs_$x', 'ghs_`x', 'a=b', '=', '', 'é', 'a'.repeat(4097), undefined, null, 7, ['ghs_x']]) {
      expect(() => one(bad), JSON.stringify(bad)).toThrow('invalid token');
    }
  });

  test('an error never names the token', () => {
    let message = '';
    try { encode({ tokens: [{ slot: 1, level: 'read', token: 'ghs_SECRET x' }] }); } catch (e) { message = e.message; }
    expect(message).toBe('invalid token');
  });

  test('ttlSec is a whole number from 1 to 3600', () => {
    expect(encode({ ttlSec: 1 })).toContain('ttl 1\n');
    expect(encode({ ttlSec: 3600 })).toContain('ttl 3600\n');
    for (const ttlSec of [0, 3601, -1, 1.5, NaN, Infinity, '3000', null, undefined]) {
      expect(() => encode({ ttlSec }), String(ttlSec)).toThrow('invalid ttl');
    }
  });

  test('slot, level, name and sshRewrite are closed', () => {
    const tokens = (t) => () => encode({ tokens: [...input().tokens, { slot: 2, level: 'read', token: 'x', ...t }] });
    const table = (r) => () => encode({ table: [{ level: 'read', slot: 1, fullName: 'you/x', ...r }] });
    for (const slot of [0, 6, 1.5, '1', null, undefined]) {
      expect(tokens({ slot }), String(slot)).toThrow('invalid slot');
      expect(table({ slot }), String(slot)).toThrow('invalid slot');
    }
    for (const level of ['admin', '', 'read ', null, undefined, ['read']]) {
      expect(tokens({ level }), String(level)).toThrow('invalid level');
      expect(table({ level }), String(level)).toThrow('invalid level');
    }
    for (const fullName of ['you/x;rm', 'you/x y', 'you/x\nend', 'you', 'you/..', 'a/b/c', '', null]) {
      expect(table({ fullName }), String(fullName)).toThrow('invalid repo name');
    }
    for (const sshRewrite of [1, 'true', null, undefined]) {
      expect(() => encode({ sshRewrite }), String(sshRewrite)).toThrow('sshRewrite must be true or false');
    }
  });

  test('counts, duplicates and rows without their token are refused', () => {
    const all = [1, 2, 3, 4, 5].flatMap((slot) => ['read', 'write'].map((level) => ({ slot, level, token: 'x' })));
    const rows = (n) => Array.from({ length: n }, (_, i) => ({ level: 'read', slot: 1, fullName: `you/r${i}` }));
    expect(encode({ tokens: all, table: rows(50) }).split('\n')).toHaveLength(2 + 10 + 50 + 2);
    expect(() => encode({ tokens: [...all, all[0]] })).toThrow('too many tokens');
    expect(() => encode({ table: rows(51) })).toThrow('too many repos');
    expect(() => encode({ tokens: [all[0], all[0]] })).toThrow('token sent twice');
    // Each row needs the token of exactly its own slot and level.
    expect(() => encode({ tokens: [all[0]] })).toThrow('repo without its token');
    expect(() => encode({ tokens: [all[1]], table: rows(1) })).toThrow('repo without its token');
    expect(() => encode({ tokens: [], table: rows(1) })).toThrow('repo without its token');
    // Not the removal: tokens that nothing would use are a caller's mistake.
    expect(() => encode({ table: [] })).toThrow('tokens without repos');
    expect(() => encode({ tokens: undefined })).toThrow('tokens and table must be lists');
    expect(() => encode({ table: undefined })).toThrow('tokens and table must be lists');
  });
});

describe('buildPushScript', () => {
  test('is constants only: the same text for every box, with no token or repo in it', () => {
    const script = buildPushScript({ helper, wrapper });
    for (const line of encode().split('\n').filter((l) => /^(token|repo) /.test(l))) {
      expect(script).not.toContain(line);
      expect(script).not.toContain(line.split(' ')[3]);
    }
    expect(script).toBe(buildPushScript({ helper, wrapper }));
  });

  test('carries both assets whole and fits one argv string with the real ones', () => {
    for (const rc of [false, true]) {
      const script = buildPushScript({ helper, wrapper, rc });
      expect(script).toContain(`\n${helper}`);
      expect(script).toContain(`\n${wrapper}`);
      expect(Buffer.byteLength(script)).toBeLessThan(SCRIPT_MAX_BYTES);
    }
    expect(SCRIPT_MAX_BYTES).toBe(100000);
  });

  test('refuses an asset that holds its own heredoc delimiter', () => {
    const [helperEof, wrapperEof] = ['HELPER', 'WRAPPER'].map((k) => `TMUXIFIER_GITHUB_${k}_EOF`);
    expect(buildPushScript({ helper, wrapper }).split('\n').filter((l) => l === helperEof || l === wrapperEof)).toEqual([helperEof, wrapperEof]);
    expect(() => buildPushScript({ helper: `${helper}${helperEof}\n`, wrapper })).toThrow('heredoc');
    expect(() => buildPushScript({ helper, wrapper: `${wrapperEof}\n${wrapper}` })).toThrow('heredoc');
    expect(() => buildPushScript({ helper: '', wrapper })).toThrow('missing');
    expect(() => buildPushScript({ helper })).toThrow('missing');
  });

  test('refuses a script too long for one argv string, counted in bytes', () => {
    const room = SCRIPT_MAX_BYTES - Buffer.byteLength(buildPushScript({ helper, wrapper }));
    const pad = (n, c) => `${helper}#${c.repeat(n)}\n`;
    expect(() => buildPushScript({ helper: pad(room - 2, 'x'), wrapper })).not.toThrow();
    expect(() => buildPushScript({ helper: pad(room - 1, 'x'), wrapper })).toThrow('too long');
    expect(() => buildPushScript({ helper: pad(Math.ceil(room / 2), 'é'), wrapper })).toThrow('too long');
  });

  test('only rc: true touches the rc files, with the one PATH line setup already uses', () => {
    const block = binPathBlock('$HOME/.local/bin', 'tmuxifier-local-bin').join('\n');
    expect(buildPushScript({ helper, wrapper, rc: true })).toContain(block);
    expect(buildPushScript({ helper, wrapper })).not.toContain('export PATH=');
  });

  test('a search folder must be a plain absolute path', () => {
    for (const dir of ['bin', '/a b', "/a'b", '/a:b', '/$x']) {
      expect(() => buildPushScript({ helper, wrapper, toolDirs: [dir] }), dir).toThrow('search folder');
    }
  });

  test('names the folder and the tag it owns', () => {
    expect(GH_DIR).toBe('.tmuxifier-auth/github');
    expect(INCLUDE_TAG).toBe('# tmuxifier-github');
  });
});

describe('parsePushReport', () => {
  const LINE = '__GHACCESS__ gh=1 git=1 wrapper=installed path=0 login=1 include=moved';
  const VALUE = { gh: true, git: true, wrapper: 'installed', pathLine: false, ownLogin: true, include: 'moved' };

  test('reads the last report line, whatever else the box printed', () => {
    expect(parsePushReport(`${LINE}\n`)).toEqual(VALUE);
    expect(parsePushReport(LINE)).toEqual(VALUE);
    expect(parsePushReport(`welcome\n${LINE.replace('moved', 'ok')}\n${LINE}\nbye\n`)).toEqual(VALUE);
    expect(parsePushReport('__GHACCESS__ gh=0 git=0 wrapper=none path=1 login=0 include=failed'))
      .toEqual({ gh: false, git: false, wrapper: 'none', pathLine: true, ownLogin: false, include: 'failed' });
    expect(parsePushReport(LINE.replace('installed', 'foreign').replace('moved', 'ok')))
      .toEqual({ ...VALUE, wrapper: 'foreign', include: 'ok' });
  });

  test('anything else is null', () => {
    const bad = {
      'an unknown key': `${LINE} more=1`,
      'a missing key': LINE.replace(' login=1', ''),
      'another order': LINE.replace('gh=1 git=1', 'git=1 gh=1'),
      'a key twice': LINE.replace('gh=1', 'gh=1 gh=1'),
      'an unknown value': LINE.replace('installed', 'broken'),
      'a wider value': LINE.replace('gh=1', 'gh=10'),
      '300 characters': LINE + ' '.repeat(300 - LINE.length),
      'a control byte': LINE.replace('moved', 'moved\u001b'),
      'a carriage return': `${LINE}\r`,
      'two spaces': LINE.replace(' git', '  git'),
      'an indented line': ` ${LINE}`,
      'a bad line after a good one': `${LINE}\n__GHACCESS__ gh=1\n`,
      'no line': 'hello\n',
    };
    for (const [what, text] of Object.entries(bad)) expect(parsePushReport(text), what).toBeNull();
    for (const text of ['', undefined, null, 7, {}]) expect(parsePushReport(text)).toBeNull();
  });
});
