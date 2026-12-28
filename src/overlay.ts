/*
 * Game overlay: one hotkey (default Ctrl+Alt+Space) shows every running
 * WebRoost app over whatever is on screen, a game included, without
 * minimizing it. A grid shows each app with a live preview; picking one
 * brings up that app's own window, large and on top, with a tab strip to
 * switch between apps. The hotkey again (or "Back") puts everything back
 * the way it was and returns to the game.
 *
 * It uses the apps that are already running: each one listens on a local
 * socket (overlay-ipc.ts) and shows or hides its own window. Whichever
 * running app gets there first is the "host": it holds the hotkey and draws
 * the grid; if it quits, another app takes over within seconds.
 *
 * Off by default. While it's off, the only thing that runs is a cheap check
 * of its settings file every few seconds.
 *
 * Games: works over borderless / windowed games. A game in exclusive
 * full-screen mode minimizes when any other window comes up (Windows does
 * that); drawing inside the game itself would need injecting into it, which
 * anti-cheat systems flag, so WebRoost doesn't.
 */
import * as fs from 'fs';
import * as path from 'path';
import type { Server } from 'net';
import { app, BrowserWindow, globalShortcut, ipcMain, IpcMainEvent, nativeImage, NativeImage, screen, WebContentsView } from 'electron';
import { loadApps, resolveIconPath } from './config';
import { debug } from './log';
import { assetPath, spawnSelf } from './paths';
import { overlayHotkey, overlaySettingsFile, readOverlaySettings, request, serve, unserve } from './overlay-ipc';

export interface OverlayHooks {
  id: string;
  name: () => string;
  win: () => BrowserWindow;
  icon: () => NativeImage;
  status: () => { unread: number; call: boolean; signedOut: boolean };
  showAll: () => void;
  hideAll: () => void;
  notify: (title: string, body: string) => void;
}

export interface OverlayApp {
  id: string;
  name: string;
  running: boolean;
  icon?: string;
  thumb?: string;
  unread?: number;
  call?: boolean;
  signedOut?: boolean;
  /** Shown by the overlay right now. */
  active?: boolean;
}

export interface Tab { id: string; name: string; icon?: string; unread?: number }

const HOST = 'overlay';
const appSocket = (id: string) => `app-${id}`;

/** Wayland compositors place windows themselves: maximize instead of positioning. */
function onWayland(): boolean {
  return process.platform === 'linux' && !!process.env.WAYLAND_DISPLAY
    && app.commandLine.getSwitchValue('ozone-platform') !== 'x11';
}

/** Centered rectangle covering `share` of the work area (the overlay's app window). */
export function overlayBounds(area: { x: number; y: number; width: number; height: number }, share = 0.9) {
  const width = Math.round(area.width * share), height = Math.round(area.height * share);
  return { x: area.x + Math.round((area.width - width) / 2), y: area.y + Math.round((area.height - height) / 2), width, height };
}

/** Tab strip size for `n` tabs in a window `w` wide. */
export function barBounds(n: number, w: number, h: number) {
  const width = Math.max(260, Math.min(w - 24, 210 + n * 168));
  const height = 52;
  return { x: Math.max(0, Math.round((w - width) / 2)), y: Math.max(0, h - height - 14), width, height };
}

// ------------------------------------------------------------------ app side

/** What each running app does: report its state, and show itself in overlay mode. */
class AppSide {
  private server: Server | null = null;
  active = false;
  private prev: { visible: boolean; bounds: Electron.Rectangle; maximized: boolean } | null = null;
  private bar: WebContentsView | null = null;
  private tabs: Tab[] = [];
  private lastThumb: string | undefined;
  private listeners: [string, (...a: any[]) => void][] = [];
  private onHide = () => { if (this.active) { debug('overlay: window hidden while in overlay mode'); this.restore(false); void request(HOST, { cmd: 'left', id: this.h.id }).catch(() => {}); } };
  private onResize = () => this.placeBar();

  constructor(private h: OverlayHooks) {}

  async start() {
    this.server = await serve(appSocket(this.h.id), (m) => this.handle(m));
    const win = this.h.win();
    win.on('hide', this.onHide);
    win.on('resize', this.onResize);
  }

