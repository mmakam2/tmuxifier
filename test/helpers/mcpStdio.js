// Shared fixture for driving src/mcp/index.js as a real child process over
// pipes — the exact view an MCP client has of the server: newline-delimited
// JSON-RPC on stdin/stdout, diagnostics on stderr.
//
// It runs a COPY of the source in a temp folder, with a home of its own. The
// entry point finds its files from its own module, and at start it moves an
// enrolled checkout's token into the home: started from the checkout under
// test, it would take the operator's own token with it. The entry point must be
// a copy, not a symlink: Node resolves a symlink, and the root would be the
// checkout again.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const CHECKOUT = fileURLToPath(new URL('../../', import.meta.url));
// Real paths: Node resolves the entry point's, and `root` must be the same one.
const tmp = (name) => fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), name)));

function copyRoot(files) {
  const root = tmp('tmuxifier-mcproot-');
  for (const part of ['src/mcp', 'src/server', 'package.json']) {
    fs.cpSync(path.join(CHECKOUT, part), path.join(root, part), { recursive: true });
  }
  fs.symlinkSync(path.join(CHECKOUT, 'node_modules'), path.join(root, 'node_modules'));
  for (const [name, text] of Object.entries(files)) {
    const file = path.join(root, name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, text, { mode: 0o600 });
  }
  return root;
}

// `files`: { '<path relative to root>': text }, written before the start.
// `root` and a home this made are removed when the child exits, so look at
// them before close().
export function spawnMcp({ env = {}, cwd = process.cwd(), home: givenHome, files = {} } = {}) {
  const root = copyRoot(files);
  const home = givenHome ?? tmp('tmuxifier-mcphome-');
  // Nothing the runner exports for its own Tmuxifier may reach the child.
  const inherited = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('TMUXIFIER_')));
  // The token's place comes from the account's passwd entry, not from HOME, so
  // the child is given another entry before the entry point loads.
  const preload = `import os from 'node:os'; const real = os.userInfo; os.userInfo = (o) => ({ ...real(o), homedir: ${JSON.stringify(home)} });`;
  const child = spawn(process.execPath, ['--import', `data:text/javascript,${encodeURIComponent(preload)}`, path.join(root, 'src/mcp/index.js')], {
    cwd, env: { ...inherited, HOME: home, ...env }, stdio: ['pipe', 'pipe', 'pipe'],
  });
  child.once('exit', () => {
    fs.rmSync(root, { recursive: true, force: true });
    if (!givenHome) fs.rmSync(home, { recursive: true, force: true });
  });
  const stderr = [];
  child.stderr.on('data', (c) => stderr.push(String(c)));
  let nextId = 1;
  function rpc(method, params, id = nextId++) {
    return new Promise((resolve, reject) => {
      let buf = '';
      const onData = (c) => {
        buf += c;
        const lines = buf.split('\n');
        buf = lines.pop();
        for (const line of lines) {
          const msg = JSON.parse(line);
          if (msg.id === id) { child.stdout.off('data', onData); child.off('exit', onExit); resolve(msg); }
        }
      };
      const onExit = () => reject(new Error(`mcp exited: ${stderr.join('')}`));
      child.stdout.on('data', onData);
      child.once('exit', onExit);
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    });
  }
  function notify(method, params) {
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method, ...(params ? { params } : {}) }) + '\n');
  }
  async function call(name, args = {}) {
    const res = await rpc('tools/call', { name, arguments: args });
    if (res.error) throw new Error(JSON.stringify(res.error));
    return res.result;
  }
  async function close() {
    // The child may already have exited (a premature crash, or a previous
    // rpc() call already observed 'exit') — Node only ever fires 'exit' once
    // per child, so a listener attached after the fact would hang forever.
    if (child.exitCode !== null) return child.exitCode;
    try { child.stdin.end(); } catch { /* already-destroyed pipe: nothing to end */ }
    await new Promise((r) => child.once('exit', r));
    return child.exitCode;
  }
  return { child, root, home, rpc, notify, call, close, stderr: () => stderr.join('') };
}
