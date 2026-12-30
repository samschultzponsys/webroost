import * as fs from 'fs';
import { debug, recentLog } from './log';
import * as path from 'path';
import { execFile } from 'child_process';
import {
  app, BrowserWindow, clipboard, ipcMain, desktopCapturer, globalShortcut, Menu, MenuItemConstructorOptions, NativeImage, nativeTheme,
  Notification, powerMonitor, screen, session as electronSession, Session, shell, Tray, WebContents,
} from 'electron';
import { HidFilter, ResolvedApp, getApp, loadApps, upsertApp } from './config';
import { CallAction, callButtonScript, dialScript, findCallLink, isIncomingCall, numberFromLink, selectorScript } from './calls';
import { CallPopup } from './callpopup';
import { FindBar } from './findbar';
import { Overlay } from './overlay';
import { inQuietHours } from './quiet';
import { isSignInPage, SIGNIN_PROBE } from './signin';
import { scheduleBackups } from './backup';
import { NotifyOptions } from './notifications';
import { badgeIcon, overlayBadge, parseUnread } from './badge';
import { defaultIcon, imageFromBuffer, imageHasTransparency, loadIconFile, styleIcon } from './icons';
import { desktopId, installApp, isInstalled } from './desktop';
import { NotificationBridge } from './notifications';
import { isSafeExternal, looksLikeAuth, OriginMatcher } from './origins';
import { assetPath, IS_WINDOWS, CONFIG_FILE, ensureDir, ICON_DIR, IN_FLATPAK, readVersionMarker, releaseVersion, spawnSelf } from './paths';
import { MemorySample, StateStore } from './state';
import { onKdeWayland, syncKwinScript } from './kwin';
import {
  autoInstallEnabled, backgroundCheck, claimAutoInstall, installUpdate, isNewer, UpdateInfo, updatesSilently,
} from './updater';

/** Permissions granted to allowed origins unless the config adds more. */
const BASE_PERMISSIONS = [
  'media',                      // microphone + camera
  'notifications',
  'clipboard-read',
  'clipboard-sanitized-write',
  'speaker-selection',          // choose the headset as audio output (setSinkId)
  'fullscreen',
  'hid',                        // WebHID permission checks; device grants are filtered below
];

/**
 * Present a plain Chrome user agent. Electron inserts "<AppName>/<version>"
 * and "Electron/<version>", which makes some sites (Microsoft, Google sign-in,
 * WebRTC softphones) treat us as an unsupported browser.
 */

type UnreadSource = 'folder' | 'badge' | 'title' | 'rows';

/**
 * Runs in the page. Returns the Inbox unread count from the folder list
 * (-1 if there is no Inbox entry), the number of unread rows at the top of the
 * inbox message list (-1 when not looking at the inbox, or scrolled down), and
 * a few labels for diagnostics. Message subjects are not included.
 */
export const UNREAD_PROBE = `(() => {
  const probe = { folderLabels: [], rowCount: 0, unreadRows: -1, path: location.pathname };
  let folder = -1;
  const isInbox = (t) => /^\\s*inbox\\b/i.test(t);
  for (const e of document.querySelectorAll('[role=treeitem], [role=tree] [title], nav [aria-label], [data-folder-name]')) {
    const label = ((e.getAttribute('aria-label') || '') + ' ' + (e.getAttribute('title') || '') + ' ' + (e.getAttribute('data-folder-name') || '')).trim();
    const lines = (e.innerText || '').split('\\n').map((x) => x.trim()).filter(Boolean);
    const text = label || lines.join(' ');
    if (!/inbox/i.test(text) || text.length > 120) continue;
    if (probe.folderLabels.length < 8) probe.folderLabels.push(label + ' | ' + lines.slice(0, 3).join(' / '));
    let n = -1;
    // Numbers may have separators: "Inbox - 105,093 items (4,270 unread)".
    const m = /\\binbox\\b.{0,60}?(\\d[\\d,.\\u00a0\\u202f\\u2009]*)\\s*(?:unread|new)/i.exec(label)
      || /(\\d[\\d,.\\u00a0\\u202f\\u2009]*)\\s*(?:unread|new)\\b[^\\d]{0,40}?\\binbox\\b/i.exec(label);
    if (m) n = Number(m[1].replace(/\\D/g, ''));
    else if (lines.length && isInbox(lines[0])) {
      const num = lines.slice(1).find((x) => /^\\d+$/.test(x));
      n = num ? Number(num) : 0;
    } else if (isInbox(label) && /^\\s*inbox\\s*$/i.test(label.split(',')[0]) && !/\\d/.test(label)) n = 0;
    if (n >= 0) folder = Math.max(folder, n);
  }
  let rows = -1;
  const inInbox = /^\\/mail(\\/\\d+)?\\/?(inbox(\\/.*)?)?$/i.test(location.pathname);
  const list = document.querySelectorAll('[role=listbox] [role=option], [role=grid] [role=row]');
  probe.rowCount = list.length;
  if (inInbox && list.length) {
    let scroller = list[0].parentElement;
    while (scroller && scroller.scrollHeight <= scroller.clientHeight + 4) scroller = scroller.parentElement;
    if (!scroller || scroller.scrollTop < 40) {
      rows = 0;
      for (const r of list) if (/^\\s*unread\\b/i.test(r.getAttribute('aria-label') || '') || r.getAttribute('aria-label')?.toLowerCase().includes(' unread ')) rows++;
    }
  }
  probe.unreadRows = rows;
  return { folder, rows, probe };
})()`;

/** Message rows in a mail list (Outlook and similar). */
const MESSAGE_ROWS = `'[role=listbox] [role=option], [role=grid] [role=row], [role=option], [role=listitem], [role=article]'`;

/**
 * Page function: the pieces of a message row (sender, subject, preview, at
 * most 4), the same for a popup and for finding that row again later.
 */
const ROW_PARTS = `(r) => {
  const TIME = /^(\\d{1,2}[:.]\\d{2}\\s*(am|pm)?|yesterday|today|(mon|tue|wed|thu|fri|sat|sun)[a-z]*\\.?(\\s+\\d{1,2}[:.]\\d{2}\\s*(am|pm)?)?|\\d{1,2}\\/\\d{1,2}(\\/\\d{2,4})?)$/i;
  const TIME_IN = /\\s+\\d{1,2}[:.]\\d{2}\\s*(?:am|pm)?\\s+/i;
  // Each piece (sender, subject, time, preview) is its own element even
  // when the row's text is one line: read the innermost elements in order.
  const parts = [];
  for (const e of r.querySelectorAll('*')) {
    if (e.childElementCount || e.closest('[aria-hidden=true]') || /^(button|svg|path|i)$/i.test(e.tagName)) continue;
    const t = (e.textContent || '').replace(/\\s+/g, ' ').trim();
    if (t.length < 2 || TIME.test(t) || parts[parts.length - 1] === t) continue;
    parts.push(t);
  }
  if (parts.length >= 2) return parts.slice(0, 4);
  // Fallback: the row's text, split around the time.
  const text = (r.innerText || '').split('\\n').map((x) => x.trim()).filter((x) => x && !TIME.test(x));
  if (text.length === 1) return text[0].split(TIME_IN).filter(Boolean).slice(0, 4);
  if (text.length) return text.slice(0, 4);
  const al = (r.getAttribute('aria-label') || '').replace(/^\\s*unread[,\\s]*/i, '').trim();
  return al ? [al] : [];
}`;

/** Runs in the page: sender/subject/preview of the first unread message row. */
export const TOP_UNREAD = `(() => {
  const partsOf = ${ROW_PARTS};
  for (const r of document.querySelectorAll(${MESSAGE_ROWS})) {
    if (!/\\bunread\\b/.test((r.getAttribute('aria-label') || '').toLowerCase())) continue;
    const p = partsOf(r);
    if (p.length) return p;
  }
  return [];
})()`;

/**
 * Runs in the page: where the message row a popup was about is, as "row:x,y"
 * for a real click (which opens it), or "none" if it isn't in the list.
 */
export function openMessageScript(lines: string[]): string {
  return `(() => {
  const partsOf = ${ROW_PARTS};
  const want = ${JSON.stringify(lines.join('|'))};
  for (const r of document.querySelectorAll(${MESSAGE_ROWS})) {
    if (partsOf(r).join('|') !== want) continue;
    r.scrollIntoView({ block: 'center' });
    const b = r.getBoundingClientRect();
    if (b.width > 0 && b.height > 0) return 'row:' + Math.round(b.left + Math.min(b.width / 2, 160)) + ',' + Math.round(b.top + b.height / 2);
  }
  return 'none';
})()`;
}

function gdbus(args: string[]): Promise<string> {
  return new Promise((resolve) => {
    execFile('gdbus', ['call', '--session', '--dest', 'org.freedesktop.Notifications',
      '--object-path', '/org/freedesktop/Notifications', ...args], { timeout: 4000 },
    (err, stdout, stderr) => resolve(err ? `error: ${(stderr || err.message).trim()}` : stdout.trim()));
  });
}

/**
 * For diagnostics: which notification server answers and whether it is in
 * Do Not Disturb ("Inhibited").
 */
async function notificationServerReport(): Promise<string[]> {
  const info = await gdbus(['--method', 'org.freedesktop.Notifications.GetServerInformation']);
  const inhibited = await gdbus(['--method', 'org.freedesktop.DBus.Properties.Get', 'org.freedesktop.Notifications', 'Inhibited']);
  return [
    `notification server: ${info}`,
    `do not disturb (Inhibited): ${inhibited}`,
  ];
}

/**
 * Google refuses sign-in from Chromium-based embedded browsers ("This browser
 * or app may not be secure"). On Google's account pages WebRoost presents
 * itself as a current Firefox, as other web-app wrappers do; everywhere else
 * nothing changes.
 */
