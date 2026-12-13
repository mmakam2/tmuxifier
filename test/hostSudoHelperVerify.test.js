// The verification core of the root-run sudo helper. Real keys and real
// signatures from the login tests' fixture authenticator; nothing is mocked.
import { describe, test, expect } from 'vitest';
import { createHash, createSign, generateKeyPairSync, randomBytes, sign as cryptoSign } from 'node:crypto';
import fs from 'node:fs';
import { HELPER_VERSION, PROTOCOL_VERSION, originOk, verifyApproval } from '../deploy/tmuxifier-sudo-helper.mjs';
import { b64u, buildAuthData, buildClientData, FLAG_UP, FLAG_UV, makeAssertion, makeAuthenticator } from './helpers/webauthnFixtures.js';

const RP = 'tmuxifier.example.com';
const ORIGIN = 'https://tmuxifier.example.com';

const authenticator = makeAuthenticator();
const nonce = randomBytes(32);
const configFor = (auth, extra = {}) => ({
  version: 1,
  serviceUser: 'tmuxifier',
  socketPath: '/opt/tmuxifier/data/host-sudo.sock',
  rpId: RP,
  stateDir: '/var/lib/tmuxifier-sudo',
  credentials: [{ id: auth.id, label: 'laptop', alg: -7, jwk: auth.publicKey.export({ format: 'jwk' }), ...extra }],
});
const config = configFor(authenticator);

const answerOf = (a) => ({ v: 1, status: 'answer', id: a.id, ...a.response });
const goodAnswer = (over = {}) => answerOf(makeAssertion({ authenticator, challenge: nonce, origin: ORIGIN, rpId: RP, signCount: 5, ...over }));
const verify = (answer, extra = {}) => verifyApproval({ answer, nonce, config, storedSignCount: 4, ...extra });

