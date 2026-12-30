// Unit tests for the pure parts of webroost. Run with: npm test
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'webroost-test-'));
process.env.XDG_CONFIG_HOME = tmp;
process.env.XDG_DATA_HOME = path.join(tmp, 'data');

const { OriginMatcher, isSafeExternal } = require('../dist/origins');
const { parseUnread } = require('../dist/badge');
const config = require('../dist/config');

test('origin matching', () => {
  const m = new OriginMatcher(['https://outlook.office.com', 'https://*.microsoftonline.com', 'https://pbx.local:8088']);
  assert.ok(m.matches('https://outlook.office.com/mail/inbox'));
  assert.ok(m.matches('https://login.microsoftonline.com/common/oauth2'));
  assert.ok(m.matches('https://microsoftonline.com/'));
  assert.ok(m.matches('https://pbx.local:8088/login'));
  assert.ok(!m.matches('https://pbx.local/login'));
  assert.ok(!m.matches('http://outlook.office.com/'));
  assert.ok(!m.matches('https://evil-outlook.office.com.attacker.net/'));
  assert.ok(!m.matches('https://notmicrosoftonline.com/'));
  assert.ok(!m.matches('not a url'));
});

test('external url safety', () => {
  assert.ok(isSafeExternal('https://example.com'));
  assert.ok(isSafeExternal('mailto:a@b.c'));
  assert.ok(!isSafeExternal('file:///etc/passwd'));
  assert.ok(!isSafeExternal('javascript:alert(1)'));
});

test('unread parsing', () => {
  assert.strictEqual(parseUnread('(3) Inbox - Outlook'), 3);
  assert.strictEqual(parseUnread('Inbox (12) — Mail'), 12);
  assert.strictEqual(parseUnread('Claude'), 0);
  assert.strictEqual(parseUnread('Inbox - 5 unread', '(\\d+) unread'), 5);
});

