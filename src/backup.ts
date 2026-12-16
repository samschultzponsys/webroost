/*
 * Automatic backups: once a day, an export of every app (settings and icons,
 * the same file as Export…) is written to a folder you choose, such as a
 * synced cloud drive. Restoring is Import… on any computer. Logins are not
 * included: they are encrypted with this computer's keyring.
 *
 * Whichever WebRoost process is running (the manager or any app) makes the
 * backup when one is due, so it happens even if the manager is never opened.
 */
import * as fs from 'fs';
import * as path from 'path';
import { buildExport } from './transfer';
import { ensureDir, STATE_DIR } from './paths';

const SETTINGS_FILE = () => path.join(STATE_DIR, '_backup.json');
export const BACKUP_PREFIX = 'webroost-backup-';
const DAY = 24 * 3600_000;

export interface BackupSettings {
  /** Folder the backups go to; no folder = backups off. */
  dir?: string;
  /** How many daily backups to keep in that folder (default 14). */
  keep?: number;
  lastAt?: number;
  lastFile?: string;
  lastError?: string;
}

export function readBackupSettings(): BackupSettings {
  try { return JSON.parse(fs.readFileSync(SETTINGS_FILE(), 'utf8')); } catch { return {}; }
}

export function writeBackupSettings(s: BackupSettings): void {
  ensureDir(STATE_DIR);
  fs.writeFileSync(SETTINGS_FILE() + '.tmp', JSON.stringify(s, null, 2));
  fs.renameSync(SETTINGS_FILE() + '.tmp', SETTINGS_FILE());
}

/** File name for a backup taken at `now`: one per day, the newest wins. */
export function backupName(now = new Date()): string {
  const p = (n: number) => String(n).padStart(2, '0');
  return `${BACKUP_PREFIX}${now.getFullYear()}-${p(now.getMonth() + 1)}-${p(now.getDate())}.webroost`;
}

/** Of the backup files in a folder, the ones past the newest `keep` (only our own files). */
export function backupsToPrune(files: string[], keep: number): string[] {
  const ours = files.filter((f) => /^webroost-backup-\d{4}-\d\d-\d\d\.webroost$/.test(f)).sort().reverse();
  return ours.slice(Math.max(1, keep));
}

/** Write a backup now. Returns the file written. */
export function backupNow(): string {
  const s = readBackupSettings();
  if (!s.dir) throw new Error('Choose a backup folder first.');
  try {
    ensureDir(s.dir);
    const file = path.join(s.dir, backupName());
    const data = buildExport();
    fs.writeFileSync(file + '.tmp', JSON.stringify(data, null, 2));
    fs.renameSync(file + '.tmp', file);
    for (const old of backupsToPrune(fs.readdirSync(s.dir), s.keep ?? 14)) {
      try { fs.rmSync(path.join(s.dir, old), { force: true }); } catch { /* keep it */ }
    }
    writeBackupSettings({ ...readBackupSettings(), lastAt: Date.now(), lastFile: file, lastError: undefined });
    return file;
  } catch (e: any) {
    writeBackupSettings({ ...readBackupSettings(), lastError: `${new Date().toLocaleString()}: ${e?.message ?? e}` });
    throw e;
  }
}

/** Is a daily backup due? (A folder is set and the last one is a day old.) */
export function backupDue(s = readBackupSettings(), now = Date.now()): boolean {
  return !!s.dir && (!s.lastAt || now - s.lastAt >= DAY - 10 * 60_000);
}

/** Check every hour, from any WebRoost process, and back up when due. */
export function scheduleBackups(log: (msg: string) => void): void {
  const tick = () => {
    const before = readBackupSettings();
    if (!backupDue(before)) return;
    // Claim it first so several running apps don't all write at once.
    writeBackupSettings({ ...before, lastAt: Date.now() });
    try { log(`backup written: ${backupNow()}`); } catch (e) {
      log(`backup failed: ${e}`);
      // Try again in an hour (the folder may be a drive that isn't mounted yet).
      try { writeBackupSettings({ ...readBackupSettings(), lastAt: before.lastAt }); } catch { /* ignore */ }
    }
  };
  setTimeout(tick, 2 * 60_000 + Math.random() * 60_000);
  setInterval(tick, 3600_000 + Math.random() * 300_000);
}
