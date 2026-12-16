/*
 * Incoming-call popup: a small always-on-top window with the caller and
 * Answer / Decline buttons, shown while the softphone rings. The buttons
 * press the softphone's own buttons, so the headset keeps working as before
 * (answering on the headset closes this popup too, because the site closes
 * its call notification).
 */
import * as path from 'path';
import { BrowserWindow, ipcMain, NativeImage, screen } from 'electron';
import { assetPath } from './paths';
import { CallAction } from './calls';

export interface CallInfo { app: string; title: string; body: string; icon: NativeImage }

export class CallPopup {
  private win: BrowserWindow | null = null;
  private timer: NodeJS.Timeout | null = null;

  constructor(private onAction: (a: CallAction | 'open') => void) {
    ipcMain.on('call:act', (e, a: string) => {
      if (!this.win || e.sender !== this.win.webContents) return;
      if (a === 'answer' || a === 'decline' || a === 'open') {
        this.close();
        this.onAction(a);
      }
    });
  }

  isOpen() { return !!this.win && !this.win.isDestroyed(); }

  show(info: CallInfo) {
    const send = () => this.win?.webContents.send('call:info', {
      app: info.app, title: info.title, body: info.body,
      icon: info.icon.isEmpty() ? '' : info.icon.resize({ width: 96, height: 96, quality: 'best' }).toDataURL(),
    });
    if (this.isOpen()) { send(); this.armTimeout(); return; }
    const width = 380, height = 140;
    const area = screen.getPrimaryDisplay().workArea;
    const win = new BrowserWindow({
      width, height, x: area.x + area.width - width - 16, y: area.y + area.height - height - 16,
      frame: false, resizable: false, movable: true, minimizable: false, maximizable: false, fullscreenable: false,
      alwaysOnTop: true, skipTaskbar: true, show: false, title: `${info.app}: incoming call`,
      backgroundColor: '#1f2330',
      webPreferences: {
        preload: path.join(__dirname, 'preload', 'call-preload.js'),
        contextIsolation: true, sandbox: true, nodeIntegration: false,
      },
    });
    win.setAlwaysOnTop(true, 'screen-saver');
    win.setVisibleOnAllWorkspaces(true);
    win.on('closed', () => { if (this.win === win) this.win = null; });
    win.webContents.once('did-finish-load', () => { send(); win.showInactive(); });
    void win.loadFile(assetPath('renderer', 'call.html'));
    this.win = win;
    this.armTimeout();
  }

  /** Safety net: never leave a popup up after the call must have stopped ringing. */
  private armTimeout() {
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => this.close(), 90_000);
  }

  close() {
    if (this.timer) { clearTimeout(this.timer); this.timer = null; }
    const w = this.win;
    this.win = null;
    if (w && !w.isDestroyed()) w.destroy();
  }
}