export const GOOGLE_SIGNIN_HOSTS = /^(accounts\.google\.com|accounts\.youtube\.com|accounts\.google\.[a-z.]+)$/i;
export function firefoxUserAgent(now = Date.now()): string {
  // Firefox 140 shipped on 2025-06-24 and a new version follows every 4 weeks.
  const v = 140 + Math.max(0, Math.floor((now - Date.UTC(2025, 5, 24)) / (28 * 86_400_000)));
  return `Mozilla/5.0 (X11; Linux x86_64; rv:${v}.0) Gecko/20100101 Firefox/${v}.0`;
}
const isGoogleSignIn = (url: string) => { try { return GOOGLE_SIGNIN_HOSTS.test(new URL(url).hostname); } catch { return false; } };

export function cleanUserAgent(ua: string): string {
  return ua
    .replace(/\(KHTML, like Gecko\)\s+(?:\S+\/\S+\s+)*?(Chrome\/)/, '(KHTML, like Gecko) $1')
    .replace(/\sElectron\/\S+/g, '');
}

/** A real mouse click at "button:x,y" (from a page script), scaled by the zoom. False if there is nothing to click. */
function clickAt(wc: WebContents, result: string): boolean {
  const at = /^(?:button|row):(-?\d+),(-?\d+)$/.exec(result);
  if (!at || wc.isDestroyed()) return false;
  const z = wc.getZoomFactor();
  const x = Math.round(Number(at[1]) * z), y = Math.round(Number(at[2]) * z);
  wc.sendInputEvent({ type: 'mouseMove', x, y });
  wc.sendInputEvent({ type: 'mouseDown', x, y, button: 'left', clickCount: 1 });
  wc.sendInputEvent({ type: 'mouseUp', x, y, button: 'left', clickCount: 1 });
  return true;
}

function hidMatches(filters: HidFilter[], d: { vendorId: number; productId: number }): boolean {
  return filters.some((f) => f.vendorId === d.vendorId && (f.productId == null || f.productId === d.productId));
}

export class AppRuntime {
  private cfg: ResolvedApp;
  private matcher: OriginMatcher;
  private state: StateStore;
  private ses: Session;
  private win!: BrowserWindow;
  private tray: Tray | null = null;
  private children = new Set<BrowserWindow>();
  private baseIcon: NativeImage = defaultIcon();
  private unread = 0;
  private quitting = false;
  private shownAt = 0;
  private update: UpdateInfo | null = null;
  private notifications: NotificationBridge;
  private preload = path.join(__dirname, 'preload', 'app-preload.js');

  constructor(cfg: ResolvedApp, private startHidden: boolean, private pendingCall: string | null = null) {
    this.cfg = cfg;
    this.matcher = new OriginMatcher(cfg.allowed_origins);
    this.state = new StateStore(cfg.id);
    this.ses = electronSession.fromPartition(`persist:${cfg.id}`);
    this.notifications = new NotificationBridge({
      session: this.ses,
      appIcon: () => this.baseIcon,
      // Quiet hours count as muted: no popups, the badge keeps counting.
      isMuted: () => !!this.state.data.muted || inQuietHours(this.cfg),
      urgent: !!cfg.urgent_notifications,
      raiseOnNotification: !!cfg.raise_on_notification,
      isAllowed: (u) => this.matcher.matches(u),
      activate: () => this.showAll(),
      appName: cfg.name,
      desktopEntry: desktopId(cfg.id),
      siteNotification: (o, key) => this.onSiteNotification(o, key),
      siteNotificationClosed: (key) => { if (key === this.callKey) { debug('call notification closed by the site'); this.endCall(); } },
    });
    this.callPopup = new CallPopup((a) => { if (a === 'open') this.showAll(); else void this.pressCallButton(a); });
  }

  async start(): Promise<void> {
    this.baseIcon = styleIcon(await loadIconFile(this.cfg.iconPath), this.cfg);
    // No application menu: its default accelerators (Ctrl+W, Ctrl+Q…) would
    // close or quit the app. Editing shortcuts keep working without it.
    Menu.setApplicationMenu(null);
    this.setupSession();
    this.createWindow();
    this.createTray();
    this.setupLifecycle();
    this.scheduleUpdateChecks();
    this.watchMemory();
    this.watchSessionCookies();
    this.watchGpuUnderX11();
    this.watchForNewVersion();
    this.watchUnreadInPage();
    this.applyColorScheme();
    this.registerHotkey();
    this.startOverlay();
    this.watchSignIn();
    scheduleBackups((m) => debug(m));
    app.on('will-quit', () => globalShortcut.unregisterAll());
    ipcMain.on('wt:badge', (_e, count: number) => this.onAppBadge(Number(count)));
    ipcMain.on('wt:visibility', (e, state: string) => {
      if (e.sender === this.win.webContents) {
        debug(`page visibility: ${state} (window visible=${this.win.isVisible()} minimized=${this.win.isMinimized()} focused=${this.win.isFocused()})`);
      }
      // Elsewhere than KDE (where a KWin script handles minimize-to-tray), a
      // page that turns hidden while its window is shown, has lost focus and
      // isn't just navigating means the compositor minimized the window.
      if (state === 'hidden' && e.sender === this.win.webContents && this.cfg.minimize_to_tray && !this.kwinMinimize && !IS_WINDOWS
        && this.win.isVisible() && Date.now() - this.shownAt > 1000) {
        setTimeout(async () => {
          if (this.win.isDestroyed() || !this.win.isVisible() || this.win.isFocused() || this.win.webContents.isLoading()) return;
          let still = false;
          try { still = await this.win.webContents.executeJavaScript('document.visibilityState', true) === 'hidden'; } catch { /* navigating */ }
          if (!still) return;
          debug('page hidden while window shown and unfocused: treating as minimize');
          this.hideAll();
        }, 400);
      }
    });
    this.watchConfig();
    void syncKwinScript().then((ok) => { this.kwinMinimize = ok && !!this.cfg.minimize_to_tray; });
    debug(`WebRoost ${releaseVersion()} running ${this.cfg.id} on ${app.commandLine.getSwitchValue('ozone-platform') || 'auto'} display${this.state.data.xwaylandBroken ? ' (XWayland disabled after GPU crashes)' : ''}${app.isHardwareAccelerationEnabled() ? '' : ' (software drawing)'}: notify_on_unread=${!!this.cfg.notify_on_unread} minimize_to_tray=${!!this.cfg.minimize_to_tray} urgent=${!!this.cfg.urgent_notifications} session=${process.env.XDG_SESSION_TYPE ?? '?'}`);
    this.ses.serviceWorkers.on('running-status-changed', ({ versionId, runningStatus }) => {
      if (runningStatus !== 'running') return;
      const sw = this.ses.serviceWorkers.getWorkerFromVersionID(versionId);
      if (sw && !this.badgeWorkers.has(versionId)) {
        this.badgeWorkers.add(versionId);
        sw.ipc.on('wt:badge', (_e, count: number) => this.onAppBadge(Number(count)));
      }
    });
    if (this.pendingCall) {
      const link = this.pendingCall;
      this.pendingCall = null;
      this.win.webContents.once('did-finish-load', () => setTimeout(() => void this.dial(link), 1500));
    }
  }

  private startOverlay() {
    try {
      this.overlay = new Overlay({
        id: this.cfg.id,
        name: () => this.cfg.name,
        win: () => this.win,
        icon: () => this.baseIcon,
        status: () => ({ unread: this.unread, call: !!this.callKey, signedOut: !!this.signInSince }),
        showAll: () => this.showAll(),
        hideAll: () => this.hideAll(),
        notify: (title, body) => this.notifications.notify(title, body),
      });
      this.overlay.start();
    } catch (e) {
      console.warn('[webroost] game overlay unavailable', e);
      this.overlay = null;
    }
  }

  // ------------------------------------------------------------ click-to-call
  private dialing = false;

  /** Type the number from a tel:/callto:/sip: link into the softphone and press call. */
  async dial(link: string, dry = false) {
    const num = numberFromLink(link);
    if (!num) return;
    this.showAll();
    if (this.dialing) return;
    this.dialing = true;
    const wc = this.win.webContents;
    try {
      debug(`dialing ${num} (from ${link})`);
      const sel = { input: this.cfg.dial_input, button: this.cfg.dial_button, open: this.cfg.dial_open, dry };
      const result: string = await wc.executeJavaScript(dialScript(num, sel), true);
      debug(`dial result: ${result}`);
      if (dry) {
        this.notifications.notify(`${this.cfg.name}: click-to-call test`, result === 'no-input'
          ? 'No number field found. Right-click the dialpad field and choose "Use for click-to-call: number field".'
          : result === 'dry-button' ? 'Number field found and filled; the call button is outlined in red. Nothing was dialed.'
            : 'Number field found and filled, but no call button: Enter will be pressed instead. Right-click the call button and choose "Call button" to set it.');
        return;
      }
      if (clickAt(wc, result)) {
        // Clicked the call button with a real mouse click.
      } else if (result === 'no-button') {
        // Press a real Enter in the number field (some dialpads only call on Enter).
        wc.sendInputEvent({ type: 'keyDown', keyCode: 'Return' });
        wc.sendInputEvent({ type: 'char', keyCode: '\r' });
        wc.sendInputEvent({ type: 'keyUp', keyCode: 'Return' });
      } else if (result === 'no-input') {
        clipboard.writeText(num);
        this.notifications.notify(`${this.cfg.name}: couldn't find the dialpad`,
          `${num} is on the clipboard. Right-click the number field in ${this.cfg.name} and choose "Use for click-to-call: number field" so it dials directly next time.`);
      }
    } catch (e) {
      clipboard.writeText(num);
      console.warn(`[webroost:${this.cfg.id}] dial failed`, e);
    } finally {
      this.dialing = false;
    }
  }

