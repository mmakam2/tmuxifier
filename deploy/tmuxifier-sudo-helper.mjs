// The root-run helper behind passkey approval of `sudo` on the host (see
// docs/superpowers/specs/2026-12-13-host-sudo-passkey-design.md). PAM runs it for
// each `sudo`; it sends a fresh nonce to the Tmuxifier server, a browser signs
// that nonce with a WebAuthn passkey, and THIS file decides whether the answer
// is good, against keys in a root-owned config. The server only relays: it never
// verifies and its data directory is never trusted.
//
// One file, `node:` built-ins only, nothing from the checkout: it is copied to
// a root-owned directory and must keep working when the checkout is replaced,
// moved or tampered with. Do not import from src/server/ even though the login
// verifier (src/server/webauthn.js) has the same rules; a test pins this.
//
// This section is the verification core. It mirrors `makeOriginCheck` and
// `verifyAssertion` of src/server/webauthn.js:
//   - the origin's hostname must equal the relying party id (case-insensitive);
//     https, or http only for localhost; the port is ignored;
//   - clientData must be a JSON object of type `webauthn.get` carrying exactly
//     this run's nonce as its challenge;
//   - authenticator data must hash this relying party and carry user presence
//     and user verification; bytes after the 37 byte head are covered by the
//     signature and otherwise ignored;
//   - the signature must verify under the enrolled key of the named credential;
//   - the sign count must rise whenever either count is above zero (synced
//     passkeys report 0 forever and pass).
//
// Everything in an answer came over a socket from a process this helper does
// not trust, so every field is type-checked and size-capped before use, any
// failed check throws, and nothing falls through to success. Error messages are
// FIXED strings: they never carry text that was received.
import { createHash, createPublicKey, verify as cryptoVerify } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

export const PROTOCOL_VERSION = 1;
export const HELPER_VERSION = 1;

// ES256, EdDSA, RS256: the algorithms the login verifier accepts.
const SUPPORTED_ALGS = new Set([-7, -8, -257]);

const FLAG_UP = 0x01;
const FLAG_UV = 0x04;
const AUTH_DATA_HEAD = 37; // rpIdHash (32) + flags (1) + signCount (4)
const MAX_AUTH_DATA_BYTES = 1024;
const MAX_SIGNATURE_BYTES = 1024; // an RSA-8192 signature
const MAX_ID_BYTES = 1023; // WebAuthn's own ceiling on a credential id
const MAX_CLIENT_DATA_CHARS = 4096;
// A real nonce is 32 bytes; a shorter one means the caller lost track of it,
// and a zero-length one would match any undecodable challenge.
const MIN_NONCE_BYTES = 16;

const b64uChars = (bytes) => Math.ceil((bytes * 4) / 3);
const B64U = /^[A-Za-z0-9_-]+$/;

// Same rule as `makeOriginCheck` in src/server/webauthn.js, plus a refusal of
// any origin that is not a string (a one-element array would otherwise be
// stringified into a URL).
export function originOk(origin, rpId) {
  if (typeof origin !== 'string') return false;
  let url;
  try { url = new URL(origin); } catch { return false; }
  const host = url.hostname.toLowerCase();
  if (host !== String(rpId).toLowerCase()) return false;
  return url.protocol === 'https:' || (url.protocol === 'http:' && host === 'localhost');
}

function decodeField(value, maxChars) {
  if (typeof value !== 'string' || value.length === 0 || value.length > maxChars) throw new Error('malformed answer');
  // A dangling single character cannot be base64url; Buffer.from would drop it
  // silently instead of refusing.
  if (value.length % 4 === 1 || !B64U.test(value)) throw new Error('malformed answer');
  return Buffer.from(value, 'base64url');
}

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

