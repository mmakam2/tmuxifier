import { test, expect } from 'vitest';
import { setupStatusText, setupStatusTone, setupActions, setupBadge, formatSeedResults, formatStatuslineResult, formatVoiceLinkResult, blocksTerminal, setupLeadText, setupSkippedText } from '../src/web/setupStatus.ts';

test('status text covers each state', () => {
  expect(setupStatusText({ status: 'running', phase: 'waiting-ssh' })).toMatch(/waiting/i);
  expect(setupStatusText({ status: 'running', phase: 'running' })).toMatch(/running/i);
  expect(setupStatusText({ status: 'done' })).toMatch(/complete|✓/i);
  expect(setupStatusText({ status: 'error', error: 'apt failed' })).toMatch(/apt failed/);
  expect(setupStatusText({ status: 'needs-interactive' })).toMatch(/sudo/i);
  expect(setupStatusText({ status: 'interrupted' })).toMatch(/interrupted/i);
});

// A box whose sshd only offers password auth cannot be set up by the BatchMode
// run, but the interactive finish can log in. Wording it "sudo" would send the
// user looking for the wrong credential.
test('needs-interactive names the credential it is waiting on', () => {
  expect(setupStatusText({ status: 'needs-interactive', needs: 'ssh' })).toMatch(/ssh password/i);
  expect(setupStatusText({ status: 'needs-interactive', needs: 'ssh' })).not.toMatch(/sudo/i);
  expect(setupStatusText({ status: 'needs-interactive', needs: 'sudo' })).toMatch(/sudo/i);
});

// Jobs persisted before `needs` existed could only ever have parked on sudo,
// so that is the right reading for a missing field.
test('needs-interactive without a recorded need reads as sudo', () => {
  expect(setupStatusText({ status: 'needs-interactive' })).toMatch(/sudo/i);
});

test('badge distinguishes the two interactive needs', () => {
  expect(setupBadge('needs-interactive', 'ssh')?.text).toMatch(/password/i);
  expect(setupBadge('needs-interactive', 'sudo')?.text).toMatch(/sudo/i);
  expect(setupBadge('needs-interactive', 'ssh')?.cls).toContain('warn');
});

// The tone is what colours the panel's status line. `needs-interactive` is a
// job waiting on the operator, not a failed one — DESIGN.md gives that state to
// Safety Orange, and painting it LED Red made an onboarding pause read as an
// error the user could only close.
test('needs-interactive is an attention tone, never an error tone', () => {
  expect(setupStatusTone('needs-interactive')).toBe('attention');
});

test('tone per state', () => {
  expect(setupStatusTone('running')).toBe('');
  expect(setupStatusTone('done')).toBe('success');
  expect(setupStatusTone('error')).toBe('error');
  expect(setupStatusTone('interrupted')).toBe('error');
  expect(setupStatusTone('superseded')).toBe('');
});

test('actions per state', () => {
  expect(setupActions('running')).toEqual(['close']);
  expect(setupActions('done')).toEqual(['close']);
  expect(setupActions('error')).toEqual(['retry', 'remove', 'close']);
  expect(setupActions('needs-interactive')).toEqual(['finish-interactive', 'remove', 'close']);
  expect(setupActions('interrupted')).toEqual(['retry', 'remove', 'close']);
});

test('badge is null for terminal-done and present otherwise', () => {
  expect(setupBadge('done')).toBeNull();
  expect(setupBadge('running')).not.toBeNull();
  expect(setupBadge('needs-interactive')?.cls).toContain('warn');
});

test('seed results render one segment per target', () => {
  expect(formatSeedResults([
    { target: 'claude', ok: true },
    { target: 'codex', ok: false, skipped: 'no codex auth on the Tmuxifier host' },
  ])).toBe('claude ✓ · codex skipped (no codex auth on the Tmuxifier host)');
});

test('seed results render failures, including the whole-step marker', () => {
  expect(formatSeedResults([{ target: 'all', ok: false, error: 'seed failed' }])).toBe('all failed (seed failed)');
  expect(formatSeedResults([{ target: 'claude', ok: false }])).toBe('claude failed (failed)');
});

test('seed results are empty for jobs that never seeded', () => {
  expect(formatSeedResults([])).toBe('');
  expect(formatSeedResults(undefined)).toBe('');
  expect(formatSeedResults(null)).toBe('');
});

