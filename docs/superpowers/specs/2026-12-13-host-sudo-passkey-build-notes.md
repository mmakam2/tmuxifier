# Passkey approval for host `sudo`: build notes (rehearsal with the real `sudo`)

**Date:** 2026-12-14
**Status:** record of Task 8 of the plan, the rehearsal of the PAM half on a throwaway guest.
It ran twice: once with the helper as built, and again after the helper changed so that Ctrl-C
ends the wait. Point-in-time: it is not updated as the code moves on.
**Design:** `2026-12-13-host-sudo-passkey-design.md`; plan:
`docs/superpowers/plans/2026-12-13-host-sudo-passkey.md` (Task 8).

Read this beside the design's "Measured facts" (M1-M11) and "The helper". Every claim the guides
make about how `sudo` behaves with the helper comes from here.

- **First run** (cases A-M on sudo-rs, CS on classic `sudo`): the installed copy was
  `deploy/tmuxifier-sudo-helper.mjs` at sha256
  `c2607e13c6f1f3d5e4236f3ba06999f0ed086b3c9fb56a443d4516e294d21dc1`, checked again after it was
  put back in case B5.
- **Second run** (cases N on sudo-rs, CN on classic `sudo`), after the change described in
  "The helper change: Ctrl-C ends the wait": the rehearsal ran the helper with sha256
  `68b58f3f5ad37bb67ef34eb8b2bc5397b55ab2ff3e322948c821a845a5e50ae8`, checked on the guest after
  it was installed.
- **The committed helper** differs from the one the second run ran in one comment only. The
  comment on the order of a tick and an answer was corrected after review; no code changed. Its
  sha256 is `b05379bd1146c8d9f7a917fff9c9a9c68c57ba56ce81d58ecef3b1025fad241c`, the versions
  file's `"1"`.

Names: `op` is the service user's stand-in (the account the configuration names, whose `sudo`
asks for approval), `other` is a second admin. Both were throwaway accounts in group `sudo` with
random passwords that stayed on the guest. "The throwaway guest" is the only machine involved.

## What differs from what the design and the plan expected

1. **In the first run, Ctrl-C did not end the wait, on either `sudo`.** The design's step 7
   expected Ctrl-C to end `sudo`, so that the helper would see its parent go away within one
   watch period and close the request. In fact both `sudo`s block SIGINT while PAM runs. The
   interrupt stays pending in `sudo` until the helper returns: the browser answers, or 60 s pass.
   Only then does `sudo` act on it, and it never runs the command (G2-G4, G6, CS5, CS5b, CS5c,
   CS8). The helper has its own session and no terminal, so the interrupt never reaches it. The
   parent watch itself works: when `sudo` really ends (killed, or hung up on sudo-rs), the peer
   saw the socket close within 0.05 s (G2, G5). **This led to the helper change**: in the second
   run, Ctrl-C (and Ctrl-\) ended the wait within half a second on both `sudo`s, and the command
   did not run (N1, N2, N6, CN1, CN1b, CN2).
2. **In the first run, an approval given after Ctrl-C was logged, but nothing ran.** The helper
   verified the answer, advanced the counter, wrote its `approved ...` line and exited 0. Then
   `sudo` died of the pending SIGINT before running the command; the command's file was absent
   afterwards (G4, CS8; after a hang-up on classic `sudo`, CS9). An `approved` line records the
   passkey approval, not a command that ran. After the helper change, an approval due 3 s after
   Ctrl-C never arrived: the request was already closed (N7). The window that remains is in
   "The helper change: Ctrl-C ends the wait".
3. **Classic `sudo` survives a terminal hang-up while it waits.** It catches SIGHUP, not blocks
   it. It was reparented to init with no terminal, and its helper kept the request open until
   the 60 s deadline (CS6). sudo-rs died of SIGHUP at once, and its request closed with it (G5).
4. **With pam_exec's `stdout` option, stderr reaches the terminal too.** M9 ("stdout and stderr
   are `/dev/null`") was measured without `stdout`. With the helper file missing, every `sudo`
   printed Node's own 20-line `MODULE_NOT_FOUND` trace, each line prefixed `[sudo] ` by sudo-rs,
   and then the password prompt (B5). The helper's `auth` run itself prints only the waiting
   line: it turns any uncaught exception or rejection into a silent refusal. So this noise
   appears only when Node cannot load the file at all.
