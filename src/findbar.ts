/*
 * Ctrl+F: a small find bar in the top-right corner of an app window, like a
 * browser's. It is its own little page (renderer/find.html) laid over the
 * site, so the site's layout and scripts are never touched.
 */
import * as path from 'path';
import { BrowserWindow, ipcMain, WebContents, WebContentsView } from 'electron';
import { assetPath } from './paths';

const WIDTH = 380, HEIGHT = 46, MARGIN = 10;

export class FindBar {
  private view: WebContentsView | null = null;
  private open = false;
  private last = '';
  private listeners: [string, (...a: any[]) => void][] = [];

  constructor(private win: BrowserWindow, private target: WebContents) {
    target.on('found-in-page', (_e, r) => {
      if (this.view && !this.view.webContents.isDestroyed()) this.view.webContents.send('find:result', r.activeMatchOrdinal, r.matches);
    });
    target.on('did-start-navigation', (d) => { if (d.isMainFrame && !d.isSameDocument) this.close(); });
    win.on('resize', () => this.place());
    win.on('closed', () => {
      // Pop-up windows come and go: don't keep their listeners around.
      for (const [ch, fn] of this.listeners) ipcMain.removeListener(ch, fn);
      this.listeners = [];
      this.view = null;
    });
  }

  private ensureView(): WebContentsView {
    if (this.view) return this.view;
    const view = new WebContentsView({
      webPreferences: {
        preload: path.join(__dirname, 'preload', 'find-preload.js'),
        contextIsolation: true, sandbox: true, nodeIntegration: false,
      },
    });
    view.setBackgroundColor('#00000000');
    const own = (e: Electron.IpcMainEvent) => e.sender === view.webContents;
    const query = (e: Electron.IpcMainEvent, text: string, forward: boolean) => { if (own(e)) this.find(String(text), !!forward); };
    const close = (e: Electron.IpcMainEvent) => { if (own(e)) this.close(); };
    ipcMain.on('find:query', query);
    ipcMain.on('find:close', close);
    this.listeners.push(['find:query', query], ['find:close', close]);
    void view.webContents.loadFile(assetPath('renderer', 'find.html'));
    this.win.contentView.addChildView(view);
    this.view = view;
    return view;
  }

  private place() {
    if (!this.view || this.win.isDestroyed()) return;
    const [w] = this.win.getContentSize();
    const width = Math.min(WIDTH, Math.max(200, w - 2 * MARGIN));
    this.view.setBounds({ x: Math.max(0, w - width - MARGIN), y: MARGIN, width, height: HEIGHT });
  }

  show() {
    const view = this.ensureView();
    this.open = true;
    this.place();
    view.setVisible(true);
    view.webContents.focus();
    const ready = () => view.webContents.send('find:open', this.last);
    if (view.webContents.isLoading()) view.webContents.once('did-finish-load', ready); else ready();
  }

  isOpen() { return this.open; }

  private find(text: string, forward: boolean) {
    if (this.target.isDestroyed()) return;
    if (!text) { this.target.stopFindInPage('clearSelection'); this.view?.webContents.send('find:result', 0, 0); this.last = ''; return; }
    const next = text === this.last;
    this.last = text;
    this.target.findInPage(text, { forward, findNext: !next });
  }

  close() {
    if (!this.open) return;
    this.open = false;
    if (!this.target.isDestroyed()) this.target.stopFindInPage('keepSelection');
    if (this.view) this.view.setVisible(false);
    if (!this.target.isDestroyed()) this.target.focus();
  }
}