  /** Remember a selector picked with the right-click menu (click-to-call, incoming calls). */
  private async learnSelector(wc: WebContents, x: number, y: number,
    key: 'dial_input' | 'dial_button' | 'dial_open' | 'answer_button' | 'decline_button') {
    const kind = key === 'dial_input' ? 'input' : key === 'dial_open' ? 'open' : 'button';
    try {
      const selector: string | null = await wc.executeJavaScript(selectorScript(x, y, kind), true);
      if (!selector) return;
      const current = loadApps().find((a) => a.id === this.cfg.id);
      if (!current) return;
      upsertApp({ ...current, [key]: selector });
      (this.cfg as any)[key] = selector;
      const what = {
        dial_input: 'click-to-call number field', dial_button: 'click-to-call button', dial_open: 'click-to-call dialpad tab',
        answer_button: 'Answer button', decline_button: 'Decline button',
      }[key];
      this.notifications.notify(`${this.cfg.name}: ${what} saved`, selector, undefined, true);
    } catch (e) {
      console.warn('[webroost] could not save selector', e);
    }
  }

  // ------------------------------------------------------------ incoming calls
  private callPopup: CallPopup;
  /** The site notification of the call that is ringing now. */
  private callKey: string | null = null;
  /** Game overlay (off unless turned on in the manager). */
  private overlay: Overlay | null = null;

  private onSiteNotification(o: NotifyOptions, key: string) {
    if (!this.cfg.call_popup) return;
    if (isIncomingCall(o.title, o.body)) {
      debug(`incoming call: ${o.title}`);
      this.callKey = key;
      this.showAll();
      this.callPopup.show({ app: this.cfg.name, title: o.title, body: o.body, icon: this.baseIcon });
    } else if (this.callKey && /missed|ended|hung up|answered|connected/i.test(`${o.title} ${o.body}`)) {
      this.endCall();
    }
  }

  private endCall() {
    this.callKey = null;
    this.callPopup.close();
  }

  /** Answer / Decline from the call popup: press the softphone's own button. */
  private async pressCallButton(action: CallAction) {
    this.callKey = null;
    this.showAll();
    await new Promise((r) => setTimeout(r, 250));
    const wc = this.win.webContents;
    const selector = action === 'answer' ? this.cfg.answer_button : this.cfg.decline_button;
    let result = 'none';
    try { result = await wc.executeJavaScript(callButtonScript(action, selector), true); } catch { /* page busy */ }
    debug(`call ${action}: ${result}`);
    if (!clickAt(wc, result)) {
      const label = action === 'answer' ? 'Answer' : 'Decline';
      this.notifications.notify(`${this.cfg.name}: couldn't find the ${label} button`,
        `Press it in the window. To make the popup work next time, right-click the ${label} button while a call rings and choose "Incoming calls" > "${label} button".`,
        undefined, true);
    }
  }

  // ------------------------------------------------------- signed out
  /** When the app landed on a sign-in page (0 = signed in), and whether we told you. */
  private signInSince = 0;
  private signInNotified = false;

  /** Signed out (single sign-on expired)? Say so, instead of quietly missing mail and calls. */
  private watchSignIn() {
    const check = async () => {
      if (this.quitting || this.win.isDestroyed()) return;
      const wc = this.win.webContents;
      const url = wc.getURL();
      if (!url || wc.isLoading()) return;
      let form = false;
      if (this.matcher.matches(url)) {
        try { form = !!(await wc.executeJavaScript(SIGNIN_PROBE, true)); } catch { return; }
      }
      const signIn = isSignInPage(url, this.matcher, form);
      if (!signIn) {
        if (this.signInSince) {
          debug('signed in again');
          this.signInSince = 0;
          this.signInNotified = false;
          this.setUnread(this.unread, true);
          this.refreshMenu();
        }
        return;
      }
      const now = Date.now();
      if (!this.signInSince) {
        this.signInSince = now;
        debug(`on a sign-in page: ${new URL(url).origin}${new URL(url).pathname}`);
        this.setUnread(this.unread, true);
        this.refreshMenu();
      }
      // Give sign-in redirects and your own typing time; don't tell you about a
      // window you're looking at.
      const looking = this.win.isVisible() && this.win.isFocused();
      if (this.signInNotified || looking || this.cfg.ignore_sign_out || now - this.signInSince < 45_000) return;
      if (this.state.data.muted || inQuietHours(this.cfg)) return; // tell you once they're over
      this.signInNotified = true;
      console.warn(`[webroost:${this.cfg.id}] signed out: notifying`);
      this.notifications.notify(`${this.cfg.name} needs you to sign in again`,
        'You were signed out, so notifications and calls may not come through. Click to open it and sign in.',
        () => this.showAll(), true);
    };
    setInterval(() => void check(), 15_000);
    this.win.webContents.on('did-navigate', () => setTimeout(() => void check(), 3000));
  }

  private signedOut(): boolean { return !!this.signInSince && Date.now() - this.signInSince >= 45_000; }

  // ------------------------------------------------------ global hotkey
  private hotkey: string | null = null;
  private hotkeyStatus = 'none';

  /** Show or hide the app from anywhere (on Wayland through the desktop's global shortcuts portal). */
  private registerHotkey() {
    const want = this.cfg.hotkey?.trim() || null;
    if (want === this.hotkey) return;
    if (this.hotkey) { try { globalShortcut.unregister(this.hotkey); } catch { /* not registered */ } }
    this.hotkey = want;
    if (!want) { this.hotkeyStatus = 'none'; return; }
    let ok = false;
    try { ok = globalShortcut.register(want, () => { debug(`hotkey ${want}`); this.toggle(); }); } catch (e) { debug(`hotkey ${want}: ${e}`); }
    this.hotkeyStatus = ok ? `${want} registered` : `${want} could not be registered (in use by another app?)`;
    debug(`hotkey: ${this.hotkeyStatus}`);
    if (!ok && this.state.data.hotkeyWarned !== want) {
      this.state.update({ hotkeyWarned: want });
      this.notifications.notify(`${this.cfg.name}: shortcut ${want} isn't available`,
        'Another app may already use it. Pick a different one in the app\'s settings.', undefined, true);
    }
  }

  // --------------------------------------------- page look: theme and CSS
  private applyColorScheme() {
    nativeTheme.themeSource = this.cfg.color_scheme ?? 'system';
  }

  private cssKeys = new Map<WebContents, string>();

  /** Add the app's custom CSS to a page (only pages on the app's own sites). */
  private async applyCss(wc: WebContents) {
    if (wc.isDestroyed()) return;
    const old = this.cssKeys.get(wc);
    if (old) { this.cssKeys.delete(wc); try { await wc.removeInsertedCSS(old); } catch { /* page gone */ } }
    const css = this.cfg.custom_css?.trim();
    if (!css || !this.matcher.matches(wc.getURL())) return;
    try { this.cssKeys.set(wc, await wc.insertCSS(css, { cssOrigin: 'user' })); } catch (e) { debug(`custom CSS: ${e}`); }
  }

  private findBars = new WeakMap<BrowserWindow, FindBar>();

  private findBar(win: BrowserWindow, wc: WebContents): FindBar {
    let bar = this.findBars.get(win);
    if (!bar) { bar = new FindBar(win, wc); this.findBars.set(win, bar); }
    return bar;
  }

  // ------------------------------------------------------------ memory limit
  private lastAudible = 0;
  private lastInput = 0;
  private reloadedForMemoryAt = 0;

  /** Sum of all this app's processes (browser, GPU, utility, renderers), in MB. */
  /**
   * Memory of all this app's processes. Uses PSS from /proc (shared pages
   * split between the processes sharing them), so totals don't count the
   * shared Chromium libraries several times; falls back to the working set.
   */
  private memorySample(): MemorySample {
    let pss = 0, rss = 0, core = 0, pages = 0, total = 0;
    const processes: MemorySample['processes'] = [];
    for (const m of app.getAppMetrics()) {
      let kb = 0;
      try {
        // Sandboxed children may live in another PID namespace (Flatpak):
        // only trust /proc when that PID really is one of our processes.
        const cmd = fs.readFileSync(`/proc/${m.pid}/cmdline`, 'utf8');
        const ours = m.pid === process.pid || (cmd.includes(path.basename(process.execPath)) && cmd.includes('--type='));
        if (!ours) throw new Error('not ours');
        const t = fs.readFileSync(`/proc/${m.pid}/smaps_rollup`, 'utf8');
        const hit = /^Pss:\s+(\d+)\s*kB/m.exec(t);
        if (hit) { kb = Number(hit[1]); pss++; }
      } catch { /* not visible from here (sandboxed child) */ }
      // Windows: private bytes, memory owned by that process alone.
      if (!kb && IS_WINDOWS && m.memory?.privateBytes) { kb = m.memory.privateBytes; pss++; }
      if (!kb) { kb = m.memory?.workingSetSize ?? 0; rss++; }
      const mb = kb / 1024;
      total += mb;
      if (m.type === 'Tab') pages += mb; else core += mb;
      processes.push({ type: m.type, name: m.name || m.serviceName || m.type, mb: Math.round(mb) });
    }
    processes.sort((a, b) => b.mb - a.mb);
    return {
      total: Math.round(total), core: Math.round(core), pages: Math.round(pages),
      method: rss === 0 ? 'pss' : pss === 0 ? 'rss' : 'mixed', processes,
    };
  }

  /** Busy = a call or media is (or just was) playing, or the user is typing/clicking in the window. */
  private busy(): boolean {
    const now = Date.now();
    const wcs = [this.win, ...this.children].filter((w) => !w.isDestroyed()).map((w) => w.webContents);
    if (wcs.some((wc) => wc.isCurrentlyAudible())) this.lastAudible = now;
    if (now - this.lastAudible < 60_000) return true;
    return this.win.isVisible() && this.win.isFocused() && now - this.lastInput < 120_000;
  }

