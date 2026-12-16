import { test, expect } from 'vitest';
import { SIGN_OUT_ALL_NOTE, signOutAllLabel } from '../src/web/signOutEverywhere.ts';

// The DOM half (the armed button in Settings → Passkeys) is
// test/e2e/signOutEverywhere.spec.ts; vitest has no DOM.
test('the row says what it ends and what it leaves', () => {
  expect(SIGN_OUT_ALL_NOTE).toBe('Ends every browser session, this one included. Devices and the MCP server stay signed in.');
  expect(signOutAllLabel(false)).toBe('Sign out everywhere');
  expect(signOutAllLabel(true)).toBe('Press again to sign out everywhere');
});
