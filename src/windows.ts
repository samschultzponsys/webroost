/*
 * Windows integration: what .desktop files, autostart entries and
 * mimeapps.list do on Linux.
 *  - Each app gets a Start menu shortcut (Programs\WebRoost apps\<Name>.lnk)
 *    carrying its own AppUserModelID. Windows uses that ID for the app's own
 *    taskbar button and icon, and only shows its notifications (toasts) with
 *    a matching shortcut in the Start menu.
 *  - Autostart is a per-app value under HKCU\...\Run (with --hidden). Older
 *    versions used a Startup-folder shortcut with the same AppUserModelID,
 *    which can make Windows hide the app from Start; those are removed.
 *  - tel:/callto:/sip: are registered for the phone app under HKCU\Software\Classes.
 */
import * as fs from 'fs';
import * as path from 'path';
import { app, shell } from 'electron';
import type { AppConfig } from './config';
import { ensureDir, launcherCommand } from './paths';

export const appUserModelId = (id: string) => `io.github.samschultzponsys.WebRoost.${id}`;

// The real Roaming folder (Known Folder), not %APPDATA%, which can differ
// when the profile is redirected.
const roaming = () => { try { return app.getPath('appData'); } catch { return process.env.APPDATA || ''; } };
const programs = () => path.join(roaming(), 'Microsoft', 'Windows', 'Start Menu', 'Programs');
export const appsFolder = () => path.join(programs(), 'WebRoost apps');
export const startupFolder = () => path.join(programs(), 'Startup');

