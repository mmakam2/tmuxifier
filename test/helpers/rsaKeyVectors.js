// RSA public keys in COSE form that are not RSA public keys anyone should
// trust, and two that are. One list, fed to both verifiers that read a COSE
// key (the login verifier, `webauthn.js`, and the sudo helper's `coseToJwk`),
// so the two cannot come to disagree about what a passkey's key may look like.
//
// Real key material throughout: a modulus made up by hand (all 0x01 bytes, say)
// would still be refused by the checks below, but for the wrong reason as soon
// as either verifier learned to look at the modulus itself.
import { createHash, generateKeyPairSync } from 'node:crypto';
import { enc } from './cbor.js';

const publicJwk = (bits) => generateKeyPairSync('rsa', { modulusLength: bits }).publicKey.export({ format: 'jwk' });

export const MODULUS = Buffer.from(publicJwk(2048).n, 'base64url'); // 256 bytes, top bit set
const SMALL_MODULUS = Buffer.from(publicJwk(1024).n, 'base64url'); // 128 bytes
const E65537 = Buffer.from([1, 0, 1]);

export const rsaCose = (n, e) => enc(new Map([[1, 3], [3, -257], [-1, n], [-2, e]]));

export const REFUSED_RSA_KEYS = [
  // With 1 the "signature" is the padded hash itself: no key is needed to make one.
  ['an exponent of one', () => rsaCose(MODULUS, Buffer.from([1]))],
  ['an exponent of one behind a leading zero', () => rsaCose(MODULUS, Buffer.from([0, 1]))],
  ['an exponent of zero', () => rsaCose(MODULUS, Buffer.from([0]))],
  ['an empty exponent', () => rsaCose(MODULUS, Buffer.alloc(0))],
  ['an even exponent', () => rsaCose(MODULUS, Buffer.from([4]))],
  ['an exponent of nine bytes', () => rsaCose(MODULUS, Buffer.from([1, 0, 0, 0, 0, 0, 0, 0, 1]))],
  ['a 1024-bit modulus', () => rsaCose(SMALL_MODULUS, E65537)],
  // The floor is 2048 bits, not 256 bytes: zero bytes in front add length and no strength.
  ['a 1024-bit modulus padded with zero bytes to 256', () => rsaCose(Buffer.concat([Buffer.alloc(128), SMALL_MODULUS]), E65537)],
  ['a modulus with one leading zero byte', () => rsaCose(Buffer.concat([Buffer.from([0]), MODULUS.subarray(1)]), E65537)],
  ['a modulus of 8200 bits', () => rsaCose(Buffer.alloc(1025, 0xff), E65537)],
];

export const ACCEPTED_RSA_KEYS = [
  ['an exponent of 65537', () => rsaCose(MODULUS, E65537)],
  ['an exponent of 3', () => rsaCose(MODULUS, Buffer.from([3]))],
];

// The PKCS#1 v1.5 block an RS256 signature decrypts to, for a modulus of
// `modulusBytes`. Against a public exponent of 1 this block *is* a valid
// signature, made with no key at all: what a forger would send.
const SHA256_DIGEST_INFO = Buffer.from('3031300d060960864801650304020105000420', 'hex');
export function keylessRs256Signature(signed, modulusBytes = MODULUS.length) {
  const hash = createHash('sha256').update(signed).digest();
  const padding = Buffer.alloc(modulusBytes - 3 - SHA256_DIGEST_INFO.length - hash.length, 0xff);
  return Buffer.concat([Buffer.from([0, 1]), padding, Buffer.from([0]), SHA256_DIGEST_INFO, hash]);
}