  stop() {
    if (this.active) this.restore(true);
    unserve(this.server, appSocket(this.h.id));
    this.server = null;
    const win = this.h.win();
    if (!win.isDestroyed()) { win.removeListener('hide', this.onHide); win.removeListener('resize', this.onResize); }
    for (const [ch, fn] of this.listeners) ipcMain.removeListener(ch, fn);
    this.listeners = [];
    if (this.bar && !win.isDestroyed()) { try { win.contentView.removeChildView(this.bar); } catch { /* gone */ } }
    try { (this.bar?.webContents as any)?.close?.(); } catch { /* gone */ }
    this.bar = null;
  }

  private async handle(m: any) {
    switch (m?.cmd) {
      case 'ping': return { ok: true };
      case 'info': return this.info(!!m.thumb);
      case 'focus': this.enter(Array.isArray(m.tabs) ? m.tabs : []); return { ok: true };
      case 'leave': await this.leave(); return { ok: true };
      default: throw new Error(`unknown command ${m?.cmd}`);
    }
  }

  private async snapshot(): Promise<string | undefined> {
    const win = this.h.win();
    if (win.isDestroyed()) return this.lastThumb;
    try {
      // stayHidden: a hidden window's page doesn't turn "visible" for this.
      // A capture can stall (a hidden window that has nothing new to draw):
      // never wait long, the last preview will do.
      const img = await Promise.race([
        win.webContents.capturePage(undefined, { stayHidden: true }),
        new Promise<null>((r) => setTimeout(() => r(null), 1200)),
      ]);
      if (img && !img.isEmpty()) {
        const w = Math.min(640, img.getSize().width);
        this.lastThumb = 'data:image/jpeg;base64,' + img.resize({ width: w, quality: 'good' }).toJPEG(72).toString('base64');
      }
    } catch (e) { debug(`overlay: snapshot failed: ${e}`); }
    return this.lastThumb;
  }

  private async info(thumb: boolean): Promise<OverlayApp> {
    const st = this.h.status();
    return {
      id: this.h.id, name: this.h.name(), running: true,
      icon: this.h.icon().resize({ width: 64, height: 64, quality: 'best' }).toDataURL(),
      thumb: thumb ? await this.snapshot() : this.lastThumb,
      unread: st.unread, call: st.call, signedOut: st.signedOut, active: this.active,
    };
  }

  /** Show this app's window large and on top, with the tab strip. */
  private enter(tabs: Tab[]) {
    const win = this.h.win();
    if (win.isDestroyed()) return;
    this.tabs = tabs;
    if (!this.active) {
      this.prev = { visible: win.isVisible() && !win.isMinimized(), bounds: win.getNormalBounds(), maximized: win.isMaximized() };
      this.active = true;
    }
    debug(`overlay: showing ${this.h.id} (was ${this.prev?.visible ? 'shown' : 'hidden'})`);
    win.setAlwaysOnTop(true, 'screen-saver');
    if (win.isMinimized()) win.restore();
    if (onWayland()) {
      win.maximize();
    } else {
      if (win.isMaximized()) win.unmaximize();
      win.setBounds(overlayBounds(screen.getDisplayNearestPoint(screen.getCursorScreenPoint()).workArea));
    }
    this.h.showAll();
    this.showBar();
  }

  /** Put the window back as it was (hidden in the tray, or where it was). */
  private async leave() {
    if (!this.active) return;
    // A fresh preview for the grid, while the window still shows the page.
    await Promise.race([this.snapshot(), new Promise((r) => setTimeout(r, 150))]);
    this.restore(true);
  }

  private restore(hide: boolean) {
    if (!this.active) return;
    this.active = false;
    const win = this.h.win();
    if (this.bar) this.bar.setVisible(false);
    if (win.isDestroyed()) return;
    win.setAlwaysOnTop(false);
    const prev = this.prev;
    this.prev = null;
    if (hide && prev && !prev.visible) this.h.hideAll();
    if (!prev) return;
    if (prev.maximized) { if (!win.isMaximized()) win.maximize(); return; }
    if (win.isMaximized()) win.unmaximize();
    if (!onWayland()) win.setBounds(prev.bounds);
    debug(`overlay: ${this.h.id} put back`);
  }