  private watchMemory() {
    this.win.webContents.on('before-input-event', () => { this.lastInput = Date.now(); });
    const fmt = (mb: number) => (mb >= 1024 ? `${(mb / 1024).toFixed(1)} GB` : `${mb} MB`);
    const tick = () => {
      if (this.quitting || this.win.isDestroyed()) return;
      const sample = this.memorySample();
      const mb = sample.total;
      const now0 = Date.now();
      const history = (this.state.data.memoryHistory ?? []).filter(([t]) => now0 - t < 6 * 3600_000);
      history.push([now0, mb]);
      this.state.update({ memoryMb: mb, memoryAt: now0, memory: sample, memoryHistory: history });
      const limit = Number(this.cfg.memory_limit_mb) || 0;
      if (this.busy()) this.state.update({ busyAt: Date.now() }); // for the Windows idle-time update
      if (!limit || mb <= limit) return;
      if (this.busy()) { debug(`memory ${mb} MB over ${limit} MB, waiting (in use / audio)`); return; }
      const now = Date.now();
      if (now - this.reloadedForMemoryAt > 10 * 60_000) {
        // Step 1: reloading the page frees most memory and keeps the login.
        this.reloadedForMemoryAt = now;
        console.warn(`[webroost:${this.cfg.id}] memory ${mb} MB over limit ${limit} MB: reloading`);
        for (const w of this.children) if (!w.isDestroyed()) w.close();
        this.win.webContents.reload();
        this.notifications.notify(`${this.cfg.name} was reloaded to free memory`, `It was using ${fmt(mb)} (limit ${fmt(limit)}).`);
      } else if (now - this.reloadedForMemoryAt > 2 * 60_000) {
        // Step 2: still over a while after the reload, so restart the whole app.
        console.warn(`[webroost:${this.cfg.id}] memory ${mb} MB still over limit ${limit} MB after reload: restarting`);
        this.notifications.notify(`${this.cfg.name} is restarting to free memory`, `It was using ${fmt(mb)} (limit ${fmt(limit)}).`);
        this.restart();
      }
    };
    setInterval(tick, 60_000);
    setTimeout(tick, 15_000);
  }

  // ------------------------------------------------------ live config reload
  /** Apply setting changes from the manager (apps.yaml) without a restart. */
  private watchConfig() {
    let last = 0;
    try { last = fs.statSync(CONFIG_FILE).mtimeMs; } catch { /* no file */ }
    setInterval(() => {
      let m = 0;
      try { m = fs.statSync(CONFIG_FILE).mtimeMs; } catch { return; }
      if (m === last) return;
      last = m;
      try {
        const fresh = getApp(this.cfg.id);
        const before = this.cfg;
        this.cfg = { ...fresh, iconPath: fresh.iconPath ?? before.iconPath };
        this.matcher = new OriginMatcher(fresh.allowed_origins);
        if (fresh.notify_on_unread && !before.notify_on_unread) this.watchUnreadInPage();
        if (!!fresh.minimize_to_tray !== !!before.minimize_to_tray) {
          if (onKdeWayland()) {
            // KDE: update the KWin script, no restart needed.
            void syncKwinScript().then((ok) => { this.kwinMinimize = ok && !!this.cfg.minimize_to_tray; });
          } else if (process.env.WAYLAND_DISPLAY) {
            // Elsewhere the Chromium switches differ (see main.ts): restart.
            debug('minimize_to_tray changed: restarting');
            setTimeout(() => void this.restart(), 1500);
          }
        }
        if (fresh.icon_color !== before.icon_color || fresh.icon_label !== before.icon_label || fresh.icon !== before.icon) {
          void loadIconFile(this.cfg.iconPath).then((img) => {
            this.baseIcon = styleIcon(img, this.cfg);
            if (!this.win.isDestroyed()) this.win.setIcon(this.baseIcon);
            this.setUnread(this.unread, true);
          });
        }
        if (fresh.name !== before.name) this.tray?.setToolTip(fresh.name);
        if (fresh.hotkey !== before.hotkey) this.registerHotkey();
        if (fresh.color_scheme !== before.color_scheme) this.applyColorScheme();
        if (fresh.custom_css !== before.custom_css) for (const w of this.windows()) void this.applyCss(w.webContents);
        if (!fresh.call_popup) this.endCall();
        this.refreshMenu();
        debug('settings reloaded from apps.yaml');
      } catch (e) {
        console.warn(`[webroost:${this.cfg.id}] could not reload settings`, e);
      }
    }, 3000);
  }

  // ------------------------------------------- unread count from the page
  /*
   * The unread count can come from several places. Each source keeps its own
   * last value; the first value a source reports is a baseline (never "new
   * mail"). The count shown and the one that triggers notify_on_unread comes
   * from the most precise source available:
   *   folder  "Inbox, 3 unread" in the page's folder list (Outlook)
   *   badge   navigator.setAppBadge() from the page or its service worker
   *   title   "(3) Inbox" style page titles, once one has carried a count
   *   rows    unread rows at the top of the inbox message list (Outlook with
   *           the folder pane collapsed)
   *
   * Earlier versions stopped reading the page as soon as the site had called
   * setAppBadge once. The new Outlook does that at start-up but later only
   * updates the badge from web push, which Electron does not have, so the
   * count froze and new mail never notified.
   */
  private counts: Partial<Record<UnreadSource, number>> = {};
  private lastUnreadNotify = 0;
  /** Newest unread message seen in the list, so a popup never shows an older one. */
  /**
   * When each message was first seen at the top of the unread list (ms; 0 =
   * already there when the app started), and the last one a popup was shown
   * for. A count going up is matched with a message that appeared around the
   * same time, whichever of the two the page updates first.
   */
  private topSeen = new Map<string, number>();
  private notifiedTop = '';

  private noteTop(lines: string[]): string {
    const key = lines.join('|');
    if (key && !this.topSeen.has(key)) {
      // Messages seen in the first half minute were already there: baseline.
      this.topSeen.set(key, Date.now() - this.startedAt < 30_000 ? 0 : Date.now());
      if (this.topSeen.size > 100) this.topSeen.delete(this.topSeen.keys().next().value!);
    }
    return key;
  }
  private titleHadCount = false;
  private unreadWatcher: NodeJS.Timeout | null = null;
  private domMissLogged = false;
  private lastProbe: unknown = null;

  private activeSource(): UnreadSource | null {
    const c = this.counts;
    if (c.folder !== undefined) return 'folder';
    if (c.badge !== undefined) return 'badge';
    if (c.title !== undefined && this.titleHadCount) return 'title';
    if (c.rows !== undefined) return 'rows';
    if (c.title !== undefined) return 'title';
    return null;
  }

  private reportUnread(src: UnreadSource, n: number) {
    if (!Number.isFinite(n) || n < 0) return;
    const prev = this.counts[src];
    if (prev === n) return;
    this.counts[src] = n;
    if (src === 'title' && n > 0) this.titleHadCount = true;
    if (prev === undefined) debug(`unread source ${src}: ${n} (baseline)`);
    else debug(`unread source ${src}: ${prev} -> ${n}`);

    const active = this.activeSource();
    // Any source going up means new mail: Outlook's folder count can lag or
    // stall while its app badge (new mail since last look) still moves, and
    // the other way round. Several sources rising together give one popup.
    // Unread rows change when you switch Focused/Other or scroll, so they
    // only count while nothing better is available.
    if (prev !== undefined && n > prev && (src !== 'rows' || active === 'rows')) {
      const quietStart = Date.now() - this.startedAt < 20_000;
      const siteNotified = Date.now() - this.notifications.lastSiteNotification < 15_000;
      const recent = Date.now() - this.lastUnreadNotify < 30_000;
      if (!this.cfg.notify_on_unread) debug('  not notifying: notify_on_unread is off');
      else if (quietStart) debug('  not notifying: still starting up');
      else if (siteNotified) debug('  not notifying: the site showed its own notification');
      else if (recent) debug('  not notifying: already notified for this mail');
      else {
        this.lastUnreadNotify = Date.now();
        const total = active ? this.counts[active]! : n;
        void this.notifyNewItems(n - prev, total);
      }
    }
    this.setUnread(active ? this.counts[active]! : 0);
  }

  /** Reads the folder list and message list of the page every 10 s. */
  private watchUnreadInPage() {
    if (!this.cfg.notify_on_unread || this.unreadWatcher) return;
    const tick = async () => {
      if (this.quitting || this.win.isDestroyed() || !this.cfg.notify_on_unread) return;
      try {
        const r: { folder: number; rows: number; probe: unknown } =
          await this.win.webContents.executeJavaScript(UNREAD_PROBE, true);
        this.lastProbe = r.probe;
        this.noteTop(await this.topUnread());
        if (r.folder >= 0) this.reportUnread('folder', r.folder);
        if (r.rows >= 0) this.reportUnread('rows', r.rows);
        if (r.folder < 0 && r.rows < 0 && !this.domMissLogged) {
          this.domMissLogged = true;
          debug('unread: no Inbox folder count or inbox message list found on the page yet');
        }
      } catch { /* page navigating */ }
    };
    this.unreadWatcher = setInterval(() => void tick(), 10_000);
    // Every few minutes, note the counts in the log so diagnostics show
    // whether the page kept updating while hidden in the tray.
    setInterval(() => {
      if (!this.cfg.notify_on_unread || this.win.isDestroyed()) return;
      debug(`unread check: ${JSON.stringify(this.counts)} window ${this.win.isVisible() ? 'shown' : 'in tray'}`);
    }, 5 * 60_000);
  }