test('config round trip keeps comments and hex ids', () => {
  config.ensureConfigFile();
  const file = path.join(tmp, 'webroost', 'apps.yaml');
  fs.writeFileSync(file, `# my comment\n- id: linkus\n  name: Linkus\n  url: https://pbx.example.com/\n  hid_devices: [{ vendorId: 0x6993 }]\n`);
  assert.strictEqual(config.loadApps()[0].hid_devices[0].vendorId, 0x6993);
  config.upsertApp({ id: 'claude', name: 'Claude', url: 'https://claude.ai', hid_devices: [{ vendorId: 0x0b0e, productId: 0x24 }] });
  const text = fs.readFileSync(file, 'utf8');
  assert.match(text, /# my comment/);
  assert.match(text, /vendorId: 0x6993/);
  assert.match(text, /vendorId: 0xb0e/);
  const apps = config.loadApps();
  assert.deepStrictEqual(apps.map((a) => a.id), ['linkus', 'claude']);
  const r = config.resolveApp(apps[0]);
  assert.deepStrictEqual(r.allowed_origins, ['https://pbx.example.com']);
  assert.ok(config.removeApp('claude'));
  assert.deepStrictEqual(config.loadApps().map((a) => a.id), ['linkus']);
});

test('config validation', () => {
  const file = path.join(tmp, 'webroost', 'apps.yaml');
  fs.writeFileSync(file, `- id: Bad Id\n  url: https://x.com\n`);
  assert.throws(() => config.loadApps(), /id/);
  fs.writeFileSync(file, `- id: a\n  url: nope\n`);
  assert.throws(() => config.loadApps(), /url/);
});

test('release version comparison (MAJOR.MINOR, .9 rolls over)', () => {
  const { isNewer, parseVersion } = require('../dist/updater');
  assert.deepStrictEqual(parseVersion('v1.2'), [1, 2]);
  assert.deepStrictEqual(parseVersion('1.2.0'), [1, 2]);
  assert.strictEqual(parseVersion('latest'), null);
  assert.ok(isNewer('v1.2', '1.1'));
  assert.ok(isNewer('v2.0', '1.9'));
  // Betas: 6.0-beta.N comes after 5.9 and before 6.0.
  const { isBeta, compareVersions } = require('../dist/updater');
  assert.deepStrictEqual(parseVersion('v6.0-beta.2'), [6, 0, 2]);
  assert.deepStrictEqual(parseVersion('6.0.0-beta.2'), [6, 0, 2]);
  assert.ok(isBeta('6.0-beta.1') && !isBeta('6.0'));
  assert.ok(isNewer('6.0-beta.1', '5.9'));
  assert.ok(isNewer('6.0-beta.2', '6.0-beta.1'));
  assert.ok(isNewer('6.0', '6.0-beta.9'));
  assert.ok(!isNewer('6.0-beta.3', '6.0'));
  assert.ok(!isNewer('5.9', '6.0-beta.1'));
  assert.strictEqual(compareVersions('6.0-beta.1', '6.0-beta.1'), 0);
  assert.ok(isNewer('v1.10', '1.9'));
  assert.ok(!isNewer('v1.1', '1.1'));
  assert.ok(!isNewer('v1.0', '1.1'));
  assert.ok(!isNewer('garbage', '1.1'));
});

test('icon recolouring and transparency detection', () => {
  const { recolor, dominantHue, hasTransparency, drawChip } = require('../dist/iconstyle');
  const W = 16;
  const bm = { data: Buffer.alloc(W * W * 4), width: W, height: W };
  // Opaque orange square (BGRA) with a transparent border.
  for (let y = 2; y < 14; y++) for (let x = 2; x < 14; x++) {
    const i = (y * W + x) * 4;
    bm.data[i] = 20; bm.data[i + 1] = 110; bm.data[i + 2] = 230; bm.data[i + 3] = 255;
  }
  assert.ok(hasTransparency(bm));
  const before = dominantHue(bm);
  assert.ok(before >= 15 && before <= 35, `orange hue, got ${before}`);
  recolor(bm, 215);
  const after = dominantHue(bm);
  assert.ok(after >= 205 && after <= 225, `blue after recolour, got ${after}`);
  assert.strictEqual(bm.data[3], 0, 'transparent pixels stay transparent');
  drawChip(bm, '2', [37, 99, 235]);
  const full = { data: Buffer.alloc(W * W * 4, 255), width: W, height: W };
  assert.ok(!hasTransparency(full));
});

test('click-to-call link parsing', () => {
  const { numberFromLink, findCallLink } = require('../dist/calls');
  assert.strictEqual(numberFromLink('callto:+12059797522'), '+12059797522');
  assert.strictEqual(numberFromLink('tel:+1-205-979-7522;ext=102'), '+12059797522');
  assert.strictEqual(numberFromLink('tel:%2B1%20(205)%20979-7522'), '+12059797522');
  assert.strictEqual(numberFromLink('callto://+12059797522'), '+12059797522');
  assert.strictEqual(numberFromLink('sip:102@pbx.example.com'), '102');
  assert.strictEqual(numberFromLink('tel:*97'), '*97');
  assert.strictEqual(findCallLink(['/app/bin/webroost', '--app', 'linkus', 'callto:+1205']), 'callto:+1205');
  assert.strictEqual(findCallLink(['--app', 'linkus', 'https://x']), null);
  assert.strictEqual(findCallLink(['sip:1@x'], ['tel']), null);
});

test('default link handler in mimeapps.list', () => {
  const { setDefaultCallHandler, clearCallHandler } = require('../dist/calls');
  const file = path.join(tmp, 'mimeapps.list');
  fs.writeFileSync(file, '[Default Applications]\ntext/html=firefox.desktop\nx-scheme-handler/tel=other.desktop;\n');
  setDefaultCallHandler('webroost-linkus.desktop', ['tel', 'callto']);
  let t = fs.readFileSync(file, 'utf8');
  assert.match(t, /text\/html=firefox\.desktop/);
  assert.match(t, /x-scheme-handler\/tel=webroost-linkus\.desktop;/);
  assert.match(t, /\[Added Associations\][^[]*x-scheme-handler\/callto=webroost-linkus\.desktop;/);
  clearCallHandler('webroost-linkus.desktop');
  t = fs.readFileSync(file, 'utf8');
  assert.doesNotMatch(t, /webroost-linkus/);
  assert.match(t, /text\/html=firefox\.desktop/);
});

test('update one-liners fetch the right package and verify it', () => {
  const { curlCommand, packageFile } = require('../dist/updater');
  assert.strictEqual(packageFile('flatpak', '2.2'), 'webroost-2.2-x86_64.flatpak');
  assert.strictEqual(packageFile('deb', '2.2'), 'webroost-2.2-amd64.deb');
  const f = curlCommand('flatpak', '2.2');
  assert.match(f, /releases\/download\/v2\.2\/webroost-2\.2-x86_64\.flatpak/);
  assert.match(f, /SHA256SUMS\.txt \| grep " webroost-2\.2-x86_64\.flatpak\$" \| sha256sum -c -/);
  assert.match(f, /&& flatpak install -y --user \.\/webroost-2\.2-x86_64\.flatpak && flatpak run --branch=stable io\.github\.samschultzponsys\.WebRoost --restart-all$/);
  assert.match(curlCommand('rpm', '2.2', { rpmTool: 'dnf' }), /sudo dnf install \.\/webroost-2\.2-x86_64\.rpm && webroost --restart-all$/);
  assert.match(curlCommand('pacman', '2.2'), /webroost-2\.2-x64\.pacman/);
});

test('import of an export file writes apps and icons', () => {
  const { parseExport, applyImport } = require('../dist/transfer');
  const { ICON_DIR } = require('../dist/paths');
  fs.writeFileSync(path.join(tmp, 'webroost', 'apps.yaml'), '[]\n'); // earlier tests leave a broken file
  assert.throws(() => parseExport(JSON.stringify({ format: 'webroost-export', apps: [{ id: 'ok', name: 'x', url: 'file:///etc' }] })), /invalid app/);
  assert.ok(parseExport(JSON.stringify({ format: 'pwa-pop-export', apps: [] })), 'PWA Pop exports still import');
  assert.throws(() => parseExport('{"apps":[]}'), /not a WebRoost export/);
  assert.throws(() => parseExport(JSON.stringify({ format: 'webroost-export', apps: [{ id: 'Bad ID', name: 'x', url: 'https://x' }] })), /invalid app/);
  const file = parseExport(JSON.stringify({
    format: 'webroost-export', version: 1, apps: [
      { id: 'imp-mail', name: 'Imported mail', url: 'https://mail.example.com', notify_on_unread: true },
      { id: 'imp-chat', name: 'Imported chat', url: 'https://chat.example.com' },
    ],
    icons: { 'imp-mail': { ext: 'png', data: Buffer.from('fakepng').toString('base64') } },
  }));
  const r = applyImport(file, false);
  assert.deepStrictEqual(r.written.map((a) => a.id), ['imp-mail', 'imp-chat']);
  const mail = config.loadApps().find((a) => a.id === 'imp-mail');
  assert.strictEqual(mail.notify_on_unread, true);
  assert.strictEqual(mail.icon, path.join(ICON_DIR, 'imp-mail.png'));
  assert.strictEqual(fs.readFileSync(mail.icon, 'utf8'), 'fakepng');
  // Existing apps are kept unless replacing was chosen.
  file.apps[1].name = 'Renamed';
  assert.deepStrictEqual(applyImport(file, false).skipped, ['imp-mail', 'imp-chat']);
  applyImport(file, true);
  assert.strictEqual(config.loadApps().find((a) => a.id === 'imp-chat').name, 'Renamed');
});

test('first start after the rename copies ~/.config/webtray to ~/.config/webroost', () => {
  const { migrateLegacyConfig, CONFIG_DIR, LEGACY_CONFIG_DIR } = require('../dist/paths');
  fs.rmSync(CONFIG_DIR, { recursive: true, force: true });
  fs.mkdirSync(path.join(LEGACY_CONFIG_DIR, 'profiles', 'outlook'), { recursive: true });
  fs.mkdirSync(path.join(LEGACY_CONFIG_DIR, 'icons'), { recursive: true });
  fs.writeFileSync(path.join(LEGACY_CONFIG_DIR, 'icons', 'outlook.png'), 'png');
  fs.writeFileSync(path.join(LEGACY_CONFIG_DIR, 'profiles', 'outlook', 'Cookies'), 'cookies');
  fs.symlinkSync('host-123', path.join(LEGACY_CONFIG_DIR, 'profiles', 'outlook', 'SingletonLock'));
  fs.writeFileSync(path.join(LEGACY_CONFIG_DIR, 'apps.yaml'),
    `- id: outlook\n  name: Outlook\n  url: https://outlook.office.com\n  icon: ${path.join(LEGACY_CONFIG_DIR, 'icons', 'outlook.png')}\n`);

  migrateLegacyConfig();

  const yaml = fs.readFileSync(path.join(CONFIG_DIR, 'apps.yaml'), 'utf8');
  assert.match(yaml, new RegExp(`icon: ${path.join(CONFIG_DIR, 'icons', 'outlook.png').replace(/[.*+?^${}()|[\]\\/]/g, '\\$&')}`));
  assert.strictEqual(fs.readFileSync(path.join(CONFIG_DIR, 'profiles', 'outlook', 'Cookies'), 'utf8'), 'cookies', 'logins come along');
  assert.ok(!fs.existsSync(path.join(CONFIG_DIR, 'profiles', 'outlook', 'SingletonLock')), 'Chromium lock files are not copied');
  assert.ok(fs.existsSync(path.join(LEGACY_CONFIG_DIR, 'MOVED-TO-WEBROOST.txt')));
  assert.ok(!fs.existsSync(path.join(CONFIG_DIR, '.migrating')));
  // Runs once: a second call changes nothing.
  fs.writeFileSync(path.join(CONFIG_DIR, 'apps.yaml'), '[]\n');
  migrateLegacyConfig();
  assert.strictEqual(fs.readFileSync(path.join(CONFIG_DIR, 'apps.yaml'), 'utf8'), '[]\n');
});

test('KWin minimize-to-tray script takes only our minimized windows off the taskbar', () => {
  const { scriptSource } = require('../dist/kwin');
  const src = scriptSource(['io.github.samschultzponsys.WebRoost.outlook']);
  const signal = () => { const fns = []; const s = (...a) => fns.forEach((f) => f(...a)); s.connect = (f) => fns.push(f); return s; };
  const win = (name, minimized = false) => { const w = { desktopFileName: name, minimized, skipTaskbar: false, minimizedChanged: signal() }; return w; };
  const outlook = win('io.github.samschultzponsys.WebRoost.outlook');
  const other = win('org.kde.konsole');
  const added = signal();
  const workspace = { windowList: () => [outlook, other], windowAdded: added };
  new Function('workspace', src)(workspace);
  outlook.minimized = true; outlook.minimizedChanged();
  assert.strictEqual(outlook.skipTaskbar, true, 'minimized: off the taskbar');
  outlook.minimized = false; outlook.minimizedChanged();
  assert.strictEqual(outlook.skipTaskbar, false, 'restored: back on the taskbar');
  other.minimized = true; other.minimizedChanged();
  assert.strictEqual(other.skipTaskbar, false, 'other apps untouched');
  const late = win('io.github.samschultzponsys.WebRoost.outlook.desktop', true);
  added(late);
  assert.strictEqual(late.skipTaskbar, true, 'windows opened later are tracked too');
});

test('phone-link default also goes into kde-mimeapps.list when KDE has one', () => {
  const { setDefaultCallHandler } = require('../dist/calls');
  const kde = path.join(tmp, 'kde-mimeapps.list');
  fs.writeFileSync(kde, '[Default Applications]\nx-scheme-handler/tel=org.kde.kdeconnect.handler.desktop;\n');
  const before = process.env.XDG_CURRENT_DESKTOP;
  process.env.XDG_CURRENT_DESKTOP = 'KDE';
  try {
    setDefaultCallHandler('io.github.samschultzponsys.WebRoost.linkus.desktop', ['tel']);
  } finally { process.env.XDG_CURRENT_DESKTOP = before; }
  assert.match(fs.readFileSync(kde, 'utf8'), /^x-scheme-handler\/tel=io\.github\.samschultzponsys\.WebRoost\.linkus\.desktop;$/m);
  assert.match(fs.readFileSync(path.join(tmp, 'mimeapps.list'), 'utf8'), /^x-scheme-handler\/tel=io\.github\.samschultzponsys\.WebRoost\.linkus\.desktop;$/m);
});

test('Google sign-in pages get a current Firefox identity', () => {
  const { firefoxUserAgent, GOOGLE_SIGNIN_HOSTS } = require('../dist/runtime');
  assert.strictEqual(firefoxUserAgent(Date.UTC(2025, 5, 24)), 'Mozilla/5.0 (X11; Linux x86_64; rv:140.0) Gecko/20100101 Firefox/140.0');
  assert.match(firefoxUserAgent(Date.UTC(2026, 10, 11)), /Firefox\/15\d\.0$/);
  assert.ok(GOOGLE_SIGNIN_HOSTS.test('accounts.google.com'));
  assert.ok(!GOOGLE_SIGNIN_HOSTS.test('claude.ai'));
  assert.ok(!GOOGLE_SIGNIN_HOSTS.test('mail.google.com'));
});

test('Windows helpers: icon files, file names, shortcut arguments', () => {
  const { pngToIco, safeFileName, winArgs, appUserModelId } = require('../dist/windows');
  const png = Buffer.from('\x89PNG\r\n\x1a\nfake', 'latin1');
  const ico = pngToIco(png);
  assert.strictEqual(ico.readUInt16LE(2), 1, 'icon type');
  assert.strictEqual(ico.readUInt16LE(4), 1, 'one image');
  assert.strictEqual(ico.readUInt32LE(6 + 8), png.length);
  assert.strictEqual(ico.readUInt32LE(6 + 12), 22, 'image right after the header');
  assert.ok(ico.subarray(22).equals(png));
  assert.strictEqual(safeFileName('Claude: Work/Home?'), 'Claude- Work-Home-');
  assert.strictEqual(safeFileName('  ...  '), 'App');
  assert.strictEqual(winArgs(['--app', 'claude-2', '--hidden']), '--app claude-2 --hidden');
  assert.strictEqual(winArgs(['C:\\Program Files\\x', '--app', 'a']), '"C:\\Program Files\\x" --app a');
  assert.strictEqual(appUserModelId('outlook'), 'io.github.samschultzponsys.WebRoost.outlook');
});

test('Flatpak metainfo lists the current release first', () => {
  const { release: current, beta } = require('../scripts/version');
  if (beta) return; // betas aren't listed; the last release stays first
  const release = current;
  const meta = fs.readFileSync(path.join(__dirname, '..', 'flatpak', 'io.github.samschultzponsys.WebRoost.metainfo.xml'), 'utf8');
  const first = meta.match(/<releases>\s*<release version="([^"]+)"/);
  assert.ok(first, 'metainfo has no <release> entries');
  assert.strictEqual(first[1], release,
    `metainfo's newest release is ${first[1]} but package.json is ${release}: run npm run version:bump instead of editing the version by hand`);
});

test('quiet hours: same-day and overnight ranges, weekends', () => {
  const { inQuietHours, parseClock } = require('../dist/quiet');
  const at = (d, h, m = 0) => new Date(2026, 11, d, h, m); // Dec 2026: 14th is a Monday
  assert.strictEqual(parseClock('18:00'), 1080);
  assert.strictEqual(parseClock('24:00'), null);
  const evening = { quiet_from: '18:00', quiet_to: '08:00' };
  assert.ok(inQuietHours(evening, at(14, 18, 0)));
  assert.ok(inQuietHours(evening, at(14, 23, 30)));
  assert.ok(inQuietHours(evening, at(15, 7, 59)));
  assert.ok(!inQuietHours(evening, at(15, 8, 0)));
  assert.ok(!inQuietHours(evening, at(14, 12, 0)));
  const lunch = { quiet_from: '12:00', quiet_to: '13:00' };
  assert.ok(inQuietHours(lunch, at(14, 12, 30)));
  assert.ok(!inQuietHours(lunch, at(14, 13, 0)));
  assert.ok(inQuietHours({ quiet_weekends: true }, at(19, 10)));  // Saturday
  assert.ok(inQuietHours({ quiet_weekends: true }, at(20, 10)));  // Sunday
  assert.ok(!inQuietHours({ quiet_weekends: true }, at(18, 10))); // Friday
  assert.ok(!inQuietHours({}, at(14, 3)));
});

test('signed-out detection: identity provider pages and the app\'s own login page', () => {
  const { isSignInPage } = require('../dist/signin');
  const m = new OriginMatcher(['https://outlook.office.com', 'https://na.myconnectwise.net']);
  assert.ok(isSignInPage('https://login.microsoftonline.com/common/oauth2/v2.0/authorize?client_id=x', m));
  assert.ok(isSignInPage('https://sso.connectwise.com/login', m));
  assert.ok(isSignInPage('https://na.myconnectwise.net/v4_6_release/login', m));
  assert.ok(isSignInPage('https://outlook.office.com/mail/', m, true), 'a login form on the app\'s own page');
  assert.ok(!isSignInPage('https://outlook.office.com/mail/inbox', m));
  assert.ok(!isSignInPage('https://example.com/news', m));
  assert.ok(!isSignInPage('about:blank', m));
});

test('incoming-call notifications', () => {
  const { isIncomingCall, callButtonScript } = require('../dist/calls');
  assert.ok(isIncomingCall('Incoming call', 'John Smith 102'));
  assert.ok(isIncomingCall('John Smith is calling', ''));
  assert.ok(isIncomingCall('Linkus', 'Call from +1 205 979 7522'));
  assert.ok(!isIncomingCall('Missed call', 'Call from 102'));
  assert.ok(!isIncomingCall('New voicemail', 'from 102'));
  assert.ok(!isIncomingCall('Inbox', 'Meeting notes'));
  // The page scripts must at least parse.
  new Function(`return ${callButtonScript('answer')}`);
  new Function(`return ${callButtonScript('decline', '#x')}`);
});

test('global hotkeys are validated as accelerators', () => {
  assert.ok(config.isAccelerator('Ctrl+Alt+O'));
  assert.ok(config.isAccelerator('Super+F5'));
  assert.ok(config.isAccelerator('Ctrl+Shift+/'));
  assert.ok(!config.isAccelerator('O'));
  assert.ok(!config.isAccelerator('Ctrl+'));
  assert.ok(!config.isAccelerator('Ctrl+Hello'));
  assert.ok(!config.isAccelerator('Banana+O'));
});

test('new-mail page scripts parse, and a popup can find its message row again', () => {
  const { TOP_UNREAD, openMessageScript } = require('../dist/runtime');
  new Function(`return ${TOP_UNREAD}`);
  const script = openMessageScript(['Jane Doe', 'Quote for "rack" \\ 2']);
  new Function(`return ${script}`);
  assert.ok(script.includes(JSON.stringify('Jane Doe|Quote for "rack" \\ 2')));
});

test('backups: one file per day, only our own old files are pruned', () => {
  const { backupName, backupsToPrune, backupDue } = require('../dist/backup');
  assert.strictEqual(backupName(new Date(2026, 0, 5)), 'webroost-backup-2026-01-05.webroost');
  const files = ['webroost-backup-2026-01-01.webroost', 'webroost-backup-2026-01-03.webroost',
    'webroost-backup-2026-01-02.webroost', 'notes.txt', 'webroost-backup-old.webroost'];
  assert.deepStrictEqual(backupsToPrune(files, 2), ['webroost-backup-2026-01-01.webroost']);
  assert.deepStrictEqual(backupsToPrune(files, 0), ['webroost-backup-2026-01-02.webroost', 'webroost-backup-2026-01-01.webroost']);
  assert.ok(!backupDue({}));
  assert.ok(backupDue({ dir: '/x' }));
  assert.ok(!backupDue({ dir: '/x', lastAt: Date.now() - 3600_000 }));
  assert.ok(backupDue({ dir: '/x', lastAt: Date.now() - 25 * 3600_000 }));
});

test('backups write an importable export to the chosen folder', () => {
  const { writeBackupSettings, backupNow, readBackupSettings } = require('../dist/backup');
  const { parseExport } = require('../dist/transfer');
  const dir = path.join(tmp, 'backups');
  config.upsertApp({ id: 'mail', name: 'Mail', url: 'https://mail.example.com' });
  writeBackupSettings({ dir, keep: 3 });
  const file = backupNow();
  assert.ok(file.startsWith(dir));
  assert.ok(parseExport(fs.readFileSync(file, 'utf8')).apps.length >= 1);
  assert.ok(readBackupSettings().lastAt > 0);
  config.removeApp('mail');
});

test('new settings round-trip through apps.yaml', () => {
  config.upsertApp({
    id: 'phone', name: 'Phone', url: 'https://pbx.example.com', call_popup: true, hotkey: 'Ctrl+Alt+L',
    quiet_from: '18:00', quiet_to: '08:00', quiet_weekends: true, color_scheme: 'dark', custom_css: '.ad { display: none }',
  });
  const a = config.loadApps().find((x) => x.id === 'phone');
  assert.strictEqual(a.hotkey, 'Ctrl+Alt+L');
  assert.strictEqual(a.color_scheme, 'dark');
  assert.strictEqual(a.quiet_to, '08:00');
  assert.ok(a.call_popup);
  assert.throws(() => config.upsertApp({ id: 'bad', name: 'Bad', url: 'https://x.com', quiet_from: '25:00' }), /quiet_from/);
  assert.throws(() => config.upsertApp({ id: 'bad', name: 'Bad', url: 'https://x.com', color_scheme: 'blue' }), /color_scheme/);
  config.removeApp('phone');
});

test('README shows the current version', () => {
  const { release, beta } = require('../scripts/version');
  if (beta) return; // the README shows the last release during a beta
  const readme = fs.readFileSync(path.join(__dirname, '..', 'README.md'), 'utf8');
  const shown = /Current version: <b>([\d.]+)<\/b>/.exec(readme);
  assert.ok(shown, 'README has no "Current version" line');
  assert.strictEqual(shown[1], release, 'README version is stale: run npm run version:bump instead of editing the version by hand');
});

test('Windows shortcuts are created, not only replaced', () => {
  // shell.writeShortcutLink(..., 'replace') fails when the .lnk doesn't exist yet.
  const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'windows.ts'), 'utf8');
  assert.match(src, /writeShortcutLink\(file, 'create'/);
  assert.doesNotMatch(src, /writeShortcutLink\([^)]*'replace'/);
});