  private ensureBar(): WebContentsView {
    if (this.bar) return this.bar;
    const view = new WebContentsView({
      webPreferences: { preload: path.join(__dirname, 'preload', 'overlaybar-preload.js'), contextIsolation: true, sandbox: true, nodeIntegration: false },
    });
    view.setBackgroundColor('#00000000');
    const own = (e: IpcMainEvent) => e.sender === view.webContents;
    const on = (ch: string, fn: (e: IpcMainEvent, ...a: any[]) => void) => {
      const wrapped = (e: IpcMainEvent, ...a: any[]) => { if (own(e)) fn(e, ...a); };
      ipcMain.on(ch, wrapped);
      this.listeners.push([ch, wrapped]);
    };
    on('obar:switch', (_e, id: string) => { void request(HOST, { cmd: 'switch', to: String(id), from: this.h.id }, 20000).catch((err) => debug(`overlay: switch failed: ${err}`)); });
    on('obar:grid', () => { void request(HOST, { cmd: 'grid' }).catch((err) => debug(`overlay: grid failed: ${err}`)); });
    on('obar:close', () => { void request(HOST, { cmd: 'close' }).catch(() => { void this.leave(); }); });
    void view.webContents.loadFile(assetPath('renderer', 'overlaybar.html'));
    this.h.win().contentView.addChildView(view);
    this.bar = view;
    return view;
  }

  private placeBar() {
    if (!this.bar || !this.active) return;
    const win = this.h.win();
    if (win.isDestroyed()) return;
    const [w, h] = win.getContentSize();
    this.bar.setBounds(barBounds(this.tabs.length, w, h));
  }

  private showBar() {
    const view = this.ensureBar();
    const hotkey = overlayHotkey();
    const send = () => view.webContents.send('obar:tabs', { tabs: this.tabs, active: this.h.id, hotkey });
    if (view.webContents.isLoading()) view.webContents.once('did-finish-load', send); else send();
    this.placeBar();
    view.setVisible(true);
    // The tab strip is on top of the page: keep it the last child.
    try { this.h.win().contentView.addChildView(view); } catch { /* already there */ }
  }
}

// ---------------------------------------------------------------------- host

/** The one process that holds the hotkey and draws the grid. */
class Host {
  private server: Server | null = null;
  private hotkey: string | null = null;
  private grid: BrowserWindow | null = null;
  private mode: 'off' | 'grid' | 'app' = 'off';
  private current: string | null = null;
  private busy = false;
  private refreshTimer: NodeJS.Timeout | null = null;
  private refreshing = false;
  private listeners: [string, (...a: any[]) => void][] = [];
  private warned = new Set<string>();

  constructor(private h: OverlayHooks) {}

  async start(): Promise<boolean> {
    this.server = await serve(HOST, (m) => this.handle(m), true);
    if (!this.server) return false;
    debug(`overlay: ${this.h.id} is the overlay host`);
    this.registerHotkey();
    return true;
  }

  stop() {
    void this.closeAll();
    this.unregisterHotkey();
    unserve(this.server, HOST);
    this.server = null;
    for (const [ch, fn] of this.listeners) ipcMain.removeListener(ch, fn);
    this.listeners = [];
    if (this.grid && !this.grid.isDestroyed()) this.grid.destroy();
    this.grid = null;
  }

  registerHotkey() {
    const want = overlayHotkey();
    if (want === this.hotkey) return;
    this.unregisterHotkey();
    let ok = false;
    try { ok = globalShortcut.register(want, () => { debug(`overlay hotkey ${want}`); void this.toggle(); }); } catch (e) { debug(`overlay hotkey ${want}: ${e}`); }
    if (ok) { this.hotkey = want; debug(`overlay hotkey ${want} registered`); return; }
    debug(`overlay hotkey ${want} could not be registered`);
    if (!this.warned.has(want)) {
      this.warned.add(want);
      this.h.notify(`Game overlay: ${want} isn't available`,
        'Another program already uses this shortcut. Pick a different one in the manager (Overlay…).');
    }
  }

  private unregisterHotkey() {
    if (!this.hotkey) return;
    try { globalShortcut.unregister(this.hotkey); } catch { /* ignore */ }
    this.hotkey = null;
  }

  private async handle(m: any) {
    switch (m?.cmd) {
      case 'ping': return { ok: true, host: this.h.id, mode: this.mode, current: this.current };
      case 'toggle': await this.toggle(); return { ok: true, mode: this.mode };
      case 'grid': await this.showGrid(); return { ok: true };
      case 'close': await this.closeAll(); return { ok: true };
      case 'switch': await this.focusApp(String(m.to)); return { ok: true };
      case 'left':
        if (this.current === m.id) { this.current = null; if (this.mode === 'app') this.mode = 'off'; }
        return { ok: true };
      default: throw new Error(`unknown command ${m?.cmd}`);
    }
  }