  /** Tray "Save diagnostics…": a text file to send when something is off. */
  private async saveDiagnostics() {
    let page: unknown = null;
    try {
      page = await this.win.webContents.executeJavaScript(`({
        url: location.origin + location.pathname,
        title: document.title,
        visibility: document.visibilityState,
        notificationPermission: typeof Notification === 'undefined' ? 'none' : Notification.permission,
        shimInstalled: !!window.__webroostShim,
        probe: (${UNREAD_PROBE}).probe,
      })`, true);
    } catch (e) { page = `could not read the page: ${e}`; }
    const server = IS_WINDOWS ? [] : await notificationServerReport();
    const out = [
      `WebRoost ${releaseVersion()} diagnostics for "${this.cfg.id}" — ${new Date().toString()}`,
      `session: ${process.env.XDG_SESSION_TYPE ?? '?'} desktop: ${process.env.XDG_CURRENT_DESKTOP ?? '?'} flatpak: ${IN_FLATPAK}`,
      `notifications supported: ${Notification.isSupported()} muted: ${!!this.state.data.muted} sent by: ${this.notifications.popups.method()}`,
      ...server,
      `signed out: ${this.signInSince ? `since ${new Date(this.signInSince).toLocaleTimeString()}` : 'no'} hotkey: ${this.hotkeyStatus} quiet hours now: ${inQuietHours(this.cfg)} call popup: ${!!this.cfg.call_popup}`,
      `unread shown: ${this.unread} active source: ${this.activeSource() ?? 'none'} sources: ${JSON.stringify(this.counts)}`,
      '',
      'Settings:',
      JSON.stringify({ ...this.cfg, dial_input: undefined, dial_button: undefined, dial_open: undefined }, null, 2),
      '',
      'Page:',
      JSON.stringify(page, null, 2),
      '',
      'Recent log:',
      ...recentLog(),
    ].join('\n');
    const dir = app.getPath('downloads');
    const file = path.join(dir, `webroost-${this.cfg.id}-diagnostics.txt`);
    try {
      ensureDir(dir);
      fs.writeFileSync(file, out);
      this.notifications.notify('Diagnostics saved', file, () => shell.showItemInFolder(file));
    } catch (e) {
      this.notifications.notify(`${this.cfg.name}: could not save diagnostics`, String(e));
    }
  }

  /**
   * Notification for new items. Shows the newest unread message (sender,
   * subject, preview) when the page lists it, as in Outlook's message list;
   * otherwise just the count.
   */
  private async topUnread(): Promise<string[]> {
    try { return await this.win.webContents.executeJavaScript(TOP_UNREAD, true); } catch { return []; }
  }

  private async notifyNewItems(added: number, total: number) {
    // The count often moves a few seconds before the new message is drawn in
    // the list, and with many unread mails the first unread row may still be
    // an older one. Wait for a newer top unread row, up to ~10 s.
    const riseAt = Date.now();
    let lines: string[] = [];
    for (const wait of [0, 2000, 3000, 5000]) {
      if (wait) await new Promise((r) => setTimeout(r, wait));
      const top = await this.topUnread();
      const key = this.noteTop(top);
      // New = not popped up yet, and first seen no earlier than 30 s before
      // the count went up (the list and the count update in either order).
      if (key && key !== this.notifiedTop && (this.topSeen.get(key) ?? 0) >= riseAt - 30_000) { lines = top; break; }
    }
    if (lines.length) this.notifiedTop = lines.join('|');
    else if (this.cfg.notify_only_with_message) { debug('  new message not found in the list: no popup (notify_only_with_message)'); return; }
    else debug('  new message not found in the list; showing a plain popup');
    const many = added > 1 ? ` (+${added - 1} more)` : '';
    const totalText = this.cfg.notify_show_unread_total ? `${total.toLocaleString()} unread` : '';
    if (lines.length) {
      const [first, ...rest] = lines;
      const body = [rest.join('\n').slice(0, 300), totalText].filter(Boolean).join('\n');
      // Clicking the popup opens that message, not just the inbox.
      this.notifications.notify(`${first.slice(0, 80)}${many}`, body, () => void this.openMessage(lines));
    } else {
      this.notifications.notify(added === 1 ? 'New message' : `${added} new messages`, totalText || `in ${this.cfg.name}`);
    }
  }

  /** Show the app and click the message row a new-mail popup was about. */
  private async openMessage(lines: string[]) {
    this.showAll();
    const wc = this.win.webContents;
    // The window may need a moment to draw after coming out of the tray.
    for (const wait of [300, 700, 1500]) {
      await new Promise((r) => setTimeout(r, wait));
      let result = 'none';
      try { result = await wc.executeJavaScript(openMessageScript(lines), true); } catch { /* navigating */ }
      if (clickAt(wc, result)) { debug('opened the message from its popup'); return; }
    }
    debug('message from the popup is no longer in the list; showing the app');
  }

  // ------------------------------------------------ restart after an update
  private readonly startedAt = Date.now();
  private updatePending: string | null = null;

  /**
   * After an update, the first new-version process (manager, app or the
   * `--restart-all` step of the update commands) records its version. Older
   * running apps then restart onto it at a quiet moment: not during a call
   * and not while you're typing.
   */
  private watchForNewVersion() {
    const tick = () => {
      if (this.quitting) return;
      const m = readVersionMarker();
      if (!m) return;
      const newer = isNewer(m.version, releaseVersion());
      const forced = !!m.restartAll && m.at > this.startedAt;
      if (!newer && !forced) return;
      if (this.updatePending !== m.version) {
        this.updatePending = m.version;
        this.refreshMenu();
      }
      if (this.busy() || (this.win.isVisible() && this.win.isFocused())) { debug(`update ${m.version} waiting: app in use`); return; }
      console.warn(`[webroost:${this.cfg.id}] restarting onto WebRoost ${m.version}`);
      this.restart();
    };
    setInterval(tick, 30_000);
    setTimeout(tick, 5_000);
  }

  // ------------------------------------------------ stay signed in
  /**
   * Session cookies (no expiry) are dropped whenever the app exits, which
   * signs you out of SSO/OIDC sites such as ConnectWise after every update or
   * reboot. Re-save them with an expiry so they survive, like Chrome's
   * session restore. Runs every few minutes (a reboot gives no warning) and
   * before restarts.
   */
  private async keepSessionCookies(): Promise<void> {
    if (this.cfg.forget_session_cookies) return;
    try {
      const all = await this.ses.cookies.get({});
      const expirationDate = Date.now() / 1000 + 14 * 24 * 3600;
      let n = 0;
      for (const c of all) {
        if (!c.session) continue;
        const host = (c.domain ?? '').replace(/^\./, '');
        const url = `${c.secure ? 'https' : 'http'}://${host}${c.path ?? '/'}`;
        try {
          await this.ses.cookies.set({
            url, name: c.name, value: c.value, path: c.path, secure: c.secure, httpOnly: c.httpOnly,
            sameSite: c.sameSite, expirationDate,
            ...(c.hostOnly ? {} : { domain: c.domain }),
          });
          n++;
        } catch { /* e.g. __Host- cookies with a domain: skip */ }
      }
      await this.ses.cookies.flushStore();
      if (n) debug(`kept ${n} session cookie(s) for the next start`);
    } catch (e) {
      debug(`keeping session cookies failed: ${e}`);
    }
  }

  private watchSessionCookies() {
    setInterval(() => void this.keepSessionCookies(), 3 * 60_000);
    setTimeout(() => void this.keepSessionCookies(), 60_000);
  }

  /**
   * Safety net for minimize-to-tray under XWayland: if the GPU (drawing)
   * process keeps crashing, the window can't be drawn at all. Remember that
   * XWayland is broken here and restart on native Wayland.
   */
  private watchGpuUnderX11() {
    if (app.commandLine.getSwitchValue('ozone-platform') !== 'x11') return;
    const crashes: number[] = [];
    app.on('child-process-gone', (_e, d) => {
      if (d.type !== 'GPU' || d.reason === 'clean-exit') return;
      const now = Date.now();
      crashes.push(now);
      while (crashes.length && now - crashes[0] > 60_000) crashes.shift();
      console.warn(`[webroost:${this.cfg.id}] GPU process gone under XWayland (${d.reason}, ${crashes.length} in the last minute)`);
      if (crashes.length < 2 || this.state.data.xwaylandBroken) return;
      this.state.update({ xwaylandBroken: true }, true);
      this.notifications.notify(`${this.cfg.name} restarted on Wayland`,
        'Drawing kept failing under XWayland on this system, so minimize-to-tray will hide to the taskbar instead of the tray for this app.');
      setTimeout(() => void this.restart(), 1500);
    });
  }

  /** Relaunch this app process, keeping it hidden if it is hidden now. */
  async restart() {
    await this.keepSessionCookies();
    const args = ['--app', this.cfg.id];
    if (!this.win.isVisible()) args.push('--hidden');
    this.quitting = true;
    this.state.flush();
    this.tray?.destroy();
    // Let go of the single-instance lock first, or the new copy would just
    // hand over to this (exiting) one and quit.
    app.releaseSingleInstanceLock();
    // Start the new copy as a detached process (inside Flatpak: in a fresh
    // sandbox via the portal, since children die with this sandbox).
    void spawnSelf(args).then((err) => {
      if (err) console.warn(`[webroost:${this.cfg.id}] restart failed: ${err}`);
      app.exit(0);
    });
  }

  /** Check GitHub Releases shortly after start and then every 12 h. */
  private scheduleUpdateChecks() {
    const check = () => backgroundCheck((u) => void this.onUpdateFound(u)).catch(() => { /* offline: try again later */ });
    setTimeout(check, 60_000 + Math.random() * 60_000);
    setInterval(check, 12 * 60 * 60 * 1000 + Math.random() * 600_000);
    // Windows: install a pending update while you're away from the computer.
    setInterval(() => this.windowsUpdateWhenAway(), 5 * 60_000);
  }

  /** Version waiting to be installed on Windows at a quiet moment. */
  private windowsPending: string | null = null;

  /**
   * A newer WebRoost exists (reported to one running app per version). Flatpak,
   * AppImage and tar.gz installs update by themselves, and running apps
   * restart onto it when not in use. Packages that need your password, and
   * Windows, ask with a notification; Windows also installs on its own once
   * you've been away for a while.
   */
  private async onUpdateFound(u: UpdateInfo) {
    this.update = u;
    this.refreshMenu();
    const auto = autoInstallEnabled() && u.canInstall && !!u.latest;
    if (auto && updatesSilently(u.kind, u.latest!) && claimAutoInstall(u.latest!)) {
      try {
        debug(`installing WebRoost ${u.latest} automatically`);
        const msg = await installUpdate(undefined, { handOff: false });
        await spawnSelf(['--restart-all']);
        this.notifications.notify(`WebRoost ${u.latest} installed`, msg, () => this.openManager());
        return;
      } catch (e) {
        console.warn(`[webroost:${this.cfg.id}] automatic update failed: ${e}`);
      }
    }
    if (auto && u.kind === 'nsis') this.windowsPending = u.latest;
    this.notifications.notify(
      `WebRoost ${u.latest} is available`,
      u.canInstall
        ? u.kind === 'nsis' && auto ? 'Click to install it now, or it installs by itself next time you step away.' : 'Click to install it now.'
        : 'Click to see how to update.',
      () => this.openManager(u.canInstall),
    );
  }