test('Windows autostart uses the Run key, not a Startup shortcut with the same app ID', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'windows.ts'), 'utf8');
  const fn = src.slice(src.indexOf('export function winSetAutostart'), src.indexOf('export function winMigrateAutostart'));
  assert.match(fn, /setLoginItemSettings/);
  assert.doesNotMatch(fn, /writeShortcut\(/);
  assert.match(src, /app\.getPath\('appData'\)/);
});

test('Windows: the installer shortcut is given the manager identity', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'windows.ts'), 'utf8');
  assert.match(src, /writeShortcutLink\(f, 'update', \{ \.\.\.l, appUserModelId: MANAGER_AUMID \}\)/);
  const main = fs.readFileSync(path.join(__dirname, '..', 'src', 'main.ts'), 'utf8');
  assert.ok((main.match(/winFixManagerShortcut\(\)/g) || []).length >= 2);
});

test('version bumps: release, beta, next beta, final', () => {
  const { execFileSync } = require('child_process');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wr-bump-'));
  fs.mkdirSync(path.join(tmp, 'scripts')); fs.mkdirSync(path.join(tmp, 'flatpak'));
  fs.copyFileSync(path.join(__dirname, '..', 'scripts', 'bump.js'), path.join(tmp, 'scripts', 'bump.js'));
  fs.copyFileSync(path.join(__dirname, '..', 'scripts', 'version.js'), path.join(tmp, 'scripts', 'version.js'));
  fs.writeFileSync(path.join(tmp, 'package.json'), JSON.stringify({ version: '5.9.0' }));
  fs.writeFileSync(path.join(tmp, 'CHANGELOG.md'), '# Changelog\n\n## [Unreleased]\n');
  fs.writeFileSync(path.join(tmp, 'README.md'), 'Current version: <b>5.9</b>\n');
  fs.writeFileSync(path.join(tmp, 'flatpak', 'io.github.samschultzponsys.WebRoost.metainfo.xml'), '<releases>\n</releases>\n');
  const bump = (...a) => execFileSync(process.execPath, [path.join(tmp, 'scripts', 'bump.js'), ...a]);
  const ver = () => execFileSync(process.execPath, [path.join(tmp, 'scripts', 'version.js')]).toString();
  bump('--beta'); assert.strictEqual(ver(), '6.0-beta.1');
  bump('--beta'); assert.strictEqual(ver(), '6.0-beta.2');
  assert.match(fs.readFileSync(path.join(tmp, 'README.md'), 'utf8'), /<b>5\.9<\/b>/, 'betas leave the README alone');
  bump('--final'); assert.strictEqual(ver(), '6.0');
  assert.match(fs.readFileSync(path.join(tmp, 'README.md'), 'utf8'), /<b>6\.0<\/b>/);
  assert.match(fs.readFileSync(path.join(tmp, 'flatpak', 'io.github.samschultzponsys.WebRoost.metainfo.xml'), 'utf8'), /version="6\.0"/);
  bump(); assert.strictEqual(ver(), '6.1');
  fs.rmSync(tmp, { recursive: true, force: true });
});