  async toggle() {
    // The app on screen may have quit since: then this press opens the grid.
    if (this.mode === 'app' && this.current
      && !(await request(appSocket(this.current), { cmd: 'ping' }, 600).then(() => true, () => false))) {
      this.mode = 'off';
      this.current = null;
    }
    if (this.mode === 'off') await this.showGrid();
    else await this.closeAll();
  }

  /** Every configured app; running ones report their state (and a preview with `thumbs`). */
  private async apps(thumbs: boolean): Promise<OverlayApp[]> {
    let list: { id: string; name: string }[] = [];
    try { list = loadApps(); } catch { /* bad config */ }
    return Promise.all(list.map(async (a) => {
      try {
        const r: OverlayApp = await request(appSocket(a.id), { cmd: 'info', thumb: thumbs }, thumbs ? 2500 : 1200);
        return { ...r, running: true };
      } catch {
        let icon: string | undefined;
        try {
          const p = resolveIconPath(a as any) ?? assetPath('assets', 'icons', '256x256.png');
          const img = nativeImage.createFromPath(p);
          if (!img.isEmpty()) icon = img.resize({ width: 64, height: 64, quality: 'best' }).toDataURL();
        } catch { /* no icon */ }
        return { id: a.id, name: a.name, running: false, icon };
      }
    }));
  }

  private ensureGrid(): BrowserWindow {
    if (this.grid && !this.grid.isDestroyed()) return this.grid;
    const win = new BrowserWindow({
      show: false, frame: false, transparent: true, backgroundColor: '#00000000',
      skipTaskbar: true, alwaysOnTop: true, resizable: false, minimizable: false, maximizable: false,
      fullscreenable: true, hasShadow: false, title: 'WebRoost overlay',
      webPreferences: { preload: path.join(__dirname, 'preload', 'overlay-preload.js'), contextIsolation: true, sandbox: true, nodeIntegration: false },
    });
    win.setAlwaysOnTop(true, 'screen-saver');
    win.setMenuBarVisibility(false);
    const own = (e: IpcMainEvent) => e.sender === win.webContents;
    const on = (ch: string, fn: (e: IpcMainEvent, ...a: any[]) => void) => {
      const wrapped = (e: IpcMainEvent, ...a: any[]) => { if (own(e)) fn(e, ...a); };
      ipcMain.on(ch, wrapped);
      this.listeners.push([ch, wrapped]);
    };
    on('ov:open', (_e, id: string) => { void this.focusApp(String(id)); });
    on('ov:close', () => { void this.closeAll(); });
    // Alt+Tab (or a click on another program) closes the grid.
    win.on('blur', () => { if (this.mode === 'grid' && !this.busy) void this.closeAll(); });
    win.on('closed', () => { this.grid = null; });
    void win.loadFile(assetPath('renderer', 'overlay.html'));
    this.grid = win;
    return win;
  }

  private sendApps(list: OverlayApp[]) {
    const g = this.grid;
    if (!g || g.isDestroyed()) return;
    const send = () => g.webContents.send('ov:apps', { apps: list, hotkey: overlayHotkey() });
    if (g.webContents.isLoading()) g.webContents.once('did-finish-load', send); else send();
  }

  async showGrid() {
    if (this.busy) return;
    this.busy = true;
    try {
      const g = this.ensureGrid();
      const display = screen.getDisplayNearestPoint(screen.getCursorScreenPoint());
      if (onWayland()) g.setFullScreen(true);
      else g.setBounds(display.bounds);
      // Show at once with what we know, then fill in the previews.
      this.sendApps(await this.apps(false));
      g.show();
      g.focus();
      const was = this.current;
      this.mode = 'grid';
      this.current = null;
      if (was) await request(appSocket(was), { cmd: 'leave' }).catch(() => {});
      // Previews fill in afterwards (and refresh while the grid is open).
      const refresh = async () => {
        if (this.mode !== 'grid' || this.refreshing) return;
        this.refreshing = true;
        try { const l = await this.apps(true); if (this.mode === 'grid') this.sendApps(l); } finally { this.refreshing = false; }
      };
      void refresh();
      if (this.refreshTimer) clearInterval(this.refreshTimer);
      this.refreshTimer = setInterval(() => { void refresh(); }, 4000);
    } finally { this.busy = false; }
  }

