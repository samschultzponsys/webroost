/*
 * Messages between running WebRoost processes for the game overlay.
 *
 * Every running app listens on its own local socket (a named pipe on
 * Windows), and one of them, the overlay host, also listens on "overlay".
 * A message is one line of JSON; the reply is one line of JSON. Nothing
 * leaves the computer: Unix sockets live in the user's runtime folder (the
 * Flatpak's shared app folder inside the sandbox) and named pipes are local.
 *
 * No Electron here, so the protocol can be tested with plain Node.
 */
import * as fs from 'fs';
import * as net from 'net';
import * as os from 'os';
import * as path from 'path';
import { ensureDir, IS_WINDOWS, STATE_DIR } from './paths';

export const DEFAULT_OVERLAY_HOTKEY = 'Ctrl+Alt+Space';

export interface OverlaySettings {
  /** The overlay is off until you turn it on in the manager. */
  enabled?: boolean;
  /** Shows and hides the overlay from anywhere, games included. */
  hotkey?: string;
}

export const overlaySettingsFile = () => path.join(STATE_DIR, '_overlay.json');

export function readOverlaySettings(): OverlaySettings {
  try { return JSON.parse(fs.readFileSync(overlaySettingsFile(), 'utf8')); } catch { return {}; }
}

export function writeOverlaySettings(s: OverlaySettings): void {
  ensureDir(STATE_DIR);
  fs.writeFileSync(overlaySettingsFile() + '.tmp', JSON.stringify(s, null, 2));
  fs.renameSync(overlaySettingsFile() + '.tmp', overlaySettingsFile());
}

export function overlayHotkey(s: OverlaySettings = readOverlaySettings()): string {
  return (s.hotkey || '').trim() || DEFAULT_OVERLAY_HOTKEY;
}

/** Folder for the Unix sockets: private to this user, shared by every WebRoost process. */
export function socketDir(): string {
  const run = process.env.XDG_RUNTIME_DIR;
  // Inside Flatpak only $XDG_RUNTIME_DIR/app/<id> is shared between instances.
  if (process.env.FLATPAK_ID && run) return path.join(run, 'app', process.env.FLATPAK_ID);
  if (run) return path.join(run, 'webroost');
  return path.join(os.tmpdir(), `webroost-${typeof process.getuid === 'function' ? process.getuid() : 'user'}`);
}

/** Where process `name` ("overlay", "app-outlook") listens. */
export function socketPath(name: string): string {
  const safe = name.replace(/[^A-Za-z0-9_.-]/g, '_');
  if (IS_WINDOWS) {
    const user = (() => { try { return os.userInfo().username; } catch { return 'user'; } })().replace(/[^A-Za-z0-9_.-]/g, '_');
    return `\\\\.\\pipe\\webroost-${user}-${safe}`;
  }
  return path.join(socketDir(), `${safe}.sock`);
}

/** Send one message to process `name` and wait for its reply. */
export function request<T = any>(name: string, msg: Record<string, unknown>, timeoutMs = 1500): Promise<T> {
  return new Promise((resolve, reject) => {
    const sock = net.connect(socketPath(name));
    let buf = '';
    let done = false;
    const finish = (err: Error | null, value?: any) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      sock.destroy();
      if (err) reject(err); else resolve(value);
    };
    const timer = setTimeout(() => finish(new Error(`${name} did not answer`)), timeoutMs);
    sock.setEncoding('utf8');
    sock.on('connect', () => sock.write(JSON.stringify(msg) + '\n'));
    sock.on('data', (d: string) => {
      buf += d;
      const nl = buf.indexOf('\n');
      if (nl < 0) return;
      try {
        const reply = JSON.parse(buf.slice(0, nl));
        if (reply && reply.error) finish(new Error(String(reply.error)));
        else finish(null, reply);
      } catch (e: any) { finish(e); }
    });
    sock.on('error', (e) => finish(e));
    sock.on('close', () => finish(new Error(`${name} closed the connection`)));
  });
}

export type Handler = (msg: any) => unknown | Promise<unknown>;

function listen(server: net.Server, file: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const onError = (e: Error) => { server.removeListener('listening', onOk); reject(e); };
    const onOk = () => { server.removeListener('error', onError); resolve(); };
    server.once('error', onError);
    server.once('listening', onOk);
    server.listen(file);
  });
}

function makeServer(handler: Handler): net.Server {
  return net.createServer((sock) => {
    let buf = '';
    sock.setEncoding('utf8');
    sock.on('error', () => { /* the other side went away */ });
    sock.on('data', (d: string) => {
      buf += d;
      if (buf.length > 1 << 20) { sock.destroy(); return; }
      const nl = buf.indexOf('\n');
      if (nl < 0) return;
      const line = buf.slice(0, nl);
      buf = '';
      void (async () => {
        let reply: unknown;
        try { reply = (await handler(JSON.parse(line))) ?? { ok: true }; } catch (e: any) { reply = { error: e?.message ?? String(e) }; }
        if (!sock.destroyed) sock.end(JSON.stringify(reply) + '\n');
      })();
    });
  });
}

/**
 * Listen as `name`. With `exclusive`, give up (null) if another live process
 * already listens there; otherwise a leftover socket from a crashed process is
 * replaced. On Unix the socket is made private to this user.
 */
export async function serve(name: string, handler: Handler, exclusive = false): Promise<net.Server | null> {
  const file = socketPath(name);
  if (!IS_WINDOWS) {
    ensureDir(path.dirname(file));
    try { fs.chmodSync(path.dirname(file), 0o700); } catch { /* shared Flatpak folder: already private */ }
  }
  const server = makeServer(handler);
  try {
    await listen(server, file);
  } catch (e: any) {
    if (e?.code !== 'EADDRINUSE') throw e;
    if (IS_WINDOWS) {
      // A named pipe only exists while its process does.
      if (exclusive) return null;
      throw e;
    }
    if (exclusive) {
      const alive = await request(name, { cmd: 'ping' }, 800).then(() => true, () => false);
      if (alive) return null;
    }
    // Left behind by a process that crashed: take it over.
    try { fs.unlinkSync(file); } catch { /* gone already */ }
    await listen(server, file);
  }
  if (!IS_WINDOWS) { try { fs.chmodSync(file, 0o600); } catch { /* ignore */ } }
  return server;
}

/** Stop listening and remove the socket file. */
export function unserve(server: net.Server | null | undefined, name: string): void {
  if (!server) return;
  const addr = (() => { try { return server.address(); } catch { return null; } })();
  try { server.close(); } catch { /* already closed */ }
  if (!IS_WINDOWS && typeof addr === 'string' && addr === socketPath(name)) {
    try { fs.unlinkSync(addr); } catch { /* gone */ }
  }
}