  /** Windows: the installer closes every app, so only run it when nobody is using them. */
  private windowsUpdateWhenAway() {
    const v = this.windowsPending;
    if (!v || !IS_WINDOWS || this.quitting) return;
    if (!isNewer(v, releaseVersion())) { this.windowsPending = null; return; }
    if (powerMonitor.getSystemIdleTime() < 10 * 60 || this.busy()) return;
    // No call or media in any app for 10 minutes.
    let busyElsewhere = false;
    try {
      for (const a of loadApps()) {
        const at = new StateStore(a.id).data.busyAt ?? 0;
        if (Date.now() - at < 10 * 60_000) busyElsewhere = true;
      }
    } catch { return; }
    if (busyElsewhere || !claimAutoInstall(v)) return;
    this.windowsPending = null;
    console.warn(`[webroost:${this.cfg.id}] installing WebRoost ${v} while the computer is idle`);
    void spawnSelf(['--install-update']);
  }

  // ---------------------------------------------------------------- session
  private granted(): Set<string> {
    return new Set([...BASE_PERMISSIONS, ...(this.cfg.extra_permissions ?? [])]);
  }

  private setupSession() {
    const ses = this.ses;

    // Service-worker notifications (new Outlook, Teams…) — see preload/sw-preload.ts.
    ses.registerPreloadScript({
      type: 'service-worker',
      id: 'webroost-sw-notifications',
      filePath: path.join(__dirname, 'preload', 'sw-preload.js'),
    });
    const attachWorker = (versionId: number) => {
      const sw = ses.serviceWorkers.getWorkerFromVersionID(versionId);
      if (sw) this.notifications.attachServiceWorker(sw);
    };
    ses.serviceWorkers.on('running-status-changed', ({ versionId, runningStatus }) => {
      if (runningStatus === 'starting' || runningStatus === 'running') attachWorker(versionId);
    });
    for (const id of Object.keys(ses.serviceWorkers.getAllRunning())) attachWorker(Number(id));
    ses.setUserAgent(this.cfg.user_agent || cleanUserAgent(ses.getUserAgent()));
    // Google sign-in: Firefox identity on Google's account pages only.
    ses.webRequest.onBeforeSendHeaders({ urls: ['https://accounts.google.com/*', 'https://accounts.youtube.com/*'] }, (d, cb) => {
      const headers: Record<string, string> = { ...d.requestHeaders, 'User-Agent': firefoxUserAgent() };
      for (const k of Object.keys(headers)) if (/^sec-ch-ua/i.test(k)) delete headers[k];
      cb({ requestHeaders: headers });
    });
    ses.setSpellCheckerLanguages([app.getLocale() || 'en-US']);

    ses.setPermissionRequestHandler((wc, permission, callback, details) => {
      const url = details.requestingUrl || wc.getURL();
      const ok = this.matcher.matches(url) && this.granted().has(permission);
      if (!ok) console.warn(`[webroost:${this.cfg.id}] denied permission "${permission}" for ${url}`);
      callback(ok);
    });
    ses.setPermissionCheckHandler((_wc, permission, origin, details) => {
      const url = origin || details.requestingUrl || details.securityOrigin || '';
      return this.matcher.matches(url) && this.granted().has(permission);
    });

    // --- WebHID: pick the configured headset automatically and keep the grant.
    let pendingHid: { cb: (id?: string) => void; timer: NodeJS.Timeout } | null = null;
    ses.on('select-hid-device', (event, details, callback) => {
      event.preventDefault();
      const filters = this.cfg.hid_devices;
      if (!filters.length || !this.matcher.matches(details.frame?.url)) { callback(); return; }
      const dev = details.deviceList.find((d) => hidMatches(filters, d));
      if (dev) { callback(dev.deviceId); return; }
      // Wait a little in case the headset is being plugged in right now.
      if (pendingHid) { clearTimeout(pendingHid.timer); pendingHid.cb(); }
      pendingHid = { cb: callback, timer: setTimeout(() => { pendingHid?.cb(); pendingHid = null; }, 10000) };
    });
    ses.on('hid-device-added', (_e, details) => {
      if (pendingHid && hidMatches(this.cfg.hid_devices, details.device)) {
        clearTimeout(pendingHid.timer);
        pendingHid.cb(details.device.deviceId);
        pendingHid = null;
      }
    });
    ses.setDevicePermissionHandler((details) => {
      if (details.deviceType !== 'hid') return false;
      return this.matcher.matches(details.origin) && hidMatches(this.cfg.hid_devices, details.device as any);
    });

    // --- Screen sharing (only when display-capture is listed in extra_permissions).
    ses.setDisplayMediaRequestHandler((request, callback) => {
      if (!this.granted().has('display-capture') || !this.matcher.matches(request.securityOrigin)) {
        callback({});
        return;
      }
      // On Wayland this goes through the xdg-desktop-portal picker.
      desktopCapturer.getSources({ types: ['screen', 'window'] })
        .then((sources) => callback(sources[0] ? { video: sources[0], audio: 'loopback' } : {}))
        .catch(() => callback({}));
    });

    // --- Downloads go straight to ~/Downloads with a notification.
    ses.on('will-download', (_e, item) => {
      const dir = app.getPath('downloads');
      ensureDir(dir);
      const parsed = path.parse(item.getFilename() || 'download');
      let target = path.join(dir, parsed.base);
      for (let i = 1; fs.existsSync(target); i++) target = path.join(dir, `${parsed.name} (${i})${parsed.ext}`);
      item.setSavePath(target);
      item.once('done', (_ev, st) => {
        if (st === 'completed') {
          this.notifications.notify(`${this.cfg.name}: download complete`, path.basename(target), () => shell.showItemInFolder(target));
        }
      });
    });
  }

  // ----------------------------------------------------------------- window
  private webPreferences(): Electron.WebPreferences {
    return {
      partition: `persist:${this.cfg.id}`,
      preload: this.preload,
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
      backgroundThrottling: false,
      // Run the notification bridge in embedded frames too (Outlook raises
      // notifications from frames). This does not enable Node.js.
      nodeIntegrationInSubFrames: true,
      spellcheck: true,
      autoplayPolicy: 'no-user-gesture-required',
      additionalArguments: this.cfg.notify_on_unread ? ['--wt-keep-visible'] : [],
    };
  }

  private restoreBounds() {
    const b = this.state.data.bounds;
    const width = b?.width ?? this.cfg.width ?? 1200;
    const height = b?.height ?? this.cfg.height ?? 800;
    let x = b?.x, y = b?.y;
    if (x != null && y != null) {
      const visible = screen.getAllDisplays().some((d) => {
        const a = d.workArea;
        return x! < a.x + a.width - 50 && x! + width > a.x + 50 && y! < a.y + a.height - 50 && y! + height > a.y;
      });
      if (!visible) x = y = undefined;
    }
    return { width, height, x, y };
  }

  private createWindow() {
    const win = new BrowserWindow({
      ...this.restoreBounds(),
      title: this.cfg.name,
      icon: this.baseIcon,
      show: false,
      autoHideMenuBar: true,
      backgroundColor: '#ffffff',
      webPreferences: this.webPreferences(),
    });
    this.win = win;
    win.setMenuBarVisibility(false);
    if (this.state.data.maximized) win.maximize();

    const saveBounds = () => {
      if (win.isDestroyed() || win.isMinimized() || win.isFullScreen()) return;
      // The game overlay enlarges the window for a while: don't keep that size.
      if (this.overlay?.active) return;
      this.state.update({ bounds: win.getNormalBounds(), maximized: win.isMaximized() });
    };
    win.on('resize', saveBounds);
    win.on('move', saveBounds);
    win.on('maximize', saveBounds);
    win.on('unmaximize', saveBounds);

    win.on('close', (e) => {
      saveBounds();
      this.state.flush();
      if (!this.quitting) {
        e.preventDefault();
        this.hideAll();
      }
    });
    win.on('minimize', () => {
      debug('window minimize event');
      if (this.cfg.minimize_to_tray) this.hideAll();
    });
    win.on('restore', () => debug('window restore event'));
    win.on('blur', () => debug('window blur'));
    win.on('focus', () => debug('window focus'));
    win.on('show', () => this.refreshMenu());
    win.on('hide', () => this.refreshMenu());

    win.once('ready-to-show', () => { if (!this.startHidden) this.showAll(); });

    this.attachWebContents(win.webContents, win, false);
    const wc = win.webContents;
    wc.on('page-title-updated', (_e, title) => {
      this.reportUnread('title', parseUnread(title, this.cfg.badge_regex));
    });
    wc.on('did-finish-load', () => { if (this.state.data.zoom) wc.setZoomFactor(this.state.data.zoom); });
    wc.on('render-process-gone', (_e, details) => {
      if (details.reason === 'clean-exit') return;
      console.warn(`[webroost:${this.cfg.id}] renderer gone (${details.reason}); reloading`);
      setTimeout(() => { if (!win.isDestroyed()) wc.reload(); }, 2000);
    });
    // Use the site's own icon once we are past any sign-in page.
    if ((!this.cfg.iconPath || this.cfg.icon_auto) && !this.state.data.iconAdopted) {
      const tryAdopt = () => { void this.adoptSiteIcon(); };
      wc.on('did-finish-load', tryAdopt);
      wc.on('page-favicon-updated', tryAdopt);
    }

    void win.loadURL(this.cfg.url);
  }

