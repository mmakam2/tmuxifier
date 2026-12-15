// Two verifiers read a passkey's COSE key: the login verifier (`webauthn.js`)
// and the root helper of passkey approval for `sudo`, which shares no code with
// the checkout by design. They once disagreed: the helper refused an RSA public
// exponent of 1 and a modulus hidden behind zero bytes, and the login verifier
// took both. One list goes to both here, so a rule added to one and not the
// other fails a test.
import { expect, test } from 'vitest';
import { coseToKey } from '../src/server/webauthn.js';
import { coseToJwk } from '../deploy/tmuxifier-sudo-helper.mjs';
import { REFUSED_RSA_KEYS, ACCEPTED_RSA_KEYS } from './helpers/rsaKeyVectors.js';

test.each(REFUSED_RSA_KEYS)('both verifiers refuse an RSA key with %s', (_name, make) => {
  const cose = make();
  expect(() => coseToKey(cose)).toThrow();
  expect(() => coseToJwk(cose)).toThrow();
});

test.each(ACCEPTED_RSA_KEYS)('both verifiers accept an RSA key with %s', (_name, make) => {
  const cose = make();
  expect(coseToKey(cose).alg).toBe(-257);
  expect(coseToJwk(cose).alg).toBe(-257);
});
