// Browser-clipboard wiring for the terminal. xterm.js never copies a selection
// to the system clipboard on its own (it only emits onSelectionChange and
// exposes getSelection), and it handles paste only via the browser's native
// paste event, which never fires for a key xterm has turned into a control byte
// and cancelled — so without this, "copy" does nothing and keyboard "paste" works
// only on macOS (Cmd+V). These helpers are kept pure and dependency-injected so
// they unit-test under node without a DOM; terminal.ts supplies the real
// navigator.clipboard / xterm objects (see openTerminal).

// 'native-paste' means: keep the key from xterm, but do NOT cancel it. The
// browser then fires its own paste event, which reaches xterm (text) and
// wireUploads (images, files) exactly as Cmd+V does on a Mac.
export type ClipboardAction = 'copy' | 'paste' | 'native-paste' | 'none';

export interface KeyEventLike {
  type: string;
  key: string;
  ctrlKey: boolean;
  shiftKey: boolean;
  metaKey: boolean;
  altKey?: boolean;
}

// The operating system the BROWSER runs on, which decides the shortcut set.
// Neither is Linux and everything else.
export interface ClipboardEnv {
  mac: boolean;
  windows: boolean;
}

export interface NavigatorLike {
  userAgentData?: { platform?: string };
  platform?: string;
  userAgent?: string;
}

export function clipboardEnvFor(nav: NavigatorLike | undefined): ClipboardEnv {
  const p = nav?.userAgentData?.platform || nav?.platform || nav?.userAgent || '';
  const mac = /mac|iphone|ipad|ipod/i.test(p);
  return { mac, windows: !mac && /windows|win32|win64/i.test(p) };
}

export interface ClipboardDeps {
  // navigator.clipboard — absent in insecure contexts (plain HTTP off localhost).
  clipboard?: {
    writeText?: (text: string) => Promise<void>;
    readText?: () => Promise<string>;
  };
  // Synchronous execCommand('copy') fallback for when the async API is missing
  // or rejects (e.g. the document isn't focused). Returns whether it succeeded.
  fallbackCopy?: (text: string) => boolean;
}

// Classify a key event as an intentional copy/paste shortcut.
//
// macOS:        Cmd+C copies. Paste stays 'none' — xterm's built-in native
//               paste already handles Cmd+V (and right/middle-click) without a
//               clipboard-read permission prompt, so we must not override it.
// Other (PC):   Ctrl+Shift+C copies, Ctrl+Shift+V pastes — the terminal
//               convention, because bare Ctrl+C / Ctrl+V are SIGINT and a
//               literal byte and MUST pass through to the PTY untouched.
// Windows:      the same, except that bare Ctrl+V is the browser's own paste,
//               as it is in Windows Terminal and VS Code. The byte ^V is given
//               up there; vim takes Ctrl+Q for the same thing.
//               Ctrl+Alt+V is left alone: that is how Windows reports AltGr+V.
//
// Only keydown counts, so a single press can't fire twice (keydown + keyup).
export function clipboardActionForKey(ev: KeyEventLike, env: ClipboardEnv): ClipboardAction {
  if (ev.type !== 'keydown') return 'none';
  const key = (ev.key || '').toLowerCase();
  if (key !== 'c' && key !== 'v') return 'none';

  if (env.mac) {
    // Cmd+C only (clean — no Ctrl, no Shift). Paste is left to xterm native.
    if (key === 'c' && ev.metaKey && !ev.ctrlKey && !ev.shiftKey) return 'copy';
    return 'none';
  }
  if (env.windows && key === 'v' && ev.ctrlKey && !ev.shiftKey && !ev.metaKey && !ev.altKey) return 'native-paste';
  // Ctrl+Shift+C / Ctrl+Shift+V (no Meta).
  if (ev.ctrlKey && ev.shiftKey && !ev.metaKey) return key === 'c' ? 'copy' : 'paste';
  return 'none';
}

// Write text to the system clipboard, preferring the async Clipboard API and
// falling back to a synchronous execCommand copy. Empty text is a no-op.
// Resolves to whether the text reached the clipboard.
export async function writeClipboard(text: string, deps: ClipboardDeps): Promise<boolean> {
  if (!text) return false;
  const writeText = deps.clipboard?.writeText;
  if (writeText) {
    try {
      await writeText(text);
      return true;
    } catch {
      // Fall through to the execCommand fallback (e.g. document not focused).
    }
  }
  return deps.fallbackCopy ? deps.fallbackCopy(text) : false;
}

// OSC 52 payload decoder ("<selection>;<base64>", the part after "52;").
// This is how terminal applications set the system clipboard from inside the
// terminal: tmux copy-mode yanks and TUI apps that own the mouse (Claude Code
// fullscreen, vim) emit it, because a browser-level drag never reaches them.
// Returns the decoded text, or null for anything that must not touch the
// clipboard: a "?" payload is the app asking to READ the clipboard (never
// answered — that would leak clipboard contents to the remote), and invalid
// base64 is dropped.
export function parseOsc52(payload: string): string | null {
  const semi = payload.indexOf(';');
  if (semi === -1) return null;
  const data = payload.slice(semi + 1);
  if (!data || data === '?') return null;
  try {
    const bin = atob(data);
    const bytes = Uint8Array.from(bin, (ch) => ch.charCodeAt(0));
    const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    return text || null;
  } catch {
    return null; // invalid base64 or not valid UTF-8
  }
}

// Read the system clipboard for the explicit paste shortcut. Returns '' when
// reading is unavailable (insecure context), in which case the caller should
// simply do nothing and let native paste cover the working cases.
export async function readClipboard(deps: ClipboardDeps): Promise<string> {
  const readText = deps.clipboard?.readText;
  if (!readText) return '';
  try {
    return (await readText()) || '';
  } catch {
    return '';
  }
}