  /** Navigation guard, popups, context menu and shortcuts for any webContents we own. */
  private attachWebContents(wc: WebContents, win: BrowserWindow, isChild: boolean) {
    // The page's own navigator.userAgent must match the Firefox identity on
    // Google's sign-in pages, and go back to normal afterwards.
    const normalUA = wc.getUserAgent();
    wc.on('did-start-navigation', (d) => {
      if (!d.isMainFrame) return;
      const google = isGoogleSignIn(d.url);
      const want = google ? firefoxUserAgent() : normalUA;
      if (wc.getUserAgent() !== want) {
        wc.setUserAgent(want);
        if (google) debug(`Google sign-in page: presenting as Firefox`);
      }
    });
    wc.setWindowOpenHandler(({ url }) => {
      // Sign-in popups (OAuth/OIDC/SAML) open as child windows even on other origins.
      if (url === 'about:blank' || url === '' || this.matcher.matches(url) || looksLikeAuth(url)) {
        const auth = !this.matcher.matches(url) && looksLikeAuth(url);
        // Sign-in popups get a small window; the site's own pop-ups (e.g. a
        // ConnectWise time entry) open at the size you last gave one, not the
        // narrow size the site asks for.
        const size = auth ? { width: 560, height: 720 } : this.popupSize();
        return {
          action: 'allow',
          overrideBrowserWindowOptions: {
            ...size, parent: this.win, autoHideMenuBar: true, icon: this.baseIcon,
            backgroundColor: '#ffffff', webPreferences: this.webPreferences(),
          },
        };
      }
      this.openExternal(url);
      return { action: 'deny' };
    });

    wc.on('did-create-window', (child, details) => {
      this.children.add(child);
      child.setMenuBarVisibility(false);
      child.on('closed', () => this.children.delete(child));
      this.attachWebContents(child.webContents, child, true);
      const auth = !!details.url && !this.matcher.matches(details.url) && looksLikeAuth(details.url);
      if (!auth) {
        // window.open() width/height features can still win; apply ours again.
        const { width, height } = this.popupSize();
        child.setSize(width, height);
        if (!win.isDestroyed()) {
          const p = win.getBounds();
          child.setPosition(Math.round(p.x + (p.width - width) / 2), Math.round(p.y + Math.max(0, (p.height - height) / 2)));
        }
        let t: NodeJS.Timeout | null = null;
        child.on('resize', () => {
          if (t) clearTimeout(t);
          t = setTimeout(() => {
            if (child.isDestroyed() || child.isMaximized() || child.isFullScreen()) return;
            const [w, h] = child.getSize();
            if (w >= 400 && h >= 300) this.state.update({ popupSize: { width: w, height: h } });
          }, 600);
        });
      }
    });

    wc.on('will-navigate', (e) => {
      if (this.matcher.matches(e.url)) return;
      // Sign-in flows stay in the app: the identity provider's pages, and
      // every further step while we're already on a page outside the
      // allowed origins (MFA, consent…), until it returns to the app.
      const current = wc.getURL();
      const inFlow = !!current && current !== 'about:blank' && !this.matcher.matches(current);
      if (looksLikeAuth(e.url) || inFlow) {
        debug(`sign-in step kept in app: ${e.url}`);
        return;
      }
      e.preventDefault();
      this.openExternal(e.url);
      if (isChild && (!current || current === 'about:blank')) win.close();
    });
    // Server-side redirects (SSO hops) are allowed to finish in-app; log the
    // ones that leave the allow-list to help users tune allowed_origins.
    wc.on('will-redirect', (e) => {
      if (!this.matcher.matches(e.url)) console.warn(`[webroost:${this.cfg.id}] redirect outside allowed_origins: ${e.url}`);
    });

    wc.on('context-menu', (_e, p) => this.contextMenu(wc, p));
    wc.on('dom-ready', () => void this.applyCss(wc));
    wc.once('destroyed', () => this.cssKeys.delete(wc));
    wc.on('before-input-event', (e, input) => {
      if (input.type !== 'keyDown' || this.cfg.pass_shortcuts) return;
      const ctrl = input.control || input.meta;
      const key = input.key.toLowerCase();
      const act = (fn: () => void) => { e.preventDefault(); fn(); };
      const bar = this.findBars.get(win);
      if (ctrl && key === 'f' && !input.shift && !input.alt) act(() => this.findBar(win, wc).show());
      else if (input.key === 'Escape' && bar?.isOpen()) act(() => bar.close());
      else if ((ctrl && key === 'r' && !input.shift) || input.key === 'F5') act(() => wc.reload());
      else if (ctrl && input.shift && key === 'r') act(() => wc.reloadIgnoringCache());
      else if ((ctrl && input.shift && key === 'i') || input.key === 'F12') act(() => wc.toggleDevTools());
      else if (ctrl && (key === '=' || key === '+')) act(() => this.zoom(wc, 0.1));
      else if (ctrl && key === '-') act(() => this.zoom(wc, -0.1));
      else if (ctrl && key === '0') act(() => this.zoom(wc, 0));
      else if (input.alt && input.key === 'ArrowLeft') act(() => wc.navigationHistory.canGoBack() && wc.navigationHistory.goBack());
      else if (input.alt && input.key === 'ArrowRight') act(() => wc.navigationHistory.canGoForward() && wc.navigationHistory.goForward());
      // Ignore auto-repeat and keys replayed right after the window reappears,
      // otherwise a held Ctrl+W would hide the window again immediately.
      else if (ctrl && key === 'w' && !isChild) {
        e.preventDefault();
        if (!input.isAutoRepeat && Date.now() - this.shownAt > 500) this.hideAll();
      }
    });
  }

  private zoom(wc: WebContents, delta: number) {
    const z = delta === 0 ? 1 : Math.min(3, Math.max(0.3, wc.getZoomFactor() + delta));
    wc.setZoomFactor(z);
    if (wc === this.win.webContents) this.state.update({ zoom: z });
  }

  private openExternal(url: string) {
    if (!isSafeExternal(url)) return;
    shell.openExternal(url).catch((e) => console.warn(`[webroost] openExternal failed for ${url}`, e));
  }

  private contextMenu(wc: WebContents, p: Electron.ContextMenuParams) {
    const items: MenuItemConstructorOptions[] = [];
    for (const s of p.dictionarySuggestions.slice(0, 5)) items.push({ label: s, click: () => wc.replaceMisspelling(s) });
    if (p.misspelledWord) {
      items.push({ label: 'Add to dictionary', click: () => wc.session.addWordToSpellCheckerDictionary(p.misspelledWord) });
      items.push({ type: 'separator' });
    }
    if (p.linkURL) {
      items.push({ label: 'Open link in browser', click: () => this.openExternal(p.linkURL) });
      items.push({ label: 'Copy link address', click: () => clipboard.writeText(p.linkURL) });
      items.push({ type: 'separator' });
    }
    if (p.mediaType === 'image' && p.srcURL) {
      items.push({ label: 'Copy image', click: () => wc.copyImageAt(p.x, p.y) });
      items.push({ label: 'Save image…', click: () => wc.downloadURL(p.srcURL) });
      items.push({ type: 'separator' });
    }
    if (p.isEditable) {
      items.push({ role: 'undo', enabled: p.editFlags.canUndo }, { role: 'redo', enabled: p.editFlags.canRedo }, { type: 'separator' });
      items.push({ role: 'cut', enabled: p.editFlags.canCut });
    }
    items.push({ role: 'copy', enabled: p.editFlags.canCopy });
    if (p.isEditable) items.push({ role: 'paste', enabled: p.editFlags.canPaste }, { role: 'pasteAndMatchStyle', enabled: p.editFlags.canPaste });
    items.push({ role: 'selectAll' }, { type: 'separator' });
    items.push({ label: 'Back', enabled: wc.navigationHistory.canGoBack(), click: () => wc.navigationHistory.goBack() });
    items.push({ label: 'Reload', click: () => wc.reload() });
    items.push({ label: 'Open page in browser', click: () => this.openExternal(wc.getURL()) });
    if (this.cfg.handle_schemes?.length) {
      items.push({ type: 'separator' }, {
        label: 'Use for click-to-call',
        submenu: [
          { label: 'Number field (dialpad input)', click: () => void this.learnSelector(wc, p.x, p.y, 'dial_input') },
          { label: 'Call button', click: () => void this.learnSelector(wc, p.x, p.y, 'dial_button') },
          { label: 'Dialpad tab (opens the number field)', click: () => void this.learnSelector(wc, p.x, p.y, 'dial_open') },
          { type: 'separator' },
          { label: 'Test (fills in 123, does not call)', click: () => void this.dial('tel:123', true) },
        ],
      });
    }
    if (this.cfg.call_popup) {
      items.push({ type: 'separator' }, {
        label: 'Incoming calls',
        submenu: [
          { label: 'Answer button', click: () => void this.learnSelector(wc, p.x, p.y, 'answer_button') },
          { label: 'Decline button', click: () => void this.learnSelector(wc, p.x, p.y, 'decline_button') },
        ],
      });
    }
    items.push({ type: 'separator' }, { label: 'Find in page…', accelerator: 'Ctrl+F', click: () => this.findBar(BrowserWindow.fromWebContents(wc) ?? this.win, wc).show() });
    items.push({ type: 'separator' }, { label: 'Inspect element', click: () => wc.inspectElement(p.x, p.y) });
    Menu.buildFromTemplate(items).popup();
  }

  private adopting = false;