test('the seeding phase has its own status text', () => {
  expect(setupStatusText({ status: 'running', phase: 'seeding' })).toMatch(/seeding/i);
});

test('the statusline phase has its own status text', () => {
  expect(setupStatusText({ status: 'running', phase: 'statusline' })).toBe('Configuring statusline…');
});

test('running job in the agent-hooks phase reads as installing agent hooks', () => {
  expect(setupStatusText({ status: 'running', phase: 'agent-hooks', error: null, needs: null }))
    .toBe('Installing agent hooks…');
});

test('the agent-hooks result renders through the shared push formatter', () => {
  expect(formatStatuslineResult({ target: 'agent-hooks', ok: true })).toBe('agent-hooks ✓');
  expect(formatStatuslineResult({ target: 'agent-hooks', ok: false, skipped: 'no Claude on the box' })).toBe('agent-hooks skipped (no Claude on the box)');
});

test('phase agent-mail reads "Installing agent messaging…"', () => {
  expect(setupStatusText({ status: 'running', phase: 'agent-mail', error: null, needs: null }))
    .toBe('Installing agent messaging…');
  expect(formatStatuslineResult({ target: 'agent-mail', ok: false, skipped: 'no curl on the box' })).toBe('agent-mail skipped (no curl on the box)');
  expect(formatStatuslineResult({ target: 'agent-mail', ok: true })).toBe('agent-mail ✓');
  expect(formatStatuslineResult({ target: 'agent-mail', ok: true, note: 'auto-mode entries need Claude Code 2.1.228 or later' }))
    .toBe('agent-mail ✓ (auto-mode entries need Claude Code 2.1.228 or later)');
  // A note never decorates a skip or a failure.
  expect(formatStatuslineResult({ target: 'agent-mail', ok: false, error: 'agent mail push failed', note: 'x' })).toBe('agent-mail failed (agent mail push failed)');
});

test('running job in the opencode-plugin phase reads as installing the OpenCode plugin', () => {
  expect(setupStatusText({ status: 'running', phase: 'opencode-plugin', error: null, needs: null }))
    .toBe('Installing OpenCode plugin…');
});

test('the opencode-plugin result renders through the shared push formatter', () => {
  expect(formatStatuslineResult({ target: 'opencode-plugin', ok: true })).toBe('opencode-plugin ✓');
  expect(formatStatuslineResult({ target: 'opencode-plugin', ok: false, skipped: 'no OpenCode on the box' })).toBe('opencode-plugin skipped (no OpenCode on the box)');
  expect(formatStatuslineResult({ target: 'opencode-plugin', ok: false, error: 'opencode plugin push failed' })).toBe('opencode-plugin failed (opencode plugin push failed)');
});

test('statusline result renders applied / skipped / failed / empty', () => {
  expect(formatStatuslineResult({ target: 'statusline', ok: true })).toBe('statusline ✓');
  expect(formatStatuslineResult({ target: 'statusline', ok: false, skipped: 'no Claude on the box' })).toBe('statusline skipped (no Claude on the box)');
  expect(formatStatuslineResult({ target: 'statusline', ok: false, error: 'statusline push failed' })).toBe('statusline failed (statusline push failed)');
  expect(formatStatuslineResult(null)).toBe('');
  expect(formatStatuslineResult(undefined)).toBe('');
});

test('the voice-link phase names itself while it runs', () => {
  expect(setupStatusText({ status: 'running', phase: 'voice-link', error: null, needs: null }))
    .toBe('Preparing the voice link…');
});