/** A name Windows accepts as a file name. */
export function safeFileName(name: string): string {
  return name.replace(/[<>:"/\\|?*\x00-\x1f]/g, '-').replace(/[. ]+$/, '').trim() || 'App';
}

/** Arguments for a shortcut or registry command line (Windows quoting). */
export function winArgs(args: string[]): string {
  return args.map((a) => (/^[^\s"]+$/.test(a) ? a : `"${a.replace(/"/g, '\\"')}"`)).join(' ');
}

/** ICO file holding one 256 px PNG (understood by Windows Vista and later). */
export function pngToIco(png: Buffer): Buffer {
  const header = Buffer.alloc(6);
  header.writeUInt16LE(0, 0); header.writeUInt16LE(1, 2); header.writeUInt16LE(1, 4);
  const entry = Buffer.alloc(16);
  entry.writeUInt8(0, 0); entry.writeUInt8(0, 1); // 0 = 256 px
  entry.writeUInt8(0, 2); entry.writeUInt8(0, 3);
  entry.writeUInt16LE(1, 4); entry.writeUInt16LE(32, 6);
  entry.writeUInt32LE(png.length, 8); entry.writeUInt32LE(22, 12);
  return Buffer.concat([header, entry, png]);
}

/** Shortcuts in `dir` that start app `id`. */
function shortcutsFor(dir: string, id: string): string[] {
  let names: string[] = [];
  try { names = fs.readdirSync(dir).filter((n) => n.toLowerCase().endsWith('.lnk')); } catch { return []; }
  const want = new RegExp(`(^|\\s)--app\\s+"?${id.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}"?(\\s|$)`);
  return names.map((n) => path.join(dir, n)).filter((f) => {
    try { return want.test(shell.readShortcutLink(f).args || ''); } catch { return false; }
  });
}

function writeShortcut(file: string, app2: AppConfig, iconPng: string, extraArgs: string[]): void {
  const [target, ...pre] = launcherCommand();
  let icon: string | undefined;
  try {
    icon = iconPng.replace(/\.png$/i, '') + '.ico';
    fs.writeFileSync(icon, pngToIco(fs.readFileSync(iconPng)));
  } catch { icon = undefined; }
  ensureDir(path.dirname(file));
  // 'create' writes a new shortcut (or overwrites one). 'replace' only
  // overwrites an existing shortcut, so it silently failed for new ones.
  const ok = shell.writeShortcutLink(file, 'create', {
    target,
    args: winArgs([...pre, '--app', app2.id, ...extraArgs]),
    description: `${app2.name} — runs in the tray with WebRoost`,
    appUserModelId: appUserModelId(app2.id),
    ...(icon ? { icon, iconIndex: 0 } : {}),
  });
  if (!ok) throw new Error(`Windows refused to create the shortcut ${file}`);
  console.log(`[webroost] Start menu shortcut: ${file}`);
}

/** Registry value name of an app's login item. */
const runName = (id: string) => `WebRoost ${id}`;
function loginItem(app2: { id: string }) {
  const [target, ...pre] = launcherCommand();
  return { path: target, args: [...pre, '--app', app2.id, '--hidden'], name: runName(app2.id) };
}

function autostartOn(id: string): boolean {
  try {
    const it = loginItem({ id });
    return app.getLoginItemSettings({ path: it.path, args: it.args }).launchItems
      .some((l) => l.name === it.name && l.enabled !== false);
  } catch { return false; }
}

export function winIsInstalled(id: string) {
  return { menu: shortcutsFor(appsFolder(), id).length > 0, autostart: autostartOn(id) || shortcutsFor(startupFolder(), id).length > 0 };
}

export function winSetAutostart(app2: AppConfig, _iconPng: string, enabled: boolean): string | null {
  for (const f of shortcutsFor(startupFolder(), app2.id)) fs.rmSync(f, { force: true });
  const it = loginItem(app2);
  app.setLoginItemSettings({ openAtLogin: enabled, enabled, path: it.path, args: it.args, name: it.name });
  if (enabled && !autostartOn(app2.id)) console.warn(`[webroost] could not confirm the startup entry ${it.name}`);
  return enabled ? `HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run\\${it.name}` : null;
}

export const MANAGER_AUMID = 'io.github.samschultzponsys.WebRoost';

/**
 * Give the installer's "WebRoost" Start menu shortcut its own app identity.
 * Without one, Windows can file it under an app's identity (it learns it from
 * the running webroost.exe), and Start then shows one "WebRoost" entry in
 * place of that app's shortcut, which disappears from Start and search.
 */
export function winFixManagerShortcut(): string[] {
  const fixed: string[] = [];
  const exe = path.resolve(process.execPath).toLowerCase();
  let names: string[] = [];
  try { names = fs.readdirSync(programs()).filter((n) => n.toLowerCase().endsWith('.lnk')); } catch { return fixed; }
  for (const n of names) {
    const f = path.join(programs(), n);
    try {
      const l = shell.readShortcutLink(f);
      if (path.resolve(l.target || '').toLowerCase() !== exe || /(^|\s)--app(\s|$)/.test(l.args || '')) continue;
      if (l.appUserModelId === MANAGER_AUMID) continue;
      if (shell.writeShortcutLink(f, 'update', { ...l, appUserModelId: MANAGER_AUMID })) fixed.push(f);
    } catch { /* not ours or unreadable */ }
  }
  return fixed;
}

/** Move an older Startup-folder shortcut to the Run key (it could hide the app from Start). */
export function winMigrateAutostart(app2: AppConfig): void {
  if (shortcutsFor(startupFolder(), app2.id).length) winSetAutostart(app2, '', true);
}

/** Register (or with an empty list, unregister) this app for tel:/callto:/sip: links. */
export function winSetSchemes(app2: AppConfig, schemes: string[]): void {
  const [exe, ...pre] = launcherCommand();
  for (const s of ['tel', 'callto', 'sip']) {
    const args = [...pre, '--app', app2.id];
    if (schemes.includes(s)) app.setAsDefaultProtocolClient(s, exe, args);
    else if (app.isDefaultProtocolClient(s, exe, args)) app.removeAsDefaultProtocolClient(s, exe, args);
  }
}

export function winInstallApp(app2: AppConfig, iconPng: string, autostart: boolean, schemes: string[]) {
  for (const f of shortcutsFor(appsFolder(), app2.id)) fs.rmSync(f, { force: true });
  const file = path.join(appsFolder(), `${safeFileName(app2.name)}.lnk`);
  writeShortcut(file, app2, iconPng, []);
  try { winSetSchemes(app2, schemes); } catch (e) { console.warn('[webroost] could not register the link handler', e); }
  return { desktop: file, autostart: winSetAutostart(app2, iconPng, autostart) };
}

export function winUninstallApp(id: string): string[] {
  const removed = [...shortcutsFor(appsFolder(), id), ...shortcutsFor(startupFolder(), id)];
  for (const f of removed) fs.rmSync(f, { force: true });
  try {
    const it = loginItem({ id });
    if (autostartOn(id)) { app.setLoginItemSettings({ openAtLogin: false, path: it.path, args: it.args, name: it.name }); removed.push(`HKCU Run\\${it.name}`); }
  } catch { /* ignore */ }
  try { winSetSchemes({ id, name: id, url: '' } as AppConfig, []); } catch { /* ignore */ }
  return removed;
}
