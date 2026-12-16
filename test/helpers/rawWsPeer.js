// A WebSocket peer that speaks just enough of the protocol to open a socket
// and send frames, and never answers a close frame. The `ws` client always
// answers one, so a test that uses it cannot see what a server does with a
// peer that keeps sending after being told to go.
import net from 'node:net';
import { randomBytes } from 'node:crypto';

/** One masked client frame: opcode 1 is text, 2 is binary. */
export function clientFrame(opcode, payload) {
  const mask = randomBytes(4);
  const body = Buffer.from(payload);
  if (body.length > 65535) throw new RangeError('rawWsPeer sends frames up to 65535 bytes');
  const head = body.length < 126
    ? Buffer.from([0x80 | opcode, 0x80 | body.length])
    : Buffer.from([0x80 | opcode, 0x80 | 126, body.length >> 8, body.length & 255]);
  return Buffer.concat([head, mask, Buffer.from(body.map((b, i) => b ^ mask[i % 4]))]);
}

/**
 * Opens `path` on 127.0.0.1:`port` with `cookie`. Resolves once the upgrade is
 * answered, with { sendText, sendBinary, gotClose(), closed, destroy }:
 * `gotClose()` is true once the server's close frame arrived, and `closed`
 * resolves with the time the TCP connection ended.
 */
export function rawWsPeer({ port, path, cookie }) {
  return new Promise((resolve, reject) => {
    const s = net.connect(port, '127.0.0.1');
    let head = Buffer.alloc(0);
    let frames = Buffer.alloc(0);
    let up = false;
    const closed = new Promise((res) => s.on('close', () => res(Date.now())));
    s.on('error', reject);
    s.on('data', (d) => {
      if (up) { frames = Buffer.concat([frames, d]); return; }
      head = Buffer.concat([head, d]);
      const at = head.indexOf('\r\n\r\n');
      if (at === -1) return;
      if (!head.subarray(0, 12).toString().includes(' 101')) { reject(new Error(`upgrade refused: ${head.subarray(0, 40)}`)); return; }
      up = true;
      frames = head.subarray(at + 4);
      resolve({
        sendText: (text) => s.write(clientFrame(1, text)),
        sendBinary: (buf) => s.write(clientFrame(2, buf)),
        // Server frames are unmasked. The fixtures these tests use send nothing
        // but the close frame (0x88), so its first byte is enough to see it.
        gotClose: () => frames.includes(0x88),
        closed,
        destroy: () => s.destroy(),
      });
    });
    s.write(`GET ${path} HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n`
      + `Sec-WebSocket-Key: ${randomBytes(16).toString('base64')}\r\nSec-WebSocket-Version: 13\r\nCookie: ${cookie}\r\n\r\n`);
  });
}