test('the voice-link result names the settings outcome as well as the device', () => {
  // The one push that reports two things: whether the ALSA capture device
  // landed, and what happened to Claude Code's own `voice` setting. A box
  // whose operator ran /voice off keeps it ('kept') — the bare ✓ hid that.
  expect(formatVoiceLinkResult({ target: 'voice-link', ok: true, settings: 'applied' })).toBe('voice-link ✓ (settings applied)');
  expect(formatVoiceLinkResult({ target: 'voice-link', ok: true, settings: 'kept' })).toBe('voice-link ✓ (settings kept)');
  expect(formatVoiceLinkResult({ target: 'voice-link', ok: true, settings: 'error-no-json-tool' })).toBe('voice-link ✓ (settings error-no-json-tool)');
  // A feeder that did not come up is a note on the ok result, read before the settings outcome.
  expect(formatVoiceLinkResult({ target: 'voice-link', ok: true, settings: 'kept', note: 'the silence feeder did not start' })).toBe('voice-link ✓ (the silence feeder did not start) (settings kept)');
  // A skip or a failure never carries a settings outcome, so it reads exactly
  // like every other push result.
  expect(formatVoiceLinkResult({ target: 'voice-link', ok: false, skipped: 'no Claude on the box' })).toBe('voice-link skipped (no Claude on the box)');
  expect(formatVoiceLinkResult({ target: 'voice-link', ok: false, error: 'voice link push failed' })).toBe('voice-link failed (voice link push failed)');
  // Old jobs have no voiceLink field at all; callers test for truthiness.
  expect(formatVoiceLinkResult(null)).toBe('');
  expect(formatVoiceLinkResult(undefined)).toBe('');
  expect(formatVoiceLinkResult({ target: 'voice-link', ok: true })).toBe('voice-link ✓');
});

test('only a running setup job blocks the terminal', () => {
  expect(blocksTerminal('running')).toBe(true);
});

test('parked and finished jobs never block the terminal', () => {
  // needs-interactive can sit parked for days, and error/interrupted boxes are
  // exactly the ones you need a shell on to diagnose. Blocking any of these
  // would make a box unreachable rather than merely not-ready.
  expect(blocksTerminal('needs-interactive')).toBe(false);
  expect(blocksTerminal('done')).toBe(false);
  expect(blocksTerminal('error')).toBe(false);
  expect(blocksTerminal('interrupted')).toBe(false);
  expect(blocksTerminal('superseded')).toBe(false);
});

test('no job at all does not block', () => {
  expect(blocksTerminal(undefined)).toBe(false);
  expect(blocksTerminal(null)).toBe(false);
});

test('the saved-script phase names itself', () => {
  expect(setupStatusText({ status: 'running', phase: 'script' })).toMatch(/saved script/i);
});

// formatStatuslineResult is documented as target-generic; the saved-script phase
// is the first caller whose target is a free-form name rather than a fixed one.
test('formatStatuslineResult renders a saved-script result under the script own name', () => {
  expect(formatStatuslineResult({ target: 'bootstrap', ok: true })).toBe('bootstrap ✓');
  expect(formatStatuslineResult({ target: 'bootstrap', ok: false, error: 'exited 2' })).toBe('bootstrap failed (exited 2)');
  expect(formatStatuslineResult({ target: 'bootstrap', ok: false, skipped: 'saved script no longer exists' }))
    .toBe('bootstrap skipped (saved script no longer exists)');
  expect(formatStatuslineResult(null)).toBe('');
});

// #63: a linked guest that is powered off is not set up on Save, and the operator is told so both
// before (the Setup tab's first line) and after (the notice), in words that say what to do.
test('the notice for a skipped setup says what was kept and what to do next', () => {
  expect(setupSkippedText('saved')).toBe('Saved. The box is stopped, so setup did not run. Start it and save again to run setup.');
  expect(setupSkippedText('added')).toBe('Box added. It is stopped, so setup did not run. Start it, then save it in Edit box to run setup.');
  expect(setupSkippedText('retry')).toBe('The box is stopped, so setup did not run. Start it, then save it in Edit box to run setup.');
});

test('the Setup tab says before Save whether setup will run', () => {
  expect(setupLeadText({ isEdit: true, stopped: false })).toBe('Save reruns setup on this box. Anything ticked here is installed if it is missing.');
  expect(setupLeadText({ isEdit: false, stopped: false })).toBe('Setup runs once the box is added. Anything ticked here is installed if it is missing.');
  expect(setupLeadText({ isEdit: true, stopped: true })).toBe('This box is stopped, so Save will not run setup and nothing ticked here is installed. Start it first.');
  expect(setupLeadText({ isEdit: false, stopped: true })).toBe('This guest is stopped, so setup will not run once the box is added and nothing ticked here is installed. Start it first.');
});

test('phase github-access reads "Setting up GitHub access…"', () => {
  expect(setupStatusText({ status: 'running', phase: 'github-access', error: null, needs: null }))
    .toBe('Setting up GitHub access…');
});