describe('constants', () => {
  test('the protocol and helper versions are 1', () => {
    expect(PROTOCOL_VERSION).toBe(1);
    expect(HELPER_VERSION).toBe(1);
  });

  test('the helper imports only node: built-ins', () => {
    const src = fs.readFileSync(new URL('../deploy/tmuxifier-sudo-helper.mjs', import.meta.url), 'utf8');
    const specs = [...src.matchAll(/^\s*import\s[^'"]*['"]([^'"]+)['"]/gm), ...src.matchAll(/\bimport\(\s*['"]([^'"]+)['"]/g)].map((m) => m[1]);
    expect(specs.length).toBeGreaterThan(0);
    for (const s of specs) expect(s.startsWith('node:'), s).toBe(true);
    expect(src).not.toMatch(/\brequire\(/);
  });
});

describe('verifyApproval', () => {
  test('accepts a good assertion and returns the new sign count', () => {
    const r = verify(goodAnswer());
    expect(r.signCount).toBe(5);
    expect(r.credential.label).toBe('laptop');
    expect(r.credential.id).toBe(authenticator.id);
  });

  test.each([
    ['another nonce', { challenge: randomBytes(32) }, 'challenge'],
    ['another origin', { origin: 'https://evil.example.com' }, 'origin'],
    ['http on a real hostname', { origin: 'http://tmuxifier.example.com' }, 'origin'],
    ['another relying party', { rpId: 'evil.example.com' }, 'authenticator data'],
    ['no user presence', { flags: FLAG_UV }, 'authenticator data'],
    ['no user verification', { flags: FLAG_UP }, 'authenticator data'],
    ['a bad signature', { tamper: 'signature' }, 'signature'],
    ['webauthn.create', { type: 'webauthn.create' }, 'client data'],
    ['a count that did not rise', { signCount: 4 }, 'did not increase'],
    ['a count that fell', { signCount: 2 }, 'did not increase'],
  ])('refuses %s', (_name, over, why) => {
    expect(() => verify(goodAnswer(over))).toThrow(why);
  });

  test('refuses a credential that is not enrolled', () => {
    const other = makeAuthenticator({ credentialId: Buffer.from('cred-0002') });
    const answer = answerOf(makeAssertion({ authenticator: other, challenge: nonce, origin: ORIGIN, rpId: RP, signCount: 5 }));
    expect(() => verify(answer)).toThrow('unknown credential');
  });

  test('refuses a signature made by another key under an enrolled id', () => {
    const impostor = makeAuthenticator();
    const answer = answerOf(makeAssertion({ authenticator: impostor, challenge: nonce, origin: ORIGIN, rpId: RP, signCount: 5 }));
    answer.id = authenticator.id;
    expect(() => verify(answer)).toThrow('signature');
  });

  test('a stored and reported count of 0 passes (synced passkeys)', () => {
    const r = verify(goodAnswer({ signCount: 0 }), { storedSignCount: 0 });
    expect(r.signCount).toBe(0);
  });

  test('a first approval with a positive count over a stored 0 passes', () => {
    expect(verify(goodAnswer({ signCount: 1 }), { storedSignCount: 0 }).signCount).toBe(1);
  });

  test('a count of 0 after a positive stored count is refused', () => {
    expect(() => verify(goodAnswer({ signCount: 0 }), { storedSignCount: 3 })).toThrow('did not increase');
  });

  test.each([
    ['null', null], ['negative', -1], ['fractional', 1.5], ['a string', '4'], ['NaN', Number.NaN],
    ['above 32 bits', 0x1_0000_0000], ['undefined', undefined],
  ])('refuses a stored sign count that is %s', (_n, bad) => {
    expect(() => verify(goodAnswer(), { storedSignCount: bad })).toThrow('stored sign count');
  });

  test.each([
    ['not an object', null], ['an array', []], ['a string', 'answer'], ['undefined', undefined],
  ])('refuses an answer that is %s', (_n, answer) => {
    expect(() => verify(answer)).toThrow('malformed answer');
  });

  describe('malformed and oversize fields', () => {
    const base = goodAnswer();
    const withField = (k, v) => ({ ...base, [k]: v });
    test.each(['id', 'clientDataJSON', 'authenticatorData', 'signature'])('refuses a missing %s', (k) => {
      const a = { ...base }; delete a[k];
      expect(() => verify(a)).toThrow('malformed answer');
    });
    test.each(['id', 'clientDataJSON', 'authenticatorData', 'signature'])('refuses a %s that is not a string', (k) => {
      for (const v of [123, null, ['x'], { a: 1 }, true]) expect(() => verify(withField(k, v))).toThrow('malformed answer');
    });
    test.each(['id', 'clientDataJSON', 'authenticatorData', 'signature'])('refuses a %s that is not base64url', (k) => {
      for (const v of ['', '***', 'a b', 'QQ==', 'abc\n', 'café']) expect(() => verify(withField(k, v))).toThrow('malformed answer');
    });
    test('refuses a clientDataJSON above 4096 characters', () => {
      expect(() => verify(withField('clientDataJSON', 'A'.repeat(4097)))).toThrow('malformed answer');
    });
    test('refuses authenticatorData shorter than 37 bytes', () => {
      expect(() => verify(withField('authenticatorData', b64u(Buffer.alloc(36))))).toThrow('malformed answer');
    });
    test('refuses authenticatorData longer than 1024 bytes', () => {
      expect(() => verify(withField('authenticatorData', b64u(Buffer.alloc(1025))))).toThrow('malformed answer');
    });
    test('refuses an oversize id or signature', () => {
      expect(() => verify(withField('id', 'A'.repeat(1400)))).toThrow('malformed answer');
      expect(() => verify(withField('signature', 'A'.repeat(1400)))).toThrow('malformed answer');
    });
    test.each([
      ['not JSON', Buffer.from('not json')],
      ['null', Buffer.from('null')],
      ['an array', Buffer.from('[]')],
      ['a string', Buffer.from('"x"')],
    ])('refuses clientDataJSON that is %s', (_n, bytes) => {
      expect(() => verify(withField('clientDataJSON', b64u(bytes)))).toThrow('client data');
    });
    test('refuses a challenge or origin that is not a string', () => {
      const cd = (o) => b64u(Buffer.from(JSON.stringify({ type: 'webauthn.get', challenge: nonce.toString('base64url'), origin: ORIGIN, ...o })));
      expect(() => verify(withField('clientDataJSON', cd({ challenge: [nonce.toString('base64url')] })))).toThrow('challenge');
      expect(() => verify(withField('clientDataJSON', cd({ origin: [ORIGIN] })))).toThrow('origin');
      expect(() => verify(withField('clientDataJSON', cd({ origin: { href: ORIGIN } })))).toThrow('origin');
    });
  });

  describe('inputs the helper itself supplies', () => {
    test.each([
      ['missing', undefined], ['a string', nonce.toString('base64url')], ['too short', randomBytes(8)], ['empty', Buffer.alloc(0)],
    ])('refuses a nonce that is %s', (_n, bad) => {
      expect(() => verifyApproval({ answer: goodAnswer(), nonce: bad, config, storedSignCount: 4 })).toThrow('nonce');
    });
    test('refuses a configuration without a relying party or credentials', () => {
      expect(() => verify(goodAnswer(), { config: { ...config, rpId: '' } })).toThrow('configuration');
      expect(() => verify(goodAnswer(), { config: { ...config, rpId: 7 } })).toThrow('configuration');
      expect(() => verify(goodAnswer(), { config: { ...config, credentials: 'x' } })).toThrow('configuration');
      expect(() => verify(goodAnswer(), { config: null })).toThrow('configuration');
    });
    test('refuses a credential with an unsupported algorithm', () => {
      expect(() => verify(goodAnswer(), { config: configFor(authenticator, { alg: -35 }) })).toThrow('unknown credential');
    });
    test('refuses a credential whose key does not import', () => {
      expect(() => verify(goodAnswer(), { config: configFor(authenticator, { jwk: { kty: 'EC', crv: 'P-256', x: 'AA', y: 'AA' } }) })).toThrow('signature');
    });
    test('matches the relying party case-insensitively', () => {
      const upper = { ...config, rpId: 'TMUXIFIER.Example.com' };
      expect(verify(goodAnswer(), { config: upper }).signCount).toBe(5);
    });
  });

  describe('authenticator data beyond the 37 byte head', () => {
    const signedAnswer = ({ tail, tamperTail = false }) => {
      const authData = Buffer.concat([buildAuthData({ rpId: RP, flags: FLAG_UP | FLAG_UV, signCount: 5 }), tail]);
      const clientDataJSON = buildClientData({ type: 'webauthn.get', challenge: nonce, origin: ORIGIN });
      const signature = createSign('sha256').update(Buffer.concat([authData, createHash('sha256').update(clientDataJSON).digest()])).sign(authenticator.privateKey);
      if (tamperTail) authData[40] ^= 0xff;
      return { v: 1, status: 'answer', id: authenticator.id, clientDataJSON: b64u(clientDataJSON), authenticatorData: b64u(authData), signature: b64u(signature) };
    };
    test('is covered by the signature and otherwise ignored', () => {
      expect(verify(signedAnswer({ tail: Buffer.from('extension data') })).signCount).toBe(5);
    });
    test('a changed byte there breaks the signature', () => {
      expect(() => verify(signedAnswer({ tail: Buffer.from('extension data'), tamperTail: true }))).toThrow('signature');
    });
  });

  describe('other algorithms', () => {
    const answerSignedBy = (privateKey, alg) => {
      const authData = buildAuthData({ rpId: RP, flags: FLAG_UP | FLAG_UV, signCount: 9 });
      const clientDataJSON = buildClientData({ type: 'webauthn.get', challenge: nonce, origin: ORIGIN });
      const msg = Buffer.concat([authData, createHash('sha256').update(clientDataJSON).digest()]);
      const signature = cryptoSign(alg === -8 ? null : 'sha256', msg, privateKey);
      return { v: 1, status: 'answer', id: 'cred-other', clientDataJSON: b64u(clientDataJSON), authenticatorData: b64u(authData), signature: b64u(signature) };
    };
    const cfgFor = (publicKey, alg) => ({ ...config, credentials: [{ id: 'cred-other', label: 'key', alg, jwk: publicKey.export({ format: 'jwk' }) }] });

    test('accepts Ed25519 (-8)', () => {
      const { publicKey, privateKey } = generateKeyPairSync('ed25519');
      const r = verifyApproval({ answer: answerSignedBy(privateKey, -8), nonce, config: cfgFor(publicKey, -8), storedSignCount: 0 });
      expect(r.signCount).toBe(9);
    });
    test('accepts RS256 (-257)', () => {
      const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
      const r = verifyApproval({ answer: answerSignedBy(privateKey, -257), nonce, config: cfgFor(publicKey, -257), storedSignCount: 0 });
      expect(r.signCount).toBe(9);
    });
    test('refuses an Ed25519 signature under an ES256 entry', () => {
      const { publicKey, privateKey } = generateKeyPairSync('ed25519');
      expect(() => verifyApproval({ answer: answerSignedBy(privateKey, -8), nonce, config: cfgFor(publicKey, -7), storedSignCount: 0 })).toThrow('signature');
    });
  });

  test('error messages never carry text the helper was sent', () => {
    const marker = 'ATTACKER-MARKER';
    const seen = [];
    const attempt = (fn) => { try { fn(); seen.push('NO THROW'); } catch (e) { seen.push(e.message); } };
    attempt(() => verify(goodAnswer({ origin: `https://${marker}.example.com` })));
    attempt(() => verify(goodAnswer({ type: marker })));
    attempt(() => verify({ ...goodAnswer(), id: marker }));
    attempt(() => verify({ ...goodAnswer(), signature: `${marker}!` }));
    attempt(() => verify({ ...goodAnswer(), clientDataJSON: b64u(Buffer.from(marker)) }));
    attempt(() => verify(goodAnswer({ rpId: marker.toLowerCase() })));
    for (const m of seen) {
      expect(m).not.toBe('NO THROW');
      expect(m.toLowerCase()).not.toContain(marker.toLowerCase());
    }
  });
});

describe('originOk', () => {
  test('allows http only for localhost', () => {
    expect(originOk('http://localhost:7438', 'localhost')).toBe(true);
    expect(originOk('http://tmuxifier.example.com', 'tmuxifier.example.com')).toBe(false);
    expect(originOk('https://TMUXIFIER.example.com:8443', 'tmuxifier.example.com')).toBe(true);
  });
  test('the hostname must equal the relying party exactly', () => {
    expect(originOk('https://evil.example.com', RP)).toBe(false);
    expect(originOk('https://sub.tmuxifier.example.com', RP)).toBe(false);
    expect(originOk('https://example.com', RP)).toBe(false);
    expect(originOk('https://tmuxifier.example.com.evil.example.com', RP)).toBe(false);
    expect(originOk('https://tmuxifier.example.com@evil.example.com', RP)).toBe(false);
    expect(originOk('https://localhost', 'localhost')).toBe(true);
  });
  test('refuses other schemes and anything that is not a URL string', () => {
    expect(originOk('ftp://tmuxifier.example.com', RP)).toBe(false);
    expect(originOk('android:apk-key-hash:abc', RP)).toBe(false);
    expect(originOk('not a url', RP)).toBe(false);
    expect(originOk('', RP)).toBe(false);
    expect(originOk(undefined, RP)).toBe(false);
    expect(originOk(null, RP)).toBe(false);
    expect(originOk([ORIGIN], RP)).toBe(false);
    expect(originOk({ href: ORIGIN }, RP)).toBe(false);
  });
});
