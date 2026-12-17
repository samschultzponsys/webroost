/*
 * Flatpak self-update through the Flatpak portal's UpdateMonitor
 * (org.freedesktop.portal.Flatpak, flatpak 1.6+). The portal installs the
 * newer version from the remote WebRoost was installed from (the WebRoost
 * repository on GitHub Pages; the .flatpak bundles point at it), without any
 * extra sandbox permission and without a terminal.
 *
 * It refuses an update that asks for more permissions than the installed
 * version has; then the caller falls back to opening the downloaded bundle in
 * the software center (Discover / GNOME Software).
 */
// eslint-disable-next-line @typescript-eslint/no-var-requires
const dbus = require('dbus-next');

const NAME = 'org.freedesktop.portal.Flatpak';
const PATH = '/org/freedesktop/portal/Flatpak';
const MONITOR = 'org.freedesktop.portal.Flatpak.UpdateMonitor';

export type PortalResult = 'updated' | 'no-update';

/** Status codes of the UpdateMonitor's Progress signal. */
const RUNNING = 0, EMPTY = 1, DONE = 2, FAILED = 3;

const val = (v: any) => (v && typeof v === 'object' && 'value' in v ? v.value : v);

/**
 * Install the newest version of this Flatpak from its remote. Resolves
 * 'updated' or 'no-update' (the remote has nothing newer); rejects with the
 * portal's error (remote unreachable, more permissions needed, no portal…).
 */
export async function portalUpdate(onProgress?: (p: number) => void, timeoutMs = 15 * 60_000): Promise<PortalResult> {
  const bus = dbus.sessionBus();
  try {
    const portal = (await bus.getProxyObject(NAME, PATH)).getInterface(NAME);
    const monitorPath: string = await portal.CreateUpdateMonitor({});
    const monitor = (await bus.getProxyObject(NAME, monitorPath)).getInterface(MONITOR);
    return await new Promise<PortalResult>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('the Flatpak update did not finish in time')), timeoutMs);
      const finish = (fn: () => void) => { clearTimeout(timer); monitor.Close().catch(() => { /* already gone */ }); fn(); };
      monitor.on('Progress', (info: Record<string, any>) => {
        const status = Number(val(info.status) ?? RUNNING);
        const nOps = Number(val(info.n_ops) ?? 1) || 1;
        const op = Number(val(info.op) ?? 0);
        const pct = Number(val(info.progress) ?? 0);
        if (status === RUNNING) onProgress?.(Math.min(1, (op + pct / 100) / nOps));
        else if (status === DONE) finish(() => resolve('updated'));
        else if (status === EMPTY) finish(() => resolve('no-update'));
        else if (status === FAILED) {
          const msg = String(val(info.error_message) || val(info.error) || 'the Flatpak update failed');
          finish(() => reject(new Error(msg)));
        }
      });
      monitor.Update('', {}).catch((e: any) => finish(() => reject(new Error(e?.text || e?.message || String(e)))));
    });
  } finally {
    try { bus.disconnect(); } catch { /* ignore */ }
  }
}