// answer: the parsed `status:"answer"` object from the server.
// nonce: the 32 random bytes this run sent. config: the helper's configuration.
// storedSignCount: the last count accepted for the credential (0 when none).
// Returns the matched credential entry and the authenticator's new count, or
// throws; the caller stores the count only after a return.
export function verifyApproval({ answer, nonce, config, storedSignCount }) {
  // What the helper itself supplies comes first: a wiring or file fault must
  // read as that, never be mistaken for a bad answer.
  if (!Buffer.isBuffer(nonce) || nonce.length < MIN_NONCE_BYTES) throw new Error('bad nonce');
  if (!isObject(config) || typeof config.rpId !== 'string' || config.rpId === '' || !Array.isArray(config.credentials)) {
    throw new Error('bad configuration');
  }
  // Same bounds as the login verifier: a count a real authenticator cannot
  // report (a 32-bit field) would otherwise make every later approval look
  // like a cloned key.
  if (!Number.isInteger(storedSignCount) || storedSignCount < 0 || storedSignCount > 0xffffffff) {
    throw new Error('invalid stored sign count');
  }

  // Field shapes and caps, before anything is looked up or parsed.
  if (!isObject(answer)) throw new Error('malformed answer');
  const credentialId = decodeField(answer.id, b64uChars(MAX_ID_BYTES));
  const clientData = decodeField(answer.clientDataJSON, MAX_CLIENT_DATA_CHARS);
  const authData = decodeField(answer.authenticatorData, b64uChars(MAX_AUTH_DATA_BYTES));
  const signature = decodeField(answer.signature, b64uChars(MAX_SIGNATURE_BYTES));
  if (credentialId.length === 0 || authData.length < AUTH_DATA_HEAD || authData.length > MAX_AUTH_DATA_BYTES) {
    throw new Error('malformed answer');
  }

  // Only an enrolled credential with a supported algorithm can approve. The
  // id is compared as the string the enrolment wrote.
  const credential = config.credentials.find((c) => isObject(c) && c.id === answer.id && SUPPORTED_ALGS.has(c.alg));
  if (!credential) throw new Error('unknown credential');

  let client;
  try { client = JSON.parse(clientData.toString('utf8')); } catch { throw new Error('bad client data'); }
  if (!isObject(client) || client.type !== 'webauthn.get') throw new Error('bad client data');
  if (client.challenge !== nonce.toString('base64url')) throw new Error('challenge mismatch');
  if (!originOk(client.origin, config.rpId)) throw new Error('untrusted origin');

  const rpIdHash = createHash('sha256').update(config.rpId.toLowerCase()).digest();
  if (!authData.subarray(0, 32).equals(rpIdHash)) throw new Error('bad authenticator data');
  if ((authData[32] & (FLAG_UP | FLAG_UV)) !== (FLAG_UP | FLAG_UV)) throw new Error('bad authenticator data');
  const signCount = authData.readUInt32BE(33);

  // Ed25519 signs the message itself; ES256 and RS256 prehash with SHA-256.
  // A key that will not import, or a signature crypto cannot even parse, is a
  // refusal like any other: only a plain `true` passes.
  const signed = Buffer.concat([authData, createHash('sha256').update(clientData).digest()]);
  let valid = false;
  try {
    const key = createPublicKey({ key: credential.jwk, format: 'jwk' });
    valid = cryptoVerify(credential.alg === -8 ? null : 'sha256', signed, key, signature);
  } catch {
    valid = false;
  }
  if (valid !== true) throw new Error('bad signature');

  // A count that fails to rise means the key was cloned. A pair of zeroes is
  // not a regression: many authenticators never implement the counter.
  if (storedSignCount > 0 && signCount <= storedSignCount) throw new Error('sign count did not increase');
  return { credential, signCount };
}

// Under `auth sufficient pam_exec.so` an exit status of 0 IS an approval, so
// the command line must fail closed. Node gives `import.meta.url` the resolved
// real path but leaves `process.argv[1]` as typed, so comparing them directly
// is false for a file reached through a symlinked directory or file, which
// would make the script do nothing and exit 0. Both sides are resolved; a path
// that cannot be resolved is "not the main script" and the `auth` / `enroll`
// argument still starts the run (PAM always passes `auth`). Importing the file
// from a test or another script runs nothing and leaves `process.exitCode`
// alone.
function isMainScript() {
  try {
    return realpathSync(fileURLToPath(import.meta.url)) === realpathSync(process.argv[1]);
  } catch {
    return false;
  }
}

if (isMainScript() || process.argv[2] === 'auth' || process.argv[2] === 'enroll') {
  // Nothing below sets this to 0 unless a verified approval has been recorded
  // (or, for `enroll`, a config written); every other way out is a refusal.
  process.exitCode = 1;
  // The `auth` and `enroll` runs are added by later tasks.
}