  private hideGrid() {
    if (this.refreshTimer) { clearInterval(this.refreshTimer); this.refreshTimer = null; }
    const g = this.grid;
    if (!g || g.isDestroyed() || !g.isVisible()) return;
    if (g.isFullScreen()) g.setFullScreen(false);
    g.hide();
  }

  /** Bring up app `id` large with the tab strip (starting it first if it isn't running). */
  async focusApp(id: string) {
    if (this.busy) return;
    this.busy = true;
    try {
      let list = await this.apps(false);
      let target = list.find((a) => a.id === id);
      if (!target) return;
      if (!target.running) {
        debug(`overlay: starting ${id}`);
        const err = await spawnSelf(['--app', id, '--hidden']);
        if (err) { this.h.notify('Game overlay', `Could not start ${target.name}: ${err}`); return; }
        for (let i = 0; i < 40; i++) {
          await new Promise((r) => setTimeout(r, 500));
          if (await request(appSocket(id), { cmd: 'ping' }, 500).then(() => true, () => false)) break;
        }
        list = await this.apps(false);
        target = list.find((a) => a.id === id);
        if (!target?.running) { this.h.notify('Game overlay', `${target?.name ?? id} didn't start in time. Try again in a moment.`); return; }
      }
      const tabs: Tab[] = list.filter((a) => a.running).map((a) => ({ id: a.id, name: a.name, icon: a.icon, unread: a.unread }));
      // Show the new window first, then hide what was in front: Windows then
      // hands the keyboard to the new window instead of back to the game.
      await request(appSocket(id), { cmd: 'focus', tabs }, 4000);
      const was = this.current;
      this.mode = 'app';
      this.current = id;
      this.hideGrid();
      if (was && was !== id) await request(appSocket(was), { cmd: 'leave' }).catch(() => {});
    } catch (e) {
      debug(`overlay: could not show ${id}: ${e}`);
    } finally { this.busy = false; }
  }

  async closeAll() {
    const was = this.current;
    this.mode = 'off';
    this.current = null;
    this.hideGrid();
    if (was) await request(appSocket(was), { cmd: 'leave' }).catch(() => {});
  }
}

// ------------------------------------------------------------------ wiring

/** Runs in every app process: follows the settings, and takes over as host when there is none. */
export class Overlay {
  private side: AppSide | null = null;
  private host: Host | null = null;
  private retry: NodeJS.Timeout | null = null;
  private enabled = false;
  private hotkey = '';

  constructor(private h: OverlayHooks) {}

  /** True while this app's window is shown by the overlay (its size isn't saved then). */
  get active(): boolean { return !!this.side?.active; }

  start() {
    void this.apply();
    fs.watchFile(overlaySettingsFile(), { interval: 3000 }, () => { void this.apply(); });
    app.on('will-quit', () => this.stopAll());
  }

  private async apply() {
    const s = readOverlaySettings();
    const enabled = !!s.enabled;
    const hotkey = overlayHotkey(s);
    if (enabled === this.enabled && hotkey === this.hotkey) return;
    this.hotkey = hotkey;
    if (!enabled) { if (this.enabled) debug('overlay: turned off'); this.enabled = false; this.stopAll(); return; }
    if (this.enabled) { this.host?.registerHotkey(); return; }
    this.enabled = true;
    debug('overlay: turned on');
    try {
      this.side = new AppSide(this.h);
      await this.side.start();
    } catch (e) {
      console.warn('[webroost] overlay: could not listen for the overlay', e);
      this.side = null;
      return;
    }
    await this.tryHost();
    this.retry = setInterval(() => { if (!this.host) void this.tryHost(); }, 10000);
  }

  private async tryHost() {
    if (this.host || !this.enabled) return;
    const host = new Host(this.h);
    try { if (await host.start()) this.host = host; } catch (e) { debug(`overlay: host start failed: ${e}`); }
  }

  private stopAll() {
    if (this.retry) { clearInterval(this.retry); this.retry = null; }
    try { this.host?.stop(); } catch { /* ignore */ }
    this.host = null;
    try { this.side?.stop(); } catch { /* ignore */ }
    this.side = null;
  }
}

/** Toggle the overlay from the command line (`webroost --overlay`) or the manager's Test button. */
export function toggleOverlay(): Promise<{ ok: boolean; mode?: string }> {
  return request(HOST, { cmd: 'toggle' }, 5000);
}
