import { Signer } from '@fastify/cookie';

// A session cookie for a server that has no password login to sign in through
// (OIDC mode, passkey-only): make the session in the store the server was built
// with, and sign its token as the server signs cookies. Tests that CAN sign in
// through POST /api/login do that instead.
export function sessionCookie(sessionStore, secret, via = 'password') {
  const token = sessionStore.create({ via });
  return `tmuxifier_session=${encodeURIComponent(new Signer([secret]).sign(token))}`;
}