  /**
   * Replace an automatically chosen icon with the best icon the signed-in page
   * offers (web app manifest, <link rel=icon>, apple-touch-icon), preferring
   * icons with a transparent background. Runs once per app.
   */
  private async adoptSiteIcon() {
    const wc = this.win.webContents;
    if (this.adopting || this.state.data.iconAdopted || wc.isDestroyed()) return;
    let page: URL;
    try { page = new URL(wc.getURL()); } catch { return; }
    if (page.origin !== new URL(this.cfg.url).origin) return; // still on a sign-in page
    this.adopting = true;
    try {
      const found: { href: string; sizes: string; rel: string }[] = await wc.executeJavaScript(`(async () => {
        const out = [...document.querySelectorAll('link[rel~="icon"], link[rel="apple-touch-icon"], link[rel="apple-touch-icon-precomposed"]')]
          .map((l) => ({ href: l.href, sizes: (l.sizes && l.sizes.value) || '', rel: l.rel }));
        const m = document.querySelector('link[rel="manifest"]');
        if (m) {
          try {
            const j = await (await fetch(m.href, { credentials: 'include' })).json();
            for (const i of j.icons || []) {
              if (String(i.purpose || 'any').includes('any')) out.push({ href: new URL(i.src, m.href).href, sizes: i.sizes || '', rel: 'manifest' });
            }
          } catch (e) {}
        }
        out.push({ href: new URL('/favicon.ico', location.href).href, sizes: '', rel: 'favicon' });
        return out;
      })()`, true);
      let best: { img: NativeImage; clear: boolean; size: number } | null = null;
      for (const c of found.slice(0, 12)) {
        try {
          const res = await this.ses.fetch(c.href);
          if (!res.ok) continue;
          const img = await imageFromBuffer(Buffer.from(await res.arrayBuffer()), res.headers.get('content-type') ?? '');
          if (!img || img.isEmpty()) continue;
          const size = Math.min(img.getSize().width, img.getSize().height);
          if (size < 16) continue;
          const clear = imageHasTransparency(img);
          const better = !best
            || (clear && !best.clear && size >= 32)
            || (clear === best.clear && size > best.size);
          if (better) best = { img, clear, size };
        } catch { /* try the next one */ }
      }
      if (!best) return;
      // Only write into our own icon folder; a hand-picked icon elsewhere is never touched.
      const file = this.cfg.iconPath && path.dirname(this.cfg.iconPath) === ICON_DIR
        ? this.cfg.iconPath : path.join(ICON_DIR, `${this.cfg.id}.png`);
      if (this.cfg.iconPath && file !== this.cfg.iconPath) return;
      ensureDir(ICON_DIR);
      fs.writeFileSync(file, best.img.resize({ width: 256, height: 256, quality: 'best' }).toPNG());
      this.state.update({ iconAdopted: true }, true);
      this.cfg.iconPath = file;
      this.baseIcon = styleIcon(await loadIconFile(file), this.cfg);
      this.win.setIcon(this.baseIcon);
      this.setUnread(this.unread, true);
      // Rewrite the menu entry: the new icon has a new file name.
      if (isInstalled(this.cfg.id).menu) { try { installApp(this.cfg); } catch (e) { debug(`menu entry update failed: ${e}`); } }
      debug(`adopted site icon (${best.size}px, transparent: ${best.clear})`);
    } catch (e) {
      debug(`icon adoption failed: ${e}`);
    } finally {
      this.adopting = false;
    }
  }

  // ----------------------------------------------------------- show / hide
  private windows(): BrowserWindow[] {
    return [this.win, ...this.children].filter((w) => !w.isDestroyed());
  }

  showAll() {
    debug('showAll');
    this.shownAt = Date.now();
    for (const w of this.windows()) {
      if (w.isMinimized()) w.restore();
      w.show();
    }
    this.win.focus();
    this.refreshMenu();
    if (this.kwinMinimize) {
      // KWin may not let the app raise a window the user minimized: if it
      // didn't come up, map it afresh (a new window is never minimized).
      setTimeout(() => {
        if (this.win.isDestroyed() || this.win.isFocused()) return;
        debug('window still minimized after show: reopening it');
        this.win.hide();
        this.win.show();
        this.win.focus();
      }, 350);
    }
  }

  /** Size for the site's own pop-up windows: the last one you set, else most of the main window. */
  private popupSize(): { width: number; height: number } {
    const saved = this.state.data.popupSize;
    const area = screen.getDisplayMatching(this.win.getBounds()).workAreaSize;
    const base = saved ?? {
      width: Math.max(1000, Math.round(this.win.getBounds().width * 0.85)),
      height: Math.max(720, Math.round(this.win.getBounds().height * 0.85)),
    };
    return { width: Math.min(base.width, area.width), height: Math.min(base.height, area.height) };
  }

  hideAll() {
    debug('hideAll');
    for (const w of [...this.children].reverse()) if (!w.isDestroyed()) w.hide();
    this.win.hide();
    this.refreshMenu();
  }

  toggle() {
    // With the KWin script a minimized window still counts as "visible" to
    // Electron: only hide it when it really is in front.
    const shown = this.kwinMinimize ? this.win.isVisible() && this.win.isFocused() : this.win.isVisible() && !this.win.isMinimized();
    if (shown) this.hideAll();
    else this.showAll();
  }

  // ------------------------------------------------------------------- tray
  private createTray() {
    this.tray = new Tray(this.trayImage());
    this.tray.setToolTip(this.cfg.name);
    this.tray.on('click', () => this.toggle());
    this.tray.on('middle-click' as any, () => this.toggle());
    this.refreshMenu();
  }

  private trayImage(): NativeImage {
    const base = this.baseIcon.resize({ width: 64, height: 64, quality: 'best' });
    return this.unread > 0 ? badgeIcon(base, this.unread) : base;
  }

  private refreshMenu() {
    if (!this.tray) return;
    const visible = this.win && !this.win.isDestroyed() && this.win.isVisible();
    this.tray.setContextMenu(Menu.buildFromTemplate([
      ...(this.signInSince ? [{ label: `Signed out: sign in to ${this.cfg.name}…`, click: () => this.showAll() }, { type: 'separator' as const }] : []),
      { label: visible ? `Hide ${this.cfg.name}` : `Show ${this.cfg.name}`, click: () => (visible ? this.hideAll() : this.showAll()) },
      { label: 'Reload', click: () => this.reload() },
      {
        label: 'Send test notification',
        click: () => this.notifications.notify('Test notification', 'If you can read this, WebRoost can show popups. Click to open the app.'),
      },
      { label: 'Save diagnostics…', click: () => void this.saveDiagnostics() },
      {
        label: 'Mute notifications', type: 'checkbox', checked: !!this.state.data.muted,
        click: (item) => { this.state.update({ muted: item.checked }, true); this.refreshMenu(); },
      },
      { type: 'separator' },
      ...(this.updatePending
        ? [{ label: `Restart to finish updating (${this.updatePending})`, click: () => this.restart() }] : []),
      ...(this.update?.available
        ? [{ label: `Update WebRoost to ${this.update.latest}…`, click: () => this.openManager() }] : []),
      { label: 'Manage apps…', click: () => this.openManager() },
      { type: 'separator' },
      { label: 'Quit', click: () => this.quit() },
    ]));
  }

  private badgeWorkers = new Set<number>();
  /** KDE: a KWin script takes minimized windows of this app off the taskbar. */
  private kwinMinimize = false;

  /** navigator.setAppBadge() from the page or its service worker. */
  private onAppBadge(count: number) {
    // -1: setAppBadge() without a number, a "something new" flag: count it as 1.
    this.reportUnread('badge', count < 0 ? 1 : count);
  }

  /** Shows a count on the tray icon and taskbar. */
  private setUnread(n: number, force = false) {
    if (n === this.unread && !force) return;
    this.unread = n;
    this.tray?.setImage(this.trayImage());
    const status = this.signInSince ? ' — signed out' : n > 0 ? ` — ${n} unread` : '';
    this.tray?.setToolTip(`${this.cfg.name}${status}`);
    if (IS_WINDOWS) {
      // Windows has no taskbar count: a small badge over the taskbar button.
      if (!this.win.isDestroyed()) this.win.setOverlayIcon(n > 0 ? overlayBadge(n) : null, n > 0 ? `${n} unread` : '');
    } else {
      app.setBadgeCount(n);
    }
  }

  private reload() {
    // Pick up config edits (allowed origins, HID filters…) without a restart.
    try {
      const fresh = getApp(this.cfg.id);
      this.cfg = fresh;
      this.matcher = new OriginMatcher(fresh.allowed_origins);
    } catch (e) {
      console.warn('[webroost] config reload failed, keeping previous config', e);
    }
    this.win.webContents.reload();
  }

  private openManager(install = false) {
    void spawnSelf(install ? ['--install-update'] : ['--manager']).then((err) => {
      if (err) this.notifications.notify('WebRoost', `Could not open the manager: ${err}`);
    });
  }

  async quit() {
    if (this.quitting) { app.quit(); return; }
    this.quitting = true;
    this.state.flush();
    this.tray?.destroy();
    // Don't let a slow cookie store hold up the exit.
    await Promise.race([this.keepSessionCookies(), new Promise((r) => setTimeout(r, 2000))]);
    app.quit();
  }

  // -------------------------------------------------------------- lifecycle
  private setupLifecycle() {
    app.on('second-instance', (_e, argv) => {
      debug(`second-instance ${argv.join(' ')}`);
      if (argv.includes('--quit')) { this.quit(); return; }
      const call = this.cfg.handle_schemes?.length ? findCallLink(argv, this.cfg.handle_schemes) : null;
      if (call) { void this.dial(call); return; }
      if (argv.includes('--hidden')) return;
      this.showAll();
    });
    app.on('before-quit', () => { this.quitting = true; this.state.flush(); });
    app.on('window-all-closed', () => { /* stay in tray */ });
    for (const sig of ['SIGTERM', 'SIGINT', 'SIGHUP'] as const) process.on(sig, () => this.quit());

    app.on('certificate-error', (event, _wc, url, _err, _cert, callback) => {
      if (this.cfg.ignore_certificate_errors && this.matcher.matches(url)) {
        event.preventDefault();
        callback(true);
      } else callback(false);
    });

    powerMonitor.on('resume', () => {
      if (this.cfg.reload_on_resume) setTimeout(() => this.win.webContents.reload(), 3000);
    });
  }
}

export function bundledIconPath(): string {
  return assetPath('assets', 'icons', '256x256.png');
}