5. **The waiting line's prefix belongs to the `sudo`.** sudo-rs shows
   `[sudo] waiting for approval in Tmuxifier`; classic `sudo` shows
   `waiting for approval in Tmuxifier` with no prefix. On both it appears 0.43 s after `sudo`
   starts, while the helper is still waiting (M11's open question).
6. **A state directory of mode `0755` is accepted** (J4: approved, no prompt). This was listed
   as a refusal in the brief. The helper refuses a state directory that group or others can
   *write* (`0770`, `0707`, `0777`: J5 and the process tests). That is the rule the plan
   specifies (`mode & 0o022`), and `enroll` words its refusal the same way. The design's table
   says "root only". **Decided after the first run: the rule stays as built.** The helper refuses
   a state directory that group or others can write and accepts one they can only read.
   `enroll` creates the directory `0700` (both runs: `root:root 0700`), and the files in it stay
   `0600`.

Confirmed as the design assumed:
- The parent pid is stable across password retries: three wrong passwords made **one** request,
  on both `sudo`s (C1, CS3), and again with the changed helper (N5, CN4).
- Neither `sudo` gives up before the 60 s deadline (G1, CS7), and with the changed helper a wait
  with no Ctrl-C still ran to the deadline (N4, sudo-rs).
- `sudo -n`, another user's `sudo`, and root's `sudo -u op` never reach the peer.
- The socket is connected as the service user, never as root (I1, I2).
- The per-user `timestamp_timeout` form is accepted, and it works on sudo-rs (K1, K2).

## The guest and the set-up

- Ubuntu 26.04 LTS (a container). `sudo-common` 1.2ubuntu owns `/etc/pam.d/sudo` and
  `/etc/pam.d/sudo-i`.
- `sudo`: the `sudo` alternative in **auto** mode on `/usr/lib/cargo/bin/sudo` = **sudo-rs
  0.2.13-0ubuntu1** (priority 50). Classic **sudo 1.9.17p2-1ubuntu3** is installed beside it
  as `/usr/bin/sudo.ws` (priority 40), with its own `visudo.ws`. Both binaries are setuid root.
- `/usr/bin/node` v26.15.0, `root:root 0755`, on a root-owned path.
- `common-auth`: `auth [success=1 default=ignore] pam_unix.so nullok`, then `pam_deny`,
  `pam_permit`, `pam_cap`. `/etc/sudoers` has `@includedir /etc/sudoers.d`, which held only `README`.

Steps, all as root on the guest:

1. `useradd -m -s /bin/bash -G sudo op` and the same for `other`. Each password came from
   `secrets.token_urlsafe(15)`, was kept in a `0600` file under `/root`, and was set with
   `chpasswd`.
2. The stand-in peer and `keygen.mjs` went into `/home/op/peer` (`op`, `0700`). The socket
   directory `/home/op/data` was `op`, `0700`. `keygen.mjs`, run as `op`, wrote the stand-in's
   P-256 key and a `passkeys.json` in the server's shape (`rpId: "localhost"`, COSE public keys)
   holding two passkeys, `stand-in` and `spare`.
3. `install -d -o root -g root -m 0755 /usr/local/lib/tmuxifier-sudo` and
   `install -o root -g root -m 0755 tmuxifier-sudo-helper.mjs /usr/local/lib/tmuxifier-sudo/`,
   then the sha256 compared. `/usr/local` and `/usr/local/lib` are `root:root 0755`.
4. `enroll` (below), which wrote `/etc/tmuxifier-sudo/config.json` and created
   `/var/lib/tmuxifier-sudo`.
5. Originals copied with `cp -p`. Then the one line was put directly above `@include common-auth`
   in a staged copy of each file, and the copy installed `root:root 0644`. `diff` showed exactly
   one added line (`8a9`) in each:

   ```
   auth sufficient pam_exec.so quiet seteuid stdout /usr/bin/node /usr/local/lib/tmuxifier-sudo/tmuxifier-sudo-helper.mjs auth --config /etc/tmuxifier-sudo/config.json
   ```

   A fresh root session afterwards still ran as root (the way back worked).
6. The peer was started as `op` (`setsid -f setpriv --reuid=op ... node peer.mjs <socket> <dir>`).
   It listens on `/home/op/data/host-sudo.sock` (`0600`) and answers according to its mode file.
   It signs as a browser on `http://localhost` would, with the user-present and user-verified
   flags set.
7. Each case ran under `driver.py`: a fresh pty, a child standing in for `op`'s login shell, the
   command as a foreground job in its own process group, timestamps relative to the shell's
   start. Before each case `sudo -K` ran as the user so that no ticket carried over. The tools
   are in the appendix.

The second run started from the restored guest and repeated steps 1-6 with fresh accounts,
fresh random passwords, a fresh stand-in key and the changed helper. The helper's sha256 was
compared on the guest after `install`. `enroll --all` wrote both passkeys after `y`, and the
directories came out as in the first run. The originals were kept again, and `diff` again showed
the one added line (`8a9`) in each PAM file.

## `enroll`

Run as root:
`node /usr/local/lib/tmuxifier-sudo/tmuxifier-sudo-helper.mjs enroll --passkeys /home/op/data/passkeys.json --service-user op --socket /home/op/data/host-sudo.sock --config /etc/tmuxifier-sudo/config.json`
(fingerprints shortened here):

```
Passkeys of localhost:
 1. 2026-12-14  SHA256:rThEsiJg...  "stand-in"
 2. 2026-12-13  SHA256:XwPY5ldx...  "spare"
Enroll which passkeys? Numbers separated by commas, or "all": 1
enrolled 1 of 2 passkeys (1) for localhost
```

- The fingerprints matched the ones `keygen.mjs` printed for the same keys.
- It created `/etc/tmuxifier-sudo` (`root:root 0755`), `config.json` (`root:root 0644`), and
  `/var/lib/tmuxifier-sudo` (`root:root 0700`, the default state directory, empty). The umask was
  `0022`.
- The config held `version 1`, `serviceUser "op"`, `socketPath`, `rpId "localhost"`, `stateDir`,
  and one credential (`label "stand-in"`, `alg -7`, an EC P-256 JWK).
- `--all` listed both, printed `To be written:` with both entries, asked
  `Write these 2 passkeys? [y/N]`, and on `y` printed `enrolled 2 of 2 passkeys (1, 2) for localhost`.
- `--pick 1` answered `n` printed `Write this 1 passkey? [y/N]`, then
  `tmuxifier-sudo-helper enroll: not confirmed: nothing was written`, and exited 1. The config's
  sha256 was unchanged and no temporary file was left.

The cases below ran with both passkeys enrolled; the peer always signed with `stand-in`.

## Results on sudo-rs 0.2.13 (the default `sudo`)

Times are seconds since the stand-in shell started. "Prompt" is sudo-rs's
`[sudo: authenticate] Password: ` (it echoes `*`). "Peer saw nothing" means no connection in
`peer.log`.

| Case | Expected (plan) | Result |
|---|---|---|
| A1 peer `approve`: `sudo true` | root, no prompt, one `approvals.log` line | exit 0 at 0.033 s, no prompt. One request (`command "sudo true"`, `tty "/dev/pts/4"`, 32-byte nonce, both credential ids). Line `approved label="stand-in" tty="/dev/pts/4" command="sudo true"` |
| A2 `approve`: `sudo -i true` | same | exit 0 at 0.038 s, no prompt, line with `command="sudo -i true"` |
| A3 `approve`, no terminal (`setpriv`, stdin `/dev/null`, no controlling tty) | same | exit 0 at 0.029 s; `tty ""` in the request and the line |
| A4 `approve`: `sudo id` | root | `uid=0(root) gid=0(root) groups=0(root)`, 0.037 s |
| L State dir after approvals | `root:root`, `0600` / `0700` | dir `0700`, `asked/` `0700`, `approvals.log` `0600`, `counters.json` `0600`, all `root:root`; counters `{"<id>":4}` after four approvals |
| B1 `deny`, then the right password | prompt at once; succeeds | prompt at 0.036 s; exit 0 |
| B2 `none` | prompt at once | prompt at 0.031 s; exit 0 after the password |
| B3 no peer, socket file absent | prompt within 3 s | prompt at 0.031 s |
| B4 stale socket file, nothing listening (added) | prompt at once | prompt at 0.028 s |
| B5 helper file removed | prompt (M3) | prompt at 0.021 s, **after Node's 20-line `MODULE_NOT_FOUND` trace on the terminal**, each line prefixed `[sudo] ` |
| C1 three wrong passwords, peer `deny` | the peer saw **one** request | prompts at 0.033, 2.147, 4.703 s; `sudo: Authentication failed, try again.` twice, then `sudo: maximum 3 incorrect authentication attempts`; exit 1 at 6.6 s. **One request** |
| C2 a new `sudo true` right after (added) | asks again | one new request (`deny`); exit 0 after the password |
| D1 `sudo -n true` | refused; peer saw nothing (M6) | `sudo: interactive authentication is required`, exit 1, 0.005 s; peer saw nothing |
| D2 `sudo -n true`, no terminal | same | same text on stderr |
| E1 `other`'s `sudo true` | peer saw nothing; normal prompt | prompt at 0.025 s, exit 0 after `other`'s password; peer saw nothing |
| F1/F2 root's `sudo -u op true` / `id` | peer saw nothing | no authentication at all; `uid=1000(op) gid=1000(op) groups=1000(op),27(sudo)`; peer saw nothing |
| G1 peer `silent`, wait it out | prompt at 60 s; `sudo` did not give up first | waiting line at 0.428 s; prompt at **60.028 s**; the peer saw the close 60.0 s after the request; exit 0 after the password |
| G2 `silent`, Ctrl-C at 5 s | record; helper gone within 1 s; peer saw the close | `^C` echoed; **`sudo` and the helper still running at 6 s and 8 s**, nothing printed; the driver's 30 s timeout killed the session (SIGKILL) and the peer saw the close 0.04 s later |
| G3 `silent`, Ctrl-C at 5 s, then wait (added) | | `sudo` blocked SIGINT, pending from 6 s on. At **60.028 s**, when the helper hit its deadline, `sudo` died of SIGINT (job status -2, shell 130): **no password prompt, no message** |
| G4 Ctrl-C at 5 s, peer approves at 10 s (added) | | helper verified and wrote `approved ... command="sudo touch /root/rehearsal/G4-ran"`; `sudo` died of SIGINT at 10.045 s; **the command did not run** (file absent) |
| G6 Ctrl-C at 5 s, peer denies at 10 s (added) | | `sudo` died of SIGINT at 10.043 s, no password prompt |
| G5 `silent`, terminal hung up at 5 s (added) | | `sudo` died of SIGHUP at 5.038 s; helper gone by the 5.6 s probe; the peer saw the close about 0.02 s after the hang-up |
| H1 command line of 330 characters (added) | capped | the request's `command` was 256 characters ending in U+2026; the same text went into `approvals.log` |
| I1 socket path replaced by a symlink to a root-owned `0600` listener | listener received nothing; prompt at once | `op` by hand: `EACCES`. Helper: prompt at 0.027 s, **listener logged no connection**; a control connection as root was logged |
| I2 root-owned `0600` socket at the path itself (added) | same | prompt at 0.028 s; nothing received; the root control connection was logged |
| J1 config `0664` | refused | prompt at 0.029 s; peer saw nothing |
| J2 config owned by `op` | refused | prompt at 0.029 s; peer saw nothing |
| J3 helper file `0775` | refused | prompt at 0.028 s; peer saw nothing |
| J4 state dir `0755` | (brief: refused) | **accepted**: approved, no prompt, exit 0 (see item 6 above) |
| J5 state dir `0777` | refused | prompt at 0.025 s; peer saw nothing |
| J6 config dir `0775` | refused | prompt at 0.028 s; peer saw nothing |
| K1 `Defaults:op timestamp_timeout=0`, then two `sudo true` in one shell | each reaches the peer | two requests, two `approved` lines |
| K2 the same without that line (control) | | one request: the second `sudo` used the ticket (M5) |
| M once-per-`sudo` marks | | one `0600 root:root` mark per `sudo` call that ended without approval, including an unreachable peer (B3, B4, I1, I2). No mark for approved calls, for configuration refusals (J), for another user, or for `sudo -n`. At the next run after 10 min, the old marks were gone: the run at 02:45:08 UTC removed those from 02:33:35-02:34:25 and kept 02:35:26 |

`sudo -i` also printed an OSC 3008 context escape, which is not reproduced here.

## Results on classic sudo 1.9.17p2

Each batch switched the alternative with `update-alternatives --set sudo /usr/bin/sudo.ws`.
An EXIT/HUP/TERM trap ran `update-alternatives --auto sudo`. After each batch the alternative read
`Status: auto`, `Value: /usr/lib/cargo/bin/sudo`. Same PAM line, helper, config and peer. The
prompt is `[sudo] password for op: ` and nothing is echoed.

| Case | Result |
|---|---|
| CS1 `approve`: `sudo true` | exit 0 at 0.040 s, no prompt, `approved` line |
| CS1b `approve`: `sudo -i true` | exit 0 at 0.040 s, line with `command="sudo -i true"` |
| CS1c `approve`, no terminal | exit 0 at 0.032 s, `tty ""` |
| CS2 `deny`, then the right password | prompt at 0.056 s; exit 0 |
| CS3 three wrong passwords, `deny` | prompts at 0.051, 1.624, 3.419 s; `Sorry, try again.` twice, then `sudo: 3 incorrect password attempts`; exit 1. **One request** |
| CS3b a new `sudo true` right after | reached the peer again |
| CS4 / CS4b `sudo -n true` (pty / no terminal) | `sudo: a password is required`, exit 1, 0.009 s; peer saw nothing |
| CS7 `silent`, wait it out | waiting line `waiting for approval in Tmuxifier` (**no `[sudo] ` prefix**) at 0.429 s; prompt at **60.049 s**; exit 0 after the password |
| CS5 `silent`, Ctrl-C at 5 s, then wait | SIGINT blocked and pending at 6 s and 8 s. At 60.047 s **the password prompt appeared**; after the right password was typed, `sudo` died of SIGINT (job status -2) |
| CS5c the same with `sudo touch .../CS5c-ran` | same; **the command did not run** |
| CS5b the same, nothing typed at the prompt | prompt at 60.050 s. At 61 s `sudo` sat at the prompt with SIGINT unblocked and no longer pending (its handler had taken it); killed by the driver at 75 s; the command did not run |
| CS8 Ctrl-C at 5 s, peer approves at 10 s | `approved` line written; `sudo` died of SIGINT at 10.036 s, no prompt; **the command did not run** |
| CS6 `silent`, terminal hung up at 5 s | the stand-in shell died of SIGHUP; **`sudo` did not**: reparented to init, no terminal (`tpgid -1`), SIGHUP caught. Its helper was still waiting at 5.6 s, 8 s and about 38 s; the peer saw the close only at the **60 s deadline**. The orphaned `sudo` was gone by the next check |
| CS9 hung up at 5 s, peer approves at 10 s | helper verified and wrote `approved ...` at 10 s and was gone by 12 s; **the command did not run** |

`timestamp_timeout` on classic `sudo`: its `visudo.ws -cf` accepted the same forms (below). Its
effect was not run.

## Why Ctrl-C and hang-up behave this way (from the probes)

`ps` rows and `/proc/<pid>/status` signal masks, taken while the helper waited:

- **The helper** (`/usr/bin/node ... auth`) is its own session leader with no terminal:
  `pgid = sid = pid`, `tpgid -1`, state `Ssl`. Real, effective and saved uid are 0, and real and
  effective gid are 0 after its own `setgid`. No terminal signal reaches it. Nothing was ever
  pending for it.
- **sudo-rs** (`ruid 1000`, `euid 0`, foreground `S+`): `SigBlk 0x6` (SIGINT and SIGQUIT
  blocked) and `SigCgt 0x440` (it catches neither). After `^C`: `ShdPnd 0x2`, SIGINT pending.
  Once PAM returns, SIGINT is unblocked and its default action ends `sudo` before it does
  anything else: before the password prompt (G3) and before the command (G4). SIGHUP is neither
  blocked nor caught, so a hang-up ends it at once (G5).
- **Classic sudo**: `SigBlk 0x6` and `SigCgt 0x6a07`, which catches HUP, INT, QUIT, USR1, USR2,
  ALRM and TERM. During PAM, INT and QUIT are blocked and HUP is caught. So a hang-up is
  recorded and the process lives on. After PAM it acts on what it recorded and does not run the
  command. After a timed-out wait its password prompt still appears; it takes the pending
  interrupt there (`SigBlk 0`, nothing pending) and ends after the line is entered (CS5, CS5b,
  CS5c).
- The pty had `isig`, `icanon` and `echo` set before and after `^C`.

With the first run's helper, the parent watch (parent pid changed) therefore fired only when
`sudo` was really gone. That was measured at 0.04 s after a SIGKILL (G2) and about 0.02 s after a
sudo-rs hang-up (G5). The interrupt that `sudo` holds pending is what the changed helper reads
(next section).

## The helper change: Ctrl-C ends the wait (second run)

Decided after the first run, and built test first (commit
`fix(host-sudo): Ctrl-C at a waiting sudo ends the wait`):

- The helper's existing 500 ms parent watch also reads `/proc/<parent pid>/status`. When SIGHUP,
  SIGINT, SIGQUIT or SIGTERM is pending on `sudo`, in `SigPnd` or in `ShdPnd`, the wait ends
  exactly as for a parent that went away. The helper exits 1 and the connection closes. Nothing
  is written beyond the once-per-`sudo` mark, which exists before the request is sent. The mask
  is read by hex digits as a BigInt (`pendingStopSignal`), never as a float.
- A status file that cannot be read or parsed changes nothing by itself: the parent pid check
  still decides. The first look is at the first tick, as before; no second timer.
- It only adds ways to exit 1. It prints nothing and adds no way to exit 0.
- **Order when both are ready.** When a tick and an unread answer are both ready, either may run
  first; there is no fixed order. It depends on where Node's event loop is: in review, on Node
  v26.13.1, the answer ran first when the loop was busy in its timers phase. The tick ran first
  when the loop was busy in its check phase, or after the process was stopped and continued. Both
  outcomes are safe:
  - if the tick runs first, the run ends as a refusal with nothing written;
  - if the answer runs first, it is verified like any other answer, as if it had come a moment
    before the tick. That is the window described below.

  An answer read in an earlier turn has already cleared the watch. An earlier version of this
  note, and of the helper's comment, said that the tick always wins. That was wrong.
- Checksums:
  - The versions file's `"1"` became
    `68b58f3f5ad37bb67ef34eb8b2bc5397b55ab2ff3e322948c821a845a5e50ae8`. This is the helper the
    second run installed.
  - Correcting that comment after review made it
    `b05379bd1146c8d9f7a917fff9c9a9c68c57ba56ce81d58ecef3b1025fad241c`. The code is the same.

On these two `sudo`s only SIGINT and SIGQUIT can be pending: both block exactly those during PAM
(`SigBlk 0x6`). SIGHUP and SIGTERM are not blocked. sudo-rs catches neither (`SigCgt 0x440`), so
they end it at once (SIGHUP measured in G5). Classic `sudo` catches both (`SigCgt 0x6a07`). The
HUP and TERM bits matter only for a `sudo` that blocks them.

**Before and after.** Times are seconds since the stand-in shell started, except "close after
the key": the peer's `close` line minus the wall-clock time the driver recorded for the key, both
read on the guest. "Did not run" means the command's file was absent afterwards. In every
second-run case below, no `approved` line was written, and the first probe after the close found
no helper process.

| Case | First run (helper as built) | Second run (helper changed) |
|---|---|---|
| sudo-rs, `silent`, Ctrl-C at 5 s | G2/G3: `sudo` and the helper still running at 6 s and 8 s. At 60.028 s `sudo` died of SIGINT, with no prompt; the peer saw the close at the deadline | N1: the terminal showed `^C` and nothing else. **Close 0.015 s after the key**; `sudo` died of SIGINT 0.017 s after it (job status -2, shell 130). No helper at the 0.6 s probe; did not run |
| sudo-rs, the same, Ctrl-C just after a tick | | N6: 0.24 s after the key `sudo` showed `ShdPnd 2` and the helper was still waiting. **Close 0.499 s after the key**, `sudo` died of SIGINT 0.502 s after it; did not run |
| sudo-rs, `silent`, Ctrl-\ at 5 s | not measured | N2: `^\` shown. Close 0.018 s after the key; `sudo` died of SIGQUIT (job status -3, shell 131); no core file found (`suid_dumpable` 0); did not run |
| sudo-rs, Ctrl-C, then the peer approves | G4 (Ctrl-C at 5 s, approval at 10 s): `approved` line written; `sudo` died of SIGINT at 10.045 s; did not run | N7 (Ctrl-C at 2 s, approval due at 5 s): close 0.012 s after the key; `sudo` died of SIGINT; the peer logged `closed before the answer was due`; **no `approved` line**; did not run |
| classic, `silent`, Ctrl-C at 5 s, then the right password | CS5c: prompt at 60.049 s; after the password `sudo` died of SIGINT; did not run | CN1: close 0.013 s after the key; **`[sudo] password for op: ` 0.034 s after it**. The right password was typed and `sudo` died of SIGINT (job status -2, shell 130); did not run |
| classic, the same, then Ctrl-C at the prompt | CS5b (nothing typed): sat at the prompt until killed | CN1b: prompt 0.040 s after the first key. At the prompt `SigBlk 0`, nothing pending (its handler had taken the first). The second Ctrl-C at 7 s: `sudo: a password is required`, exit 1; did not run |
| classic, `silent`, Ctrl-\ at 5 s, then the right password | not measured | CN2: close 0.014 s after the key; prompt 0.036 s after it; after the password `sudo` died of SIGQUIT (shell 131); no core file found; did not run |
| classic, `silent`, terminal hung up at 5 s | CS6: `sudo` reparented to init; the request stayed open to the 60 s deadline | CN5: **unchanged**. `sudo` reparented to init (`tpgid -1`, nothing pending); the helper was waiting at 6, 30 and 58 s. The peer saw the close 59.996 s after the request; `sudo` and the helper were both gone by 61.5 s; did not run |

The same run's regression cases, with the changed helper:

| Case | Result |
|---|---|
| N3 sudo-rs, `approve`: `sudo id` | `uid=0(root) gid=0(root) groups=0(root)` at 0.042 s, no prompt, one `approved` line |
| CN3 classic, `approve`: `sudo id` | the same at 0.041 s |
| N4 sudo-rs, `silent`, no Ctrl-C | waiting line at 0.427 s; the helper waiting at 30 s; prompt at **60.059 s**; the peer saw the close 60.009 s after the request; exit 0 after the password |
| N5 sudo-rs, three wrong passwords, `deny` | prompts at 0.033, 2.357, 4.382 s; `sudo: maximum 3 incorrect authentication attempts`, exit 1. **One request** |
| CN4 classic, the same | prompts at 0.054, 1.932, 4.023 s; `sudo: 3 incorrect password attempts`, exit 1. **One request** |

How long Ctrl-C takes depends on where the key falls between two ticks of the watch: from a few
milliseconds (N1, N2, N7, CN1, CN2: 0.012-0.018 s) up to half a second (N6: 0.499 s).

**When an `approved` line can still go with a command that did not run.**
- **From the code.** An approval read after Ctrl-C, but before the watch next sees the pending
  interrupt, is verified and logged, and the helper exits 0. That is at most half a second;
  at the tick itself, either may run first. This window was not aimed at here, because the peer
  answers in whole seconds.
- **What `sudo` does then** (the helper exited 0, the interrupt still pending) was measured in
  the first run, with the approval 5 s after Ctrl-C:
  - sudo-rs 0.2.13 died of SIGINT at 10.045 s and the command did not run (G4);
  - classic sudo 1.9.17p2 died of SIGINT at 10.036 s and the command did not run (CS8).

  The window leaves `sudo` in the same state, but it was not measured as such.
- **Ctrl-C while the helper verifies an approval it has read** (`sudo` still in PAM, the watch
  already cleared) leads to the same state, from the code. **Ctrl-C after the helper exited 0**
  and PAM returned was not measured.
- **On classic `sudo`, an approval given after its terminal was hung up** (CS9: logged, the
  command did not run). The hang-up is still not seen by the helper (CN5).

## Trimmed transcripts

Times are seconds since the stand-in shell started. Password echo and probe rows are cut.

```
A1 (sudo-rs, approve)
+   0.033 out    '\r\n[shell] job exit status 0\r\n'
peer: request command "sudo true" tty "/dev/pts/4" -> answered status answer, signCount 1
approvals.log: 2026-12-14T02:33:18.461Z approved label="stand-in" tty="/dev/pts/4" command="sudo true"

B5 (sudo-rs, helper file removed)
+   0.020 out    "[sudo] node:internal/modules/cjs/loader:1607\r\n[sudo]   throw err;\r\n[sudo]   ^\r\n
                  [sudo] \r\n[sudo] Error: Cannot find module '/usr/local/lib/tmuxifier-sudo/tmuxifier-sudo-helper.mjs'\r\n ...
+   0.021 out    "... [sudo]   code: 'MODULE_NOT_FOUND',\r\n[sudo]   requireStack: []\r\n[sudo] }\r\n[sudo] \r\n[sudo] Node.js v26.15.0\r\n"
+   0.021 out    '[sudo: authenticate] Password: '

C1 (sudo-rs, three wrong passwords, peer deny)
+   0.033 out    '[sudo: authenticate] Password: '        sent 'wrong-1'
+   2.123 out    'sudo: Authentication failed, try again.\r\n'
+   2.147 out    '[sudo: authenticate] Password: '        sent 'wrong-2'
+   4.678 out    'sudo: Authentication failed, try again.\r\n'
+   4.703 out    '[sudo: authenticate] Password: '        sent 'wrong-3'
+   6.585 out    'sudo: maximum 3 incorrect authentication attempts\r\n'
+   6.586 out    '\r\n[shell] job exit status 1\r\n'
peer: one connect, one request, answered denied, close

G1 (sudo-rs, silent, wait it out)
+   0.428 out    '[sudo] waiting for approval in Tmuxifier\r\n'
+  60.028 out    '[sudo: authenticate] Password: '        sent [secret]
+  60.050 out    '\r\n[shell] job exit status 0\r\n'
peer: request 02:34:25.963Z, close 02:35:25.962Z

G3 (sudo-rs, silent, Ctrl-C at 5 s)
+   0.432 out    '[sudo] waiting for approval in Tmuxifier\r\n'
  before ^C: sudo   SigPnd 0 ShdPnd 0 SigBlk 6 SigCgt 440;  helper SigPnd 0 ShdPnd 0
+   5.017 sent   ^C (0x03)
+   5.017 out    '^C'
  after ^C:  sudo   SigPnd 0 ShdPnd 2 SigBlk 6 SigCgt 440;  helper SigPnd 0 ShdPnd 0
+  60.028 out    '\r\n[shell] job exit status -2\r\n'
peer: request 02:36:29.384Z, close 02:37:29.379Z

G4 (sudo-rs, Ctrl-C at 5 s, peer approves at 10 s)
+   0.429 out    '[sudo] waiting for approval in Tmuxifier\r\n'
+   5.011 sent   ^C (0x03)
+  10.044 out    '\r\n[shell] job exit status -2\r\n'
approvals.log: ... approved label="stand-in" tty="/dev/pts/4" command="sudo touch /root/rehearsal/G4-ran"
ls: cannot access '/root/rehearsal/G4-ran': No such file or directory

CS5c (classic, silent, Ctrl-C at 5 s, then the right password at the prompt)
+   0.432 out    'waiting for approval in Tmuxifier\r\n'
+   5.014 sent   ^C (0x03)
+  60.049 out    '[sudo] password for op: '               sent [secret]
+  60.071 out    '\n[shell] job exit status -2\n'
ls: cannot access '/root/rehearsal/CS5c-ran': No such file or directory

CS6 (classic, silent, terminal hung up at 5 s; probe rows condensed)
+   4.012 probe  sudo true    ppid=<shell> tpgid=<sudo> ruid 1000 euid 0  S+   SigBlk 6 SigCgt 6a07
+   5.018 hangup closed the master side of the pty
+   5.038 exited shell exit status -1
+   5.604 probe  sudo true    ppid=1       tpgid=-1     ruid 1000 euid 0  S    SigPnd 0 ShdPnd 0
+   5.604 probe  helper alive (Ssl, its own session)
peer: request 02:43:19.002Z, close 02:44:19.002Z (the 60 s deadline)
```

Second run, with the changed helper (probe rows condensed):

```
N1 (sudo-rs, silent, Ctrl-C at 5 s)
+   0.430 out    '[sudo] waiting for approval in Tmuxifier\r\n'
+   4.012 probe  sudo   SigPnd 0 ShdPnd 0 SigBlk 6 SigCgt 440;  helper alive
+   5.017 sent   ^C (0x03) at 2026-12-14T03:16:59.746Z
+   5.017 out    '^C'
+   5.034 out    '\r\n[shell] job exit status -2\r\n'
+   5.619 probe  helper processes alive: 0
peer: request 03:16:54.759Z, close 03:16:59.761Z
ls: cannot access '/root/rehearsal/N1-ran': No such file or directory

N6 (sudo-rs, silent, Ctrl-C just after a tick)
+   5.066 sent   ^C (0x03) at 2026-12-14T03:19:21.656Z
+   5.310 probe  sudo   SigPnd 0 ShdPnd 2 SigBlk 6 SigCgt 440;  helper alive
+   5.568 out    '\r\n[shell] job exit status -2\r\n'
peer: close 03:19:22.155Z

N7 (sudo-rs, Ctrl-C at 2 s, peer set to approve at 5 s)
+   2.015 sent   ^C (0x03) at 2026-12-14T03:19:25.058Z
+   2.029 out    '\r\n[shell] job exit status -2\r\n'
peer: request 03:19:23.068Z, close 03:19:25.070Z, "closed before the answer was due" 03:19:28.072Z
approvals.log: no new line

CN1 (classic, silent, Ctrl-C at 5 s, then the right password)
+   0.432 out    'waiting for approval in Tmuxifier\r\n'
+   5.019 sent   ^C (0x03) at 2026-12-14T03:20:01.794Z
+   5.019 out    '^C'
+   5.053 out    '[sudo] password for op: '               sent [secret]
+   5.089 out    '\n[shell] job exit status -2\n'
peer: close 03:20:01.807Z
ls: cannot access '/root/rehearsal/CN1-ran': No such file or directory

CN1b (classic, silent, Ctrl-C at 5 s, Ctrl-C again at the prompt)
+   5.013 sent   ^C (0x03)
+   5.053 out    '[sudo] password for op: '
+   6.503 probe  sudo   SigPnd 0 ShdPnd 0 SigBlk 0 SigCgt 396a07;  helper processes alive: 0
+   7.006 sent   ^C (0x03)
+   7.006 out    'sudo: a password is required\r\n'
+   7.007 out    '\r\n[shell] job exit status 1\r\n'

CN5 (classic, silent, terminal hung up at 5 s)
+   5.015 hangup closed the master side of the pty
+   6.022 probe  sudo   ppid=1 tpgid=-1 S  SigPnd 0 ShdPnd 0 SigBlk 6 SigCgt 6a07;  helper alive
+  58.008 probe  the same
+  61.505 probe  helper processes alive: 0 (and no sudo)
peer: request 03:20:25.889Z, close 03:21:25.885Z (the 60 s deadline)
```

## `timestamp_timeout`

Each form was written to a file and checked with `visudo -cf <file>` under both `visudo`s:

| Form | sudo-rs `visudo -cf` | classic `visudo.ws -cf` |
|---|---|---|
| `Defaults:op timestamp_timeout=0` | `parsed OK`, exit 0 | `parsed OK`, exit 0 |
| `Defaults:op<TAB>timestamp_timeout = 0` | `parsed OK`, exit 0 | `parsed OK`, exit 0 |
| `Defaults timestamp_timeout=0` | `parsed OK`, exit 0 | `parsed OK`, exit 0 |

Installed as `/etc/sudoers.d/tmuxifier-sudo` (`root:root 0440`), containing
`Defaults:op timestamp_timeout=0`. Then `visudo -c` printed `/etc/sudoers: parsed OK`. With it, two
`sudo true` in a row on sudo-rs each reached the peer (K1); without it the second one did not
(K2). Not tried: whether either `visudo` refuses an unknown option name, so `parsed OK` alone does
not show that the option was understood. K1 shows that sudo-rs honours it.

## Restoring the guest

- The peer was stopped. No peer, root listener, helper or driver process was left, and no orphaned
  `sudo`.
- The original PAM files were copied back with `cp -p` and matched the saved sha256
  (`237bd06d...` for `sudo`, `349e44c0...` for `sudo-i`). `dpkg --verify sudo-common sudo sudo-rs`
  printed nothing.
- Removed: `/etc/tmuxifier-sudo`, `/var/lib/tmuxifier-sudo`, `/usr/local/lib/tmuxifier-sudo`,
  `/etc/sudoers.d/tmuxifier-sudo` (already removed after K1), the root listener's directory under
  `/run` (already gone after I1), the working directory under `/root`, and the users with `userdel -r op` /
  `userdel -r other` (homes and groups gone).
- Also removed: the ticket files left by the rehearsal, `/run/sudo-rs` and `/run/sudo/ts`. Both
  were created during it (birth time after the rehearsal began); `/run/sudo` itself dates from
  boot and was left.
- Closing check:
  - `grep -c pam_exec` printed 0 for both PAM files.
  - Every path above was absent, and `getent passwd op other` was empty.
  - The `sudo` alternative read `Status: auto`, `Value: /usr/lib/cargo/bin/sudo`.
  - `visudo -c` printed `parsed OK`, and `/etc/sudoers.d` held only `README`.
  - Node was left installed (`root:root 0755`, v26.15.0), and the guest was left running.

After the second run the guest was restored the same way, with the same closing check and the
same result:
- The PAM files were back at `237bd06d...` and `349e44c0...`, with no `pam_exec` line, and
  `dpkg --verify` printed nothing.
- Every path was absent, there were no users or groups `op` and `other`, and no process was left.
- The alternative read auto on sudo-rs. `visudo -c` printed `parsed OK` and `/etc/sudoers.d` held
  only `README`.
- Node was kept and the guest left running.
- `/run/sudo-rs` (with its `ts`) and `/run/sudo/ts` had been created again during the second
  run, and were removed once empty.

## Not measured

- A real browser and the real server in the loop. The stand-in peer replaced both; Task 7's
  Playwright spec covers the browser half against a real helper process.
- The install as `docs/DEPLOY.md` will word it (Task 9 writes it). The steps were run in
  substance, with `enroll` run from a root shell rather than through `sudo`.
- On classic `sudo`:
  - the effect of `timestamp_timeout=0` (parse only);
  - deny after Ctrl-C (with the changed helper, a denial after Ctrl-C can only arrive in the
    half second before the next tick);
  - the helper file missing;
  - the symlink and file-mode refusals;
  - another user's `sudo`, and root's `sudo -u op`;
  - at the password prompt that follows Ctrl-C, an empty Enter or a wrong password. Only the
    right password and Enter (CN1, CN2) and a second Ctrl-C (CN1b) were measured.
- An approval aimed into the half second between Ctrl-C and the next tick: the peer answers in
  whole seconds. That window is stated from the code above, not measured.
- Ctrl-C after the helper exited 0 and PAM returned, before `sudo` started the command.
- SIGHUP or SIGTERM pending: neither `sudo` blocks them, so they never were. The process tests
  cover SIGINT and SIGQUIT end to end; the mask tests cover all four bits.
- The second run did not repeat the cases on `sudo -i`, with no terminal, or with an unreachable
  peer. The new check runs on the parent watch, which is armed before the connect, so it also
  runs during the connect phase (up to 2 s), not only while the request waits. It changes an
  outcome only when a stop signal is pending on `sudo`. An unreachable peer fails at once (B3,
  B4: prompt at 0.03 s), before the first tick at 0.5 s.
- Ctrl-Z.
- `targetpw` / `rootpw` sudoers policies.
- Any other distribution, Node version or a non-container host.

## What the docs may say

Wording the measurements support, for Task 9. Each quoted sentence is meant to be true when
copied alone. Where a sentence names a `sudo`, keep the name. A quote that names none was
measured on both sudo-rs 0.2.13 and classic sudo 1.9.17p2, unless the note after it says
otherwise.

- **Approval.** "`sudo` waits for approval in the browser. Approve it, and the command runs as
  root with no password prompt." The stand-in peer answered for the server and the browser;
  Task 7 covers the browser half.
- **Ctrl-C** (measured with the changed helper, second run). "Ctrl-C at a waiting `sudo` ends the
  wait within half a second, and the request to Tmuxifier is closed. Ctrl-\ does the same."
  - sudo-rs 0.2.13 (Ubuntu 26.04's default): "`sudo` exits with no password prompt and no
    message, and the command does not run." Exit status 130 after Ctrl-C, 131 after Ctrl-\ (N1,
    N2, N6, N7; with an approval after Ctrl-C, G4).
  - classic `sudo` 1.9.17p2: "`sudo` then shows its password prompt. Typing the right password
    and Enter, or pressing Ctrl-C again, ends it without running the command." Measured:
    - after the right password and Enter, it died of the interrupt (130, or 131 after Ctrl-\;
      CN1, CN2);
    - after a second Ctrl-C, it printed `sudo: a password is required` and exited 1 (CN1b).

    An empty Enter or a wrong password at that prompt was not measured. Do not describe them.
  - An approval in that half second: "An approval that arrives within half a second after Ctrl-C
    can still be recorded as approved. With sudo-rs 0.2.13 and with classic sudo 1.9.17p2,
    `sudo` then exits on the interrupt without running the command." The first sentence is from
    the code; the window was not aimed at. The second sentence was measured with the approval
    5 s after Ctrl-C, which leaves `sudo` in the same state: G4 and CS8, under the first helper,
    which exits 0 after an approval in the same way.
  - Do **not** promise an instant close: the helper looks every half second (measured
    0.012-0.499 s from the key to the close). What the browser shows when the request closes is
    the server's part, not measured here.
- **The approval log.** "`approvals.log` records each approval given with a passkey, not each
  command that ran." An `approved` line can still go with a command that did not run. The docs
  may name these cases:
  - an approval that arrives within half a second after Ctrl-C. `sudo` then exits without
    running the command (G4, CS8, as above);
  - on classic `sudo`, an approval given after its terminal was closed. The command did not run
    (CS9).

  A third case comes from the code only, and the docs should not name it as measured: Ctrl-C
  while the helper verifies an approval it has already read. That leaves `sudo` in the state
  G4 and CS8 measured.
- **The waiting line.** "If no answer comes within half a second, `sudo` shows
  `waiting for approval in Tmuxifier` while it waits. sudo-rs prefixes it with `[sudo] `."
- **No answer.** "If nobody answers within 60 seconds, the password prompt appears."
- **No server or no tab.** "If Tmuxifier is not running, or the answer is no or there is no
  browser to ask, the password prompt follows at once." Measured on sudo-rs: deny (B1), no
  browser (B2) and not running (B3, B4), each with the prompt at 0.03 s. On classic `sudo`, only a
  denial was measured (CS2, 0.06 s). Keep the sudo-rs name on the not-running and no-browser
  parts, or drop them.
- **Retries.** "Three wrong passwords still make one browser request."
- **Unaffected.** "`sudo -n` never asks the browser." This was measured on both `sudo`s (D1, D2,
  CS4, CS4b). "On sudo-rs 0.2.13, other users' `sudo` and root's `sudo -u <service user>` never
  ask the browser either." E1, F1 and F2 ran on sudo-rs only.
- **Closing the pane while waiting.** Closing a browser tab does not hang up a Host Shell pane,
  because tmux keeps it; ending the pane or its session does. That is tmux's behaviour, not
  measured here; the driver's hang-up stands in for it.
  - On sudo-rs, "the request ends with it."
  - On classic `sudo`, "the request stays open until it is answered or 60 seconds pass; nothing
    runs either way." This limit holds with the changed helper too (CN5): classic `sudo` catches
    SIGHUP, so nothing is left pending for the helper to see.
- **`timestamp_timeout`.** "The line `Defaults:<service user> timestamp_timeout=0`, in a file
  under `/etc/sudoers.d/` (mode `0440`, checked with `visudo -cf <file>` first), makes every
  `sudo` ask again on sudo-rs 0.2.13. Both sudo-rs 0.2.13 and classic sudo 1.9.17p2 accept the
  line." Its effect on classic `sudo` was not run (parse only).
- **Removing it.** "Delete the PAM lines first, then the helper. With a PAM line still in place
  and the helper gone, every `sudo` on sudo-rs 0.2.13 prints Node's error (about 20 lines) before
  the password prompt." B5 ran on sudo-rs only. On classic `sudo` the missing helper was not
  measured.
- **Classic `sudo`.** "Rehearsed on classic sudo 1.9.17p2 as well as sudo-rs 0.2.13, on Ubuntu
  26.04, with the same PAM line."

## Decisions taken after the first run

The first run left three questions open. They were decided as follows, and none is open now.

1. **End the wait on Ctrl-C: built.** See "The helper change: Ctrl-C ends the wait". It relies on
   `sudo` blocking SIGINT and SIGQUIT during PAM, which both do. It does not cover classic `sudo`
   after a hang-up, because SIGHUP is caught there, not pending. That stays a documented limit
   (CN5). It was not built another way: for example, from the parent losing its controlling
   terminal.
2. **The approval log keeps its wording.** An `approved` line records the approval given, not a
   command that ran. The docs say so, with the cases where the two differ ("What the docs may
   say").
3. **The state directory rule stays as built.** The helper refuses a state directory that group
   or others can write (`mode & 0o022`, J5) and accepts one they can only read (J4). `enroll`
   creates it `0700`.

## Appendix: the rehearsal tools

They are kept here, not in the source tree. Each ran on the guest only and imports only standard
modules.

### `peer.mjs`: the stand-in for the server and the browser (ran as `op`)

```js
// The stand-in peer of the host-sudo rehearsal: in place of the Tmuxifier
// server and a browser, it listens on the helper's socket (mode 0600, as the
// service user) and answers each request according to the word in its mode
// file: approve (sign the nonce with the stand-in passkey), deny, none, or
// silent (keep the connection open and never answer); `approve-after:N` (and
// deny-, none-) gives that answer N seconds late. Every connection, request
// and close goes to peer.log as one JSON line with a timestamp.
//
//   node peer.mjs <socket path> <peer dir>
//
// <peer dir> holds key.pem (the stand-in's P-256 private key), cred-id (its
// credential id), mode, counter (the sign count, kept across restarts so it
// keeps rising), peer.log and peer.pid. node: built-ins only.
import { createHash, createPrivateKey, sign } from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';

const [socketPath, dir] = process.argv.slice(2);
const privateKey = createPrivateKey(fs.readFileSync(`${dir}/key.pem`, 'utf8'));
const credId = fs.readFileSync(`${dir}/cred-id`, 'utf8').trim();
const CUT = String.fromCharCode(0x2026);
const RP_ID = 'localhost';
const ORIGIN = 'http://localhost';

const log = (o) => fs.appendFileSync(`${dir}/peer.log`, `${JSON.stringify({ t: new Date().toISOString(), ...o })}\n`);
const modeNow = () => { try { return fs.readFileSync(`${dir}/mode`, 'utf8').trim(); } catch { return 'none'; } };
function nextCount() {
  let n = 0;
  try { n = Number(fs.readFileSync(`${dir}/counter`, 'utf8')) || 0; } catch { /* first answer */ }
  n += 1;
  fs.writeFileSync(`${dir}/counter`, String(n));
  return n;
}

function answerFor(req) {
  const signCount = nextCount();
  const clientDataJSON = Buffer.from(JSON.stringify({ type: 'webauthn.get', challenge: req.nonce, origin: ORIGIN }), 'utf8');
  const authData = Buffer.alloc(37);
  createHash('sha256').update(RP_ID).digest().copy(authData, 0);
  authData[32] = 0x05; // user present + user verified
  authData.writeUInt32BE(signCount, 33);
  const signed = Buffer.concat([authData, createHash('sha256').update(clientDataJSON).digest()]);
  const signature = sign('sha256', signed, privateKey); // ES256, DER, as WebAuthn sends it
  return {
    answer: {
      v: 1, status: 'answer', id: credId,
      clientDataJSON: clientDataJSON.toString('base64url'),
      authenticatorData: authData.toString('base64url'),
      signature: signature.toString('base64url'),
    },
    signCount,
  };
}

let seq = 0;
process.umask(0o077);
try { if (fs.lstatSync(socketPath).isSocket()) fs.unlinkSync(socketPath); } catch { /* none there */ }
const server = net.createServer((sock) => {
  seq += 1;
  const c = seq;
  log({ c, ev: 'connect' });
  let buf = Buffer.alloc(0);
  let handled = false;
  sock.on('error', (e) => log({ c, ev: 'error', code: e.code }));
  sock.on('close', () => log({ c, ev: 'close' }));
  sock.on('data', (d) => {
    if (handled) return;
    buf = Buffer.concat([buf, d]);
    const nl = buf.indexOf(0x0a);
    if (nl < 0) return;
    handled = true;
    let req;
    try { req = JSON.parse(buf.subarray(0, nl).toString('utf8')); } catch { log({ c, ev: 'unparsable request' }); sock.destroy(); return; }
    const mode = modeNow();
    log({
      c, ev: 'request', mode, v: req.v, rpId: req.rpId, credentialIds: req.credentialIds,
      nonceBytes: Buffer.from(String(req.nonce), 'base64url').length,
      command: req.command, commandLength: String(req.command).length, commandEndsWithCut: String(req.command).endsWith(CUT),
      tty: req.tty,
    });
    // `approve-after:N`, `deny-after:N`, `none-after:N`: the same answer, N
    // seconds after the request (a person who answers late).
    const late = /^(approve|deny|none)-after:([0-9]+)$/.exec(mode);
    const act = late ? late[1] : mode;
    if (act === 'silent') return;
    setTimeout(() => {
      if (sock.destroyed) { log({ c, ev: 'closed before the answer was due' }); return; }
      if (act === 'approve') {
        const { answer, signCount } = answerFor(req);
        sock.write(`${JSON.stringify(answer)}\n`);
        log({ c, ev: 'answered', status: 'answer', signCount });
        return;
      }
      const status = act === 'deny' ? 'denied' : 'none';
      sock.write(`${JSON.stringify({ v: 1, status })}\n`);
      log({ c, ev: 'answered', status });
    }, late ? Number(late[2]) * 1000 : 0);
  });
});
server.listen(socketPath, () => {
  fs.chmodSync(socketPath, 0o600);
  fs.writeFileSync(`${dir}/peer.pid`, String(process.pid));
  log({ ev: 'listening', pid: process.pid, uid: process.getuid(), socketPath });
});
process.on('SIGTERM', () => { log({ ev: 'stopping' }); server.close(() => process.exit(0)); setTimeout(() => process.exit(0), 500); });
```

### `keygen.mjs`: the stand-in passkey and the server-shaped `passkeys.json` (ran as `op`)

```js
// Makes the stand-in passkey (and one spare that is never used to sign) and
// writes a passkeys.json in the shape the Tmuxifier server writes, with each
// public key as a COSE_Key (an EC2 map: 1:2, 3:-7, -1:1, -2:x, -3:y) encoded by
// hand. Prints each key's fingerprint the way `enroll` lists it.
//
//   node keygen.mjs <peer dir> <passkeys.json path>
import { createHash, generateKeyPairSync, randomBytes } from 'node:crypto';
import fs from 'node:fs';

const [dir, passkeysPath] = process.argv.slice(2);

function coseOf(jwk) {
  const x = Buffer.from(jwk.x, 'base64url');
  const y = Buffer.from(jwk.y, 'base64url');
  return Buffer.concat([
    Buffer.from([0xa5, 0x01, 0x02, 0x03, 0x26, 0x20, 0x01, 0x21, 0x58, 0x20]), x,
    Buffer.from([0x22, 0x58, 0x20]), y,
  ]);
}

function make(label, created) {
  const { publicKey, privateKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const id = randomBytes(16).toString('base64url');
  const entry = { id, label, publicKey: coseOf(publicKey.export({ format: 'jwk' })).toString('base64url'), alg: -7, created };
  const der = publicKey.export({ type: 'spki', format: 'der' });
  const fingerprint = `SHA256:${createHash('sha256').update(der).digest('base64').replace(/=+$/, '')}`;
  return { privateKey, entry, fingerprint };
}

const standIn = make('stand-in', Date.now());
const spare = make('spare', Date.now() - 86_400_000);
fs.writeFileSync(`${dir}/key.pem`, standIn.privateKey.export({ type: 'pkcs8', format: 'pem' }), { mode: 0o600 });
fs.writeFileSync(`${dir}/cred-id`, `${standIn.entry.id}\n`, { mode: 0o600 });
fs.writeFileSync(passkeysPath, `${JSON.stringify({ rpId: 'localhost', credentials: [standIn.entry, spare.entry] }, null, 2)}\n`, { mode: 0o600 });
for (const k of [standIn, spare]) console.log(`${k.entry.label} ${k.fingerprint} coseBytes=${Buffer.from(k.entry.publicKey, 'base64url').length}`);
```

### `rootlisten.mjs`: the root-only listener of I1 and I2 (ran as root)

```js
// A listener only root may connect to (socket mode 0600, owned by root): it
// records every connection and every byte it receives, so a run can show that
// the helper's request never reached it.
//
//   node rootlisten.mjs <socket path> <log file>
import fs from 'node:fs';
import net from 'node:net';

const [sockPath, logPath] = process.argv.slice(2);
const log = (o) => fs.appendFileSync(logPath, `${JSON.stringify({ t: new Date().toISOString(), ...o })}\n`);
process.umask(0o077);
const server = net.createServer((s) => {
  log({ ev: 'connect' });
  s.on('data', (d) => log({ ev: 'data', bytes: d.length, head: d.toString('utf8').slice(0, 120) }));
  s.on('close', () => log({ ev: 'close' }));
  s.on('error', () => {});
});
server.listen(sockPath, () => {
  fs.chmodSync(sockPath, 0o600);
  fs.writeFileSync(`${logPath}.pid`, String(process.pid));
  log({ ev: 'listening', pid: process.pid, uid: process.getuid(), path: sockPath });
});
process.on('SIGTERM', () => { server.close(() => process.exit(0)); setTimeout(() => process.exit(0), 500); });
```

### `driver.py`: the pty driver (ran as root)

This is the second run's version. The first run's version differed in three ways:
- `--intr-after` took one value;
- there was no `--quit-after`;
- the transcript did not record the wall clock.

```python
#!/usr/bin/env python3
# The pty driver of the host-sudo rehearsal. Run as root. It runs one command
# as a given user under a fresh pty, its forked child standing in for the
# user's shell (session leader, owned by the user; the command a foreground job
# in its own process group, as in a real terminal), records with timestamps
# everything the terminal shows, answers prompts in order, can send Ctrl-C
# after a delay, can hang up the terminal (close the pty's master side, as a
# closed tab or killed pane does), can snapshot the processes at given times,
# enforces an overall timeout, and prints the exit status and the elapsed time.
#
#   driver.py --user op --transcript FILE [--reset-tickets]
#             [--expect REGEX --send TEXT]... [--secret-file FILE]
#             [--intr-after S]... [--quit-after S]... [--hangup-after S]
#             [--probe-at S]... [--timeout S]
#             [--no-tty] [--script BASH] -- command args...
#
# A --send of @SECRET types the first line of --secret-file; the transcript
# records "[secret]", never the value. Times are seconds since the shell was
# started; a key sent (Ctrl-C is 0x03, Ctrl-\ is 0x1c) also records the wall
# clock, to set beside the peer's log.
import argparse
import datetime
import os
import pty
import pwd
import re
import select
import signal
import subprocess
import sys
import time

ap = argparse.ArgumentParser()
ap.add_argument('--user', required=True)
ap.add_argument('--transcript', required=True)
ap.add_argument('--secret-file')
ap.add_argument('--expect', action='append', default=[])
ap.add_argument('--send', action='append', default=[])
ap.add_argument('--intr-after', type=float, action='append', default=[])
ap.add_argument('--quit-after', type=float, action='append', default=[])
ap.add_argument('--hangup-after', type=float)
ap.add_argument('--probe-at', type=float, action='append', default=[])
ap.add_argument('--timeout', type=float, default=120.0)
ap.add_argument('--no-tty', action='store_true')
ap.add_argument('--reset-tickets', action='store_true')
ap.add_argument('--script')
ap.add_argument('cmd', nargs=argparse.REMAINDER)
a = ap.parse_args()
cmd = a.cmd[1:] if a.cmd[:1] == ['--'] else a.cmd
if len(a.expect) != len(a.send):
    sys.exit('each --expect needs one --send')

secret = None
if a.secret_file:
    with open(a.secret_file) as f:
        secret = f.readline().rstrip('\n')

pw = pwd.getpwnam(a.user)
ENV = {'TERM': 'xterm-256color', 'PATH': '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin',
       'HOME': pw.pw_dir, 'USER': pw.pw_name, 'LOGNAME': pw.pw_name, 'SHELL': pw.pw_shell}
# For the no-terminal case and `sudo -K` only.
as_user = [] if a.user == 'root' else [
    'setpriv', f'--reuid={pw.pw_uid}', f'--regid={pw.pw_gid}', '--init-groups', '--reset-env', '--']
job = ['bash', '--norc', '--noprofile', '-c', a.script] if a.script else cmd


def become_user():
    if os.geteuid() == 0 and pw.pw_uid != 0:
        os.initgroups(pw.pw_name, pw.pw_gid)
        os.setgid(pw.pw_gid)
        os.setuid(pw.pw_uid)
    os.chdir(pw.pw_dir)


def shell_child():
    # This process is what a login shell would be: the session leader on the
    # pty, owned by the user. Like a job-control shell it forks the command
    # into its own process group, gives that group the terminal (so Ctrl-C
    # reaches the job and not this process), waits, takes the terminal back
    # and reports the job's status (negative: killed by that signal).
    become_user()
    jpid = os.fork()
    if jpid == 0:
        os.setpgid(0, 0)
        signal.signal(signal.SIGTTOU, signal.SIG_IGN)
        os.tcsetpgrp(0, os.getpgrp())
        signal.signal(signal.SIGTTOU, signal.SIG_DFL)
        os.execvpe(job[0], job, ENV)
    try:
        os.setpgid(jpid, jpid)
    except OSError:
        pass
    _, st = os.waitpid(jpid, 0)
    signal.signal(signal.SIGTTOU, signal.SIG_IGN)
    os.tcsetpgrp(0, os.getpgrp())
    code = os.waitstatus_to_exitcode(st)
    os.write(1, f'\n[shell] job exit status {code}\n'.encode())
    os._exit(code if code >= 0 else 128 - code)

out = open(a.transcript, 'w')
T0 = time.monotonic()


def wallclock():
    return datetime.datetime.now(datetime.timezone.utc).isoformat(timespec='milliseconds').replace('+00:00', 'Z')


def rec(kind, text):
    line = f'+{time.monotonic() - T0:8.3f} {kind:6} {text}'
    out.write(line + '\n')
    out.flush()
    print(line, flush=True)


HEAD = 'pid ppid pgid sid tpgid ruid euid suid rgid egid stat args'
SHOW = re.compile(r'^(sudo|/usr/bin/sudo|/usr/bin/node /usr/local/lib/tmuxifier-sudo/|bash --norc|python3 -I /root/rehearsal/driver)')


def probe():
    ps = subprocess.run(['ps', '-eo', HEAD.replace(' ', ','), '--sort', 'pid', '--no-headers'],
                        capture_output=True, text=True).stdout
    rows = [r for r in ps.splitlines() if SHOW.search(r.split(None, 11)[-1] if len(r.split(None, 11)) == 12 else '')]
    helpers = [r for r in rows if '/usr/local/lib/tmuxifier-sudo/' in r]
    rec('probe', f'helper processes alive: {len(helpers)}   [{HEAD}]')
    for r in rows:
        rec('probe', ' '.join(r.split()))
        args = r.split(None, 11)[-1]
        if args.startswith(('sudo', '/usr/bin/sudo', '/usr/bin/node')):
            try:
                with open(f'/proc/{r.split()[0]}/status') as st:
                    sig = [ln.split() for ln in st if ln.startswith(('SigPnd', 'ShdPnd', 'SigBlk', 'SigIgn', 'SigCgt'))]
                rec('probe', '    ' + ' '.join(f'{k}{v.lstrip("0") or "0"}' for k, v in sig))
            except OSError:
                pass


rec('start', f'user={a.user} at {wallclock()} argv={cmd if not a.script else ["<script>", a.script]}')

if a.reset_tickets and a.user != 'root':
    r = subprocess.run(as_user + ['sudo', '-K'], stdin=subprocess.DEVNULL, capture_output=True, text=True, timeout=20)
    rec('reset', f'sudo -K as {a.user}: exit={r.returncode} {r.stdout.strip()!r} {r.stderr.strip()!r}')

if a.no_tty:
    t = time.monotonic()
    p = subprocess.Popen(as_user + cmd, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE,
                         stderr=subprocess.PIPE, start_new_session=True, env=ENV)
    try:
        so, se = p.communicate(timeout=a.timeout)
        rec('stdout', repr(so.decode('utf-8', 'replace')))
        rec('stderr', repr(se.decode('utf-8', 'replace')))
        rec('result', f'exit={p.returncode} elapsed={time.monotonic() - t:.3f}s (no terminal)')
    except subprocess.TimeoutExpired:
        os.killpg(p.pid, signal.SIGKILL)
        rec('result', 'TIMEOUT (no terminal)')
    sys.exit(0)

pid, fd = pty.fork()
if pid == 0:
    try:
        shell_child()
    finally:
        os._exit(127)

steps = list(zip(a.expect, a.send))
seen = ''
keys = sorted([(t, b'\x03', '^C (0x03)') for t in a.intr_after] + [(t, b'\x1c', '^\\ (0x1c)') for t in a.quit_after])
hang_pending = a.hangup_after is not None
probes = sorted(a.probe_at)
status = None
exit_at = None
eof = False
prompts = []
while True:
    now = time.monotonic() - T0
    while keys and now >= keys[0][0] and fd >= 0:
        _, key, name = keys.pop(0)
        try:
            os.write(fd, key)
            rec('sent', f'{name} at {wallclock()}')
        except OSError as e:
            rec('sent', f'{name} not sent: {e.strerror}')
    if hang_pending and now >= a.hangup_after:
        os.close(fd)
        fd = -1
        eof = True
        hang_pending = False
        rec('hangup', 'closed the master side of the pty')
    while probes and now >= probes[0]:
        probes.pop(0)
        probe()
    if status is None:
        wpid, wst = os.waitpid(pid, os.WNOHANG)
        if wpid == pid:
            status = os.waitstatus_to_exitcode(wst)
            exit_at = now
            rec('exited', f'shell exit status {status}')
    if status is not None and (eof or now - exit_at > 0.5) and not probes and not keys and not hang_pending:
        break
    if now > a.timeout:
        rec('TIMEOUT', f'after {a.timeout}s: killing the session')
        subprocess.run(['pkill', '-KILL', '-s', str(pid)])
        try:
            os.waitpid(pid, 0)
        except ChildProcessError:
            pass
        status = 'timeout'
        break
    if eof:
        time.sleep(0.02)
        continue
    r, _, _ = select.select([fd], [], [], 0.02)
    if not r:
        continue
    try:
        data = os.read(fd, 4096)
    except OSError:
        data = b''
    if not data:
        eof = True
        rec('eof', '')
        continue
    text = data.decode('utf-8', 'replace')
    rec('out', repr(text))
    seen += text
    if steps and re.search(steps[0][0], seen):
        rx, send = steps.pop(0)
        if re.search(r'assword', rx):
            prompts.append(round(time.monotonic() - T0, 3))
        if send == '@SECRET':
            os.write(fd, (secret + '\n').encode())
            rec('sent', '[secret] + newline')
        else:
            os.write(fd, (send + '\n').encode())
            rec('sent', f'{send!r} + newline')
        seen = ''
if fd >= 0:
    try:
        os.close(fd)
    except OSError:
        pass
rec('result', f'exit={status} elapsed={(exit_at if exit_at is not None else time.monotonic() - T0):.3f}s '
              f'password-prompts-answered-at={prompts} unanswered-steps={len(steps)}')
```

### `lib.sh`: sourced by each batch (as root)

```sh
# Sourced by each rehearsal command on the guest (as root).
R=/root/rehearsal
P=/home/op/peer
D=/home/op/data
S=/var/lib/tmuxifier-sudo
SOCK=$D/host-sudo.sock
HELPER=/usr/local/lib/tmuxifier-sudo/tmuxifier-sudo-helper.mjs
CONFIG=/etc/tmuxifier-sudo/config.json
PW=$R/pw-op
PW2=$R/pw-other
PROMPT='(?i)password[^\n]*: *$'

setmode() { printf '%s\n' "$1" > "$P/mode"; echo "[mode] $1"; }
peer_start() {
  setsid -f setpriv --reuid=op --regid=op --init-groups --reset-env -- /usr/bin/node "$P/peer.mjs" "$SOCK" "$P" >>"$P/peer.out" 2>&1 </dev/null
  sleep 1; echo "[peer] pid $(cat "$P/peer.pid")"; ls -l "$SOCK"
}
peer_stop() {
  if [ -f "$P/peer.pid" ] && kill "$(cat "$P/peer.pid")" 2>/dev/null; then sleep 1; echo "[peer] stopped $(cat "$P/peer.pid")"; fi
  rm -f "$P/peer.pid"
}
_counts() {
  PL=$(wc -l < "$P/peer.log" 2>/dev/null || echo 0)
  AL=$( [ -f "$S/approvals.log" ] && wc -l < "$S/approvals.log" || echo 0)
}
_news() {
  sleep 0.3
  echo "--- peer.log, new lines:"; tail -n +$((PL + 1)) "$P/peer.log" 2>/dev/null
  echo "--- approvals.log, new lines:"; [ -f "$S/approvals.log" ] && tail -n +$((AL + 1)) "$S/approvals.log"
  echo "--- state: $(cd "$S" 2>/dev/null && ls -A | tr '\n' ' ')  asked/: $(ls -A "$S/asked" 2>/dev/null | tr '\n' ' ')"
}
# run NAME [driver args...] -- command...
run() {
  local name=$1; shift
  echo "===== $name"
  _counts
  python3 -I "$R/driver.py" --transcript "$R/runs/$name.txt" "$@"
  _news
}
```

A typical case, as run (the batch file sourced `lib.sh` first):

```sh
setmode silent
run G3-silent-ctrl-c-then-wait --user op --reset-tickets --secret-file $PW --intr-after 5 \
  --expect "$PROMPT" --send @SECRET --probe-at 2 --probe-at 6 --probe-at 8 --timeout 90 -- sudo true
```

## Live validation, 2026-12-15

The first run with everything real at once: the real `sudo` under real PAM, the real server and
real browsers. Point-in-time, like the rest of this file.

- **Where.** The live host: Ubuntu 26.04, with sudo-rs, the default `sudo` there. The host is a
  KVM virtual machine, not a container: `systemd-detect-virt` prints `kvm`, and
  `systemd-detect-virt --container` prints `none`. So for sudo-rs this validation covers the gap
  "Not measured" names above (a non-container host); for classic `sudo` it is still open. The
  server ran as the sandboxed unit, with the Host Shell run through the user manager. The
  candidate was this branch merged with main at v1.24.133. The operator ran the guide's install
  steps (`docs/DEPLOY.md`, "Passkey approval for sudo (optional)") as root, over ssh from an admin
  account, with a second root shell kept open.
- **The helper installed** was `HELPER_VERSION` 1, sha256
  `73324a6313a5c3930a79a0d11decab7acc813f152ebd00b05bac28d1291b1899`. These bytes differ from the
  rehearsed ones (`68b58f3f…`, then `b05379bd…` with one comment changed) by the refusals added
  after the rehearsal (commit `fix(host-sudo): the helper refuses a config the relay would drop`):
  a configuration that could make a request the relay would drop is refused, and three invisible
  characters (U+200E, U+200F, U+061C) are stripped from the command text (and from the terminal
  name and the label). This was their first run under real PAM and `sudo`.

What the install steps printed:

- Step 2, the interpreter walk: four lines, each `root:root`.
- Step 3: the staged copy's hash matched. `mv -f` (verbose on that host) reported the rename.
- Step 4: `enroll` listed two passkeys, and both were enrolled. The configuration was
  `root:root 644` and the state directory `root:root 700`.
- Step 5: after the setting and a restart, the socket was `srw------- tmuxifier`.
- Step 6: the PAM `diff` was `8a9`, with the one added line, in both `sudo` and `sudo-i`.

The checks, all on sudo-rs. Each passed. Rows 1 to 5 give what was seen; for 6 and 7 the operator
reported only that the check passed, and the row gives what the check asks for. Checks 1, 5, 6 and
7 are the guide's step 7 *a*, *b*, *c* and *d*.

| Check | Result |
|---|---|
| 1. `sudo -k; sudo true` in the Host Shell | `[sudo] waiting for approval in Tmuxifier`, and the dialog: the title, `sudo true`, `asked from /dev/pts/3`, the caveat line, **Deny** and **Approve with passkey**, the focus ring on the panel. Approved with a passkey: `exit 0`, no password prompt |
| 2. `sudo -k; sudo -i` | approved: a root prompt with no password, about 12 s from Enter to the prompt, the tap included |
| 3. Two devices, each with a focused tab | both showed the dialog. The approval was given on the second (a platform authenticator, with a fingerprint): `exit 0` on the first, whose dialog closed by itself |
| 4. A `sudo` started while no tab was focused (`sudo -k; sleep 5; sudo true`, switching away during the sleep) | on return: no dialog, and the password prompt waiting. Also seen, as designed: a `sudo` started while the tab was focused is taken at once, and switching away afterwards leaves its dialog open until it is answered or the deadline passes |
| 5. A denial | the password prompt followed. Within the 30 s pause a new `sudo -i` went straight to the password prompt, and the service user's password gave a root shell |
| 6. Server stopped (`systemctl stop`, then `su - <service user>` and `sudo -k; sudo true`) | the password prompt at once, `exit 0` after the password; the service was started again and the socket returned. The operator's report: passed, no detail recorded |
| 7. The admin account's own `sudo` | the usual password prompt, no waiting line, no dialog. The operator's report: passed, no detail recorded |

Not checked in this validation:

- classic `sudo` on the live host;
- Ctrl-C at a waiting `sudo`;
- the 60 s deadline;
- three denials in a row;
- the `approvals.log` line: the operator was asked to read it and did not report it;
- a `sudo` the server starts itself.

Two lessons:

- **Check 4: the `sudo` must start while no tab is focused.** Typing it in a focused tab and
  switching away afterwards tests something else: that tab has already taken the request (the
  second half of check 4).
- **Check 6: paste `exit` and the root commands that follow separately.** At the service user's
  prompt they were pasted as one block, and the shell that `exit` ends consumed the rest: the
  service stayed stopped until the start was typed again. The guide's step 7c already gave them
  as separate blocks. One sentence was added there, in the commit that adds this record, saying to
  paste the root block on its own.