test('overlay messages: request/reply, one host at a time, leftover sockets replaced', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wr-sock-'));
  const old = process.env.XDG_RUNTIME_DIR;
  process.env.XDG_RUNTIME_DIR = tmp;
  try {
    const ipc = require('../dist/overlay-ipc');
    assert.strictEqual(ipc.socketPath('app-outlook'), path.join(tmp, 'webroost', 'app-outlook.sock'));
    const a = await ipc.serve('overlay', (m) => (m.cmd === 'ping' ? { ok: true, who: 'a' } : { echo: m.x }), true);
    assert.ok(a, 'first host listens');
    assert.deepStrictEqual(await ipc.request('overlay', { cmd: 'echo', x: 42 }), { echo: 42 });
    assert.strictEqual(await ipc.serve('overlay', () => ({}), true), null, 'a second host gives way to a live one');
    await assert.rejects(ipc.request('nobody', { cmd: 'ping' }, 300));
    const failing = await ipc.serve('app-x', () => { throw new Error('boom'); });
    await assert.rejects(ipc.request('app-x', { cmd: 'info' }), /boom/);
    ipc.unserve(failing, 'app-x');
    ipc.unserve(a, 'overlay');
    assert.ok(!fs.existsSync(ipc.socketPath('overlay')), 'socket removed on stop');
    // A crashed host leaves its socket file behind: the next one takes over.
    fs.writeFileSync(ipc.socketPath('overlay'), '');
    const b = await ipc.serve('overlay', () => ({ who: 'b' }), true);
    assert.ok(b);
    assert.deepStrictEqual(await ipc.request('overlay', { cmd: 'x' }), { who: 'b' });
    ipc.unserve(b, 'overlay');
    // Settings: off by default, Ctrl+Alt+Space unless changed.
    assert.strictEqual(ipc.overlayHotkey({}), 'Ctrl+Alt+Space');
    assert.strictEqual(ipc.overlayHotkey({ hotkey: 'Ctrl+Alt+G' }), 'Ctrl+Alt+G');
  } finally {
    if (old === undefined) delete process.env.XDG_RUNTIME_DIR; else process.env.XDG_RUNTIME_DIR = old;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('overlay layout: centered app window and tab strip', () => {
  const { overlayBounds, barBounds } = require('../dist/overlay');
  assert.deepStrictEqual(overlayBounds({ x: 0, y: 0, width: 1920, height: 1040 }), { x: 96, y: 52, width: 1728, height: 936 });
  assert.deepStrictEqual(overlayBounds({ x: 1920, y: 0, width: 2560, height: 1400 }, 0.5), { x: 2560, y: 350, width: 1280, height: 700 });
  const b = barBounds(4, 1728, 900);
  assert.strictEqual(b.height, 52);
  assert.strictEqual(b.x, Math.round((1728 - b.width) / 2));
  assert.ok(b.y + b.height <= 900 && b.width <= 1728 - 24);
  assert.ok(barBounds(20, 800, 600).width <= 800 - 24, 'many tabs never overflow the window');
});

test('menu icons get a new file name when the picture changes (menus cache by path)', () => {
  const desktop = require('../dist/desktop');
  const { ICON_DIR } = require('../dist/paths');
  fs.mkdirSync(ICON_DIR, { recursive: true });
  const src = path.join(ICON_DIR, 'iconapp.png');
  fs.copyFileSync(path.join(__dirname, '..', 'assets', 'icons', '64x64.png'), src);
  fs.writeFileSync(path.join(ICON_DIR, 'iconapp.menu.png'), 'old styled icon from before');
  const app = { id: 'iconapp', name: 'Icon app', url: 'https://example.com/' };
  const first = desktop.stableIcon(app);
  assert.match(path.basename(first), /^iconapp\.menu-[0-9a-f]{10}\.png$/);
  assert.strictEqual(desktop.stableIcon(app), first, 'same picture, same name');
  assert.ok(!fs.existsSync(path.join(ICON_DIR, 'iconapp.menu.png')), 'the old fixed-name icon is removed');
  fs.copyFileSync(path.join(__dirname, '..', 'assets', 'icons', '128x128.png'), src);
  const second = desktop.stableIcon(app);
  assert.notStrictEqual(second, first, 'new picture, new name');
  assert.ok(fs.existsSync(second) && !fs.existsSync(first), 'only the current menu icon is kept');
  assert.ok(fs.existsSync(src), "the app's own icon is never removed");
});
