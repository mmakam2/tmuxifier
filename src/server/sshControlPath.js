import { buildControlPathArgv } from './sshCommand.js';

// Which ssh connection a box is: its ControlPath as `ssh -G` resolves it (local, no connection).
// Two box entries with one ControlPath share one master, and so one account on one machine. The
// GitHub token keeper (githubKeeper.js) groups by it, because both would write the same files.
//
// This is the same logic as the private `controlPathOf` of agentMailForward.js, repeated here on
// purpose: that file is load-bearing for agent mail and is not to be reworked for a second user.
// Mail and GitHub access must agree on what one connection is, so change the two together.
//
// What must hold:
//
// - The answer is kept per box until its host, user, port or jump host changes.
// - Whatever does not give a path (no control folder, a field ssh must not see, `ssh -G` failing,
//   `none`) is null, never thrown, and is not kept: it is asked again next time.

const sigOf = (box) => JSON.stringify([box.host ?? null, box.user ?? null, box.port ?? null, box.proxyJump ?? null]);

// `run` is sshRun's signature: (argv, { timeout }) -> { code, stdout }.
export function createControlPathResolver({ run, sshOpts, timeoutMs = 6000 }) {
  const known = new Map(); // box id -> { sig, controlPath }

  return async function controlPathOf(box) {
    const sig = sigOf(box);
    const hit = known.get(box.id);
    if (hit?.sig === sig) return hit.controlPath;
    let res;
    try {
      const argv = buildControlPathArgv(box, sshOpts);
      if (!argv) return null;
      res = await run(argv, { timeout: timeoutMs });
    } catch {
      return null;
    }
    const line = String(res?.stdout ?? '').split(/\r?\n/).find((l) => /^controlpath\s/i.test(l));
    const controlPath = line ? line.replace(/^controlpath\s+/i, '').trim() : '';
    if (res?.code !== 0 || !controlPath || controlPath.toLowerCase() === 'none') return null;
    known.set(box.id, { sig, controlPath });
    return controlPath;
  };
}
