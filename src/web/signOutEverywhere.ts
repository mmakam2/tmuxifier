// "Sign out everywhere" (Settings → Passkeys): the words of the row. The DOM
// half is renderSignOutEverywhere in settingsPasskeys.ts.
//
// The header's log-out button ends the session of the browser it is pressed in.
// This ends all of them, this browser's included (POST /api/logout/all), and
// with each one the terminals it had open. Device tokens are not sessions: the
// phone app and the MCP server stay signed in, and the note says so, because
// "everywhere" would otherwise promise more than it does.

export const SIGN_OUT_ALL_NOTE = 'Ends every browser session, this one included. Devices and the MCP server stay signed in.';

/** The button's text: a first press arms it, a second one within ARM_MS fires. */
export function signOutAllLabel(armed: boolean): string {
  return armed ? 'Press again to sign out everywhere' : 'Sign out everywhere';
}
