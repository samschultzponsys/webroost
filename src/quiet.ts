/*
 * Quiet hours per app: no popups (site notifications, new-mail popups,
 * WebRoost's own notices) outside working hours, while the tray badge keeps
 * counting. Set with quiet_from / quiet_to ("18:00" / "08:00", may cross
 * midnight) and quiet_weekends.
 */

export interface QuietSettings {
  quiet_from?: string;
  quiet_to?: string;
  quiet_weekends?: boolean;
}

/** "18:00" -> minutes after midnight, or null when it isn't a valid HH:MM. */
export function parseClock(s: string | undefined): number | null {
  const m = /^\s*(\d{1,2}):(\d{2})\s*$/.exec(s ?? '');
  if (!m) return null;
  const h = Number(m[1]), min = Number(m[2]);
  if (h > 23 || min > 59) return null;
  return h * 60 + min;
}

/** Is `now` (local time) inside this app's quiet hours? */
export function inQuietHours(q: QuietSettings, now = new Date()): boolean {
  const day = now.getDay();
  if (q.quiet_weekends && (day === 0 || day === 6)) return true;
  const from = parseClock(q.quiet_from), to = parseClock(q.quiet_to);
  if (from == null || to == null || from === to) return false;
  const t = now.getHours() * 60 + now.getMinutes();
  // 08:00-17:00 is the same day; 18:00-08:00 runs past midnight.
  return from < to ? t >= from && t < to : t >= from || t < to;
}
