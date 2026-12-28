/*
 * Update checks and installs.
 *
 * Every install flavour checks GitHub Releases (at most every 12 h). Installing
 * happens inside the app (the terminal commands in the guide are a fallback):
 *   Flatpak             the Flatpak portal installs it from the WebRoost
 *                       repository; failing that, the verified .flatpak file is
 *                       opened in the software center (Discover) to install
 *   AppImage            download, verify SHA-256, replace the AppImage file
 *   tar.gz              download, verify, unpack next to this copy and swap folders
 *   rpm / deb / pacman  download, verify SHA-256, install with pkexec + dnf/apt/pacman
 *   Windows             download, verify, run the installer silently
 * Flatpak, AppImage and tar.gz installs update automatically (no password
 * needed); the others ask with one click. Running apps restart onto the new
 * version when they're not in use.
 */
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { execFile, spawn } from 'child_process';
import { app, net, shell } from 'electron';
import { portalUpdate } from './flatpak-update';
import { ensureDir, flatpakBranch, IN_FLATPAK, releaseVersion, STATE_DIR } from './paths';

export const REPO = 'samschultzponsys/webroost';
const CHECK_INTERVAL_MS = 12 * 60 * 60 * 1000;
const STATE_FILE = path.join(STATE_DIR, '_updates.json');

export type InstallKind = 'flatpak' | 'appimage' | 'rpm' | 'deb' | 'pacman' | 'nsis' | 'manual' | 'dev';

export interface UpdateInfo {
  current: string;
  latest: string | null;
  available: boolean;
  kind: InstallKind;
  canInstall: boolean;
  releaseUrl: string | null;
  notes: string;
  checkedAt: number;
  error?: string;
}

interface UpdateState {
  lastCheck?: number;
  latest?: string;
  releaseUrl?: string;
  notes?: string;
  assets?: Record<string, string>; // name -> download url
  notified?: string;
  autoCheck?: boolean;
  /** Install updates by themselves (default on). */
  autoInstall?: boolean;
  /** Version an automatic install was last attempted for (once per version). */
  autoTried?: string;
  /** Also offer beta versions (GitHub pre-releases). Off by default. */
  beta?: boolean;
}

function readState(): UpdateState {
  try { return JSON.parse(fs.readFileSync(STATE_FILE, 'utf8')); } catch { return {}; }
}
function writeState(s: UpdateState) {
  ensureDir(STATE_DIR);
  fs.writeFileSync(STATE_FILE + '.tmp', JSON.stringify(s, null, 2));
  fs.renameSync(STATE_FILE + '.tmp', STATE_FILE);
}

/**
 * "v1.10" -> [1, 10]; "6.0-beta.2" -> [6, 0, 2]. Returns null for anything
 * that isn't MAJOR.MINOR[.x][-beta.N].
 */
export function parseVersion(v: string): [number, number] | [number, number, number] | null {
  const m = /^v?(\d+)\.(\d+)(?:\.\d+)?(?:-beta\.(\d+))?$/.exec(v.trim());
  if (!m) return null;
  return m[3] ? [Number(m[1]), Number(m[2]), Number(m[3])] : [Number(m[1]), Number(m[2])];
}
/** True for a beta version (6.0-beta.1). */
export function isBeta(v: string): boolean { return (parseVersion(v)?.length ?? 0) === 3; }
/** Negative, 0 or positive like a sort comparator; a release is newer than its betas. */
export function compareVersions(a: string, b: string): number {
  const x = parseVersion(a), y = parseVersion(b);
  if (!x || !y) return 0;
  if (x[0] !== y[0]) return x[0] - y[0];
  if (x[1] !== y[1]) return x[1] - y[1];
  return (x[2] ?? Infinity) === (y[2] ?? Infinity) ? 0 : (x[2] ?? Infinity) > (y[2] ?? Infinity) ? 1 : -1;
}
export function isNewer(candidate: string, current: string): boolean {
  return compareVersions(candidate, current) > 0;
}

function run(cmd: string, args: string[]): Promise<boolean> {
  return new Promise((resolve) => execFile(cmd, args, { timeout: 5000 }, (err) => resolve(!err)));
}

let kindCache: InstallKind | null = null;
export async function installKind(): Promise<InstallKind> {
  if (kindCache) return kindCache;
  let kind: InstallKind = 'manual';
  if (!app.isPackaged) kind = 'dev';
  else if (process.platform === 'win32') kind = 'nsis';
  else if (IN_FLATPAK) kind = 'flatpak';
  else if (process.env.APPIMAGE) kind = 'appimage';
  else {
    const exe = fs.realpathSync(process.execPath);
    if (await run('rpm', ['-qf', exe])) kind = 'rpm';
    else if (await run('dpkg', ['-S', exe])) kind = 'deb';
    else if (await run('pacman', ['-Qo', exe])) kind = 'pacman';
  }
  kindCache = kind;
  return kind;
}

function assetName(kind: InstallKind, v: string): string | null {
  switch (kind) {
    case 'appimage': return `webroost-${v}-x86_64.AppImage`;
    case 'rpm': return `webroost-${v}-x86_64.rpm`;
    case 'deb': return `webroost-${v}-amd64.deb`;
    case 'pacman': return `webroost-${v}-x64.pacman`;
    case 'nsis': return `webroost-${v}-x64-setup.exe`;
    case 'flatpak': return `webroost-${v}-x86_64.flatpak`;
    case 'manual': return `webroost-${v}-x64.tar.gz`;
    default: return null;
  }
}

/** Folder of an unpacked tar.gz install, if WebRoost may replace it (its parent is writable). */
function manualDir(): string | null {
  try {
    const dir = path.dirname(fs.realpathSync(process.execPath));
    fs.accessSync(path.dirname(dir), fs.constants.W_OK);
    fs.accessSync(dir, fs.constants.W_OK);
    return dir;
  } catch { return null; }
}

function canInstall(kind: InstallKind): boolean {
  if (kind === 'manual') return !!manualDir();
  return kind === 'appimage' || kind === 'rpm' || kind === 'deb' || kind === 'pacman' || kind === 'nsis' || kind === 'flatpak';
}

/** Installs that can update without asking (no password, no installer window, nothing closed). */
export function updatesSilently(kind: InstallKind, version?: string): boolean {
  // Flatpak betas aren't in the WebRoost repository: they open in the software center.
  if (kind === 'flatpak' && version && isBeta(version)) return false;
  return kind === 'flatpak' || kind === 'appimage' || kind === 'manual';
}

function info(s: UpdateState, kind: InstallKind, error?: string): UpdateInfo {
  const current = releaseVersion();
  const latest = s.latest ?? null;
  const available = !!latest && isNewer(latest, current);
  return {
    current, latest, available, kind,
    canInstall: available && canInstall(kind) && !!s.assets?.[assetName(kind, latest!) ?? ''],
    releaseUrl: s.releaseUrl ?? null, notes: s.notes ?? '', checkedAt: s.lastCheck ?? 0, error,
  };
}

async function fetchJson(url: string): Promise<any> {
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), 15000);
  try {
    const res = await net.fetch(url, { signal: ctl.signal, headers: { Accept: 'application/vnd.github+json' } });
    if (!res.ok) throw new Error(`GitHub answered ${res.status}`);
    return await res.json();
  } finally { clearTimeout(t); }
}

/** Ask GitHub for the newest release. `force` ignores the 12 h interval. */
export async function checkForUpdates(force = false): Promise<UpdateInfo> {
  const kind = await installKind();
  const s = readState();
  if (!force && s.lastCheck && Date.now() - s.lastCheck < CHECK_INTERVAL_MS) return info(s, kind);
  try {
    // Pick the highest MAJOR.MINOR among published releases rather than
    // GitHub's "latest" flag, which follows publish order.
    const list: any[] = await fetchJson(`https://api.github.com/repos/${REPO}/releases?per_page=30`);
    let rel: any = null;
    let v: string | null = null;
    for (const r of list) {
      if (r.draft) continue;
      const tag = String(r.tag_name ?? '').replace(/^v/, '');
      if (!parseVersion(tag)) continue;
      // Betas only for those who asked for them (published as pre-releases).
      if ((r.prerelease || isBeta(tag)) && !s.beta) continue;
      if (!v || isNewer(tag, v)) { v = tag; rel = r; }
    }
    if (!v || !rel) throw new Error('no published releases found');
    s.latest = v;
    s.releaseUrl = rel.html_url;
    s.notes = String(rel.body ?? '').split('\n### Downloads')[0].trim();
    s.assets = Object.fromEntries((rel.assets ?? []).map((a: any) => [a.name, a.browser_download_url]));
    s.lastCheck = Date.now();
    writeState(s);
    return info(s, kind);
  } catch (e: any) {
    return info(s, kind, e?.message ?? String(e));
  }
}

export function autoCheckEnabled(): boolean { return readState().autoCheck !== false; }
export function setAutoCheck(on: boolean) { const s = readState(); s.autoCheck = on; writeState(s); }
export function betaEnabled(): boolean { return readState().beta === true; }
/** Turn beta versions on or off; the next check (forced) uses the new channel. */
export function setBeta(on: boolean) { const s = readState(); s.beta = on; s.lastCheck = 0; writeState(s); }
export function autoInstallEnabled(): boolean { return readState().autoInstall !== false; }
export function setAutoInstall(on: boolean) { const s = readState(); s.autoInstall = on; writeState(s); }

/**
 * Claim the automatic install of `version` for this process. True for exactly
 * one caller per version, so several running apps don't all install it.
 */
export function claimAutoInstall(version: string): boolean {
  const s = readState();
  if (s.autoTried === version) return false;
  s.autoTried = version;
  writeState(s);
  return true;
}

/**
 * Check in the background and call `notify` once per new version across all
 * webroost processes (the version is recorded in the shared state file).
 */
export async function backgroundCheck(notify: (u: UpdateInfo) => void): Promise<void> {
  if (!autoCheckEnabled() || !app.isPackaged) return;
  const u = await checkForUpdates(false);
  if (!u.available || !u.latest) return;
  const s = readState();
  if (s.notified === u.latest) return;
  s.notified = u.latest;
  writeState(s);
  notify(u);
}

/**
 * The update state with download links from GitHub right now. Old releases
 * are deleted when a new one is published, so links remembered from an
 * earlier check can point at files that are gone (404).
 */
async function freshState(): Promise<UpdateState> {
  await checkForUpdates(true); // on failure (offline) the remembered links are kept
  return readState();
}

async function download(url: string, dest: string, onProgress?: (p: number) => void): Promise<void> {
  const res = await net.fetch(url);
  if (!res.ok || !res.body) throw new Error(`download failed (${res.status})`);
  const total = Number(res.headers.get('content-length') ?? 0);
  const out = fs.createWriteStream(dest);
  const reader = res.body.getReader();
  let got = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      got += value.length;
      if (!out.write(Buffer.from(value))) await new Promise<void>((r) => out.once('drain', () => r()));
      if (total && onProgress) onProgress(got / total);
    }
  } finally {
    await new Promise<void>((r) => out.end(() => r()));
  }
}

function sha256(file: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const h = crypto.createHash('sha256');
    fs.createReadStream(file).on('data', (d) => h.update(d)).on('end', () => resolve(h.digest('hex'))).on('error', reject);
  });
}

async function verify(file: string, name: string, assets: Record<string, string>) {
  const sumsUrl = assets['SHA256SUMS.txt'];
  if (!sumsUrl) throw new Error('the release has no SHA256SUMS.txt; refusing to install an unverified file');
  const res = await net.fetch(sumsUrl);
  const sums = await res.text();
  const line = sums.split('\n').find((l) => l.trim().endsWith(' ' + name) || l.trim().endsWith('*' + name));
  if (!line) throw new Error(`${name} is not listed in SHA256SUMS.txt`);
  const expected = line.trim().split(/\s+/)[0].toLowerCase();
  const actual = await sha256(file);
  if (expected !== actual) throw new Error(`checksum mismatch for ${name}`);
}

function pkexecInstall(kind: InstallKind, file: string): Promise<void> {
  let cmd: string[];
  if (kind === 'rpm') {
    cmd = fs.existsSync('/usr/bin/dnf') ? ['dnf', 'install', '-y', file]
      : fs.existsSync('/usr/bin/zypper') ? ['zypper', '--non-interactive', 'install', '--allow-unsigned-rpm', file]
        : ['rpm', '-U', '--replacepkgs', file];
  } else if (kind === 'deb') cmd = ['apt-get', 'install', '-y', file];
  else cmd = ['pacman', '-U', '--noconfirm', file];
  return new Promise((resolve, reject) => {
    const p = spawn('pkexec', cmd, { stdio: ['ignore', 'ignore', 'pipe'] });
    let err = '';
    p.stderr.on('data', (d) => { err += d; });
    p.on('error', (e) => reject(new Error(`pkexec is not available (${e.message})`)));
    p.on('exit', (code) => {
      if (code === 0) resolve();
      else if (code === 126 || code === 127) reject(new Error('the administrator password was not given'));
      else reject(new Error(err.trim().split('\n').pop() || `installer exited with code ${code}`));
    });
  });
}

/** Download, verify and install the latest version. Returns a message for the user. */
export async function installUpdate(onProgress?: (p: number) => void, opts: { handOff?: boolean } = {}): Promise<string> {
  const kind = await installKind();
  const s = await freshState();
  const u = info(s, kind);
  if (!u.available || !u.latest) return 'WebRoost is up to date.';
  const name = assetName(kind, u.latest);
  const url = name ? s.assets?.[name] : undefined;
  if (!name || !url) throw new Error('this kind of install cannot update itself; download the new version from the release page');

  if (kind === 'flatpak') return flatpakUpdate(u.latest, name, url, s.assets!, onProgress, opts.handOff !== false);

  const dir = path.join(os.homedir(), '.cache', 'webroost', 'updates');
  ensureDir(dir);
  const file = path.join(dir, name);
  await download(url, file + '.part', onProgress);
  fs.renameSync(file + '.part', file);
  await verify(file, name, s.assets!);

  if (kind === 'nsis') {
    // Windows: run the installer silently. It replaces WebRoost (the caller
    // has already quit the running apps) and starts it again (--force-run).
    const { spawn } = require('child_process') as typeof import('child_process');
    const child = spawn(file, ['/S', '--force-run'], { detached: true, stdio: 'ignore' });
    child.unref();
    return `Installing WebRoost ${u.latest}. It starts again by itself in a moment.`;
  }
  if (kind === 'manual') {
    await replaceFolder(file);
  } else if (kind === 'appimage') {
    const target = process.env.APPIMAGE as string;
    const tmp = target + '.new';
    try {
      fs.copyFileSync(file, tmp);
      fs.chmodSync(tmp, 0o755);
      fs.renameSync(tmp, target);
    } catch (e: any) {
      fs.rmSync(tmp, { force: true });
      throw new Error(`could not replace ${target}: ${e.message}`);
    }
  } else {
    await pkexecInstall(kind, file);
  }
  fs.rmSync(file, { force: true });
  return `WebRoost ${u.latest} is installed. Running apps switch to it by themselves when you're not using them.`;
}

/**
 * Flatpak: the portal installs the update from the WebRoost repository. If it
 * can't (repository offline, more permissions needed, no portal), download the
 * verified .flatpak file and open it in the software center, which offers an
 * Install / Update button.
 */
async function flatpakUpdate(version: string, name: string, url: string, assets: Record<string, string>,
  onProgress?: (p: number) => void, handOff = true): Promise<string> {
  let why = '';
  if (isBeta(version)) why = 'betas are not in the WebRoost repository';
  else try {
    const r = await portalUpdate(onProgress);
    if (r === 'updated') return `WebRoost ${version} is installed. Running apps switch to it by themselves when you're not using them.`;
    why = 'the WebRoost repository does not have it yet';
  } catch (e: any) {
    why = e?.message ?? String(e);
  }
  if (!handOff) throw new Error(`the Flatpak portal could not install it: ${why}`);
  console.warn(`[webroost] Flatpak portal update not possible (${why}); opening the release file instead`);
  const dir = path.join(os.homedir(), 'Downloads');
  ensureDir(dir);
  const file = path.join(dir, name);
  await download(url, file + '.part', onProgress);
  fs.renameSync(file + '.part', file);
  await verify(file, name, assets);
  const err = await shell.openPath(file);
  if (err) throw new Error(`downloaded and verified ${file}, but it could not be opened (${err}). Open it from your Downloads folder to install it.`);
  throw new UpdateHandedOff(`WebRoost ${version} is open in your software center: click Install (or Update) there to finish. It was downloaded and checked against the release's checksums.`);
}

/** Not an error: the update was handed to another program (the software center) to finish. */
export class UpdateHandedOff extends Error {}

/**
 * tar.gz install: unpack the new version next to this folder, check it, then
 * swap the folders. Running apps keep the files they have open; they restart
 * onto the new folder afterwards.
 */
async function replaceFolder(archive: string): Promise<void> {
  const dir = manualDir();
  if (!dir) throw new Error('this folder is not writable, so WebRoost cannot replace it');
  const fresh = `${dir}.new`, old = `${dir}.old`;
  fs.rmSync(fresh, { recursive: true, force: true });
  fs.mkdirSync(fresh);
  await new Promise<void>((resolve, reject) => execFile('tar', ['-xzf', archive, '--strip-components=1', '-C', fresh], { timeout: 120_000 },
    (err, _o, stderr) => (err ? reject(new Error(`could not unpack the update: ${(stderr || err.message).trim()}`)) : resolve())));
  if (!fs.existsSync(path.join(fresh, path.basename(process.execPath)))) {
    fs.rmSync(fresh, { recursive: true, force: true });
    throw new Error('the downloaded archive does not look like WebRoost');
  }
  fs.rmSync(old, { recursive: true, force: true });
  fs.renameSync(dir, old);
  try {
    fs.renameSync(fresh, dir);
  } catch (e: any) {
    fs.renameSync(old, dir); // put it back
    throw new Error(`could not move the new version into place: ${e.message}`);
  }
  // The old folder stays until next time: running apps may still use its files.
}

// ---------------------------------------------------------------- guidance

export const FLATPAK_ID = 'io.github.samschultzponsys.WebRoost';
export const PAGES_URL = 'https://samschultzponsys.github.io/webroost/';

export interface GuideStep { text: string; command?: string; download?: boolean }
export interface UpdateGuide {
  kind: InstallKind;
  /** Short name of the install method, e.g. "Flatpak", "RPM package". */
  label: string;
  /** Where it is installed, when that helps (AppImage path, install folder). */
  where?: string;
  /** One line: how this install gets updates. */
  summary: string;
  steps: GuideStep[];
}

let repoOnlineCache: { at: number; online: boolean } | null = null;
/** Is the WebRoost Flatpak repository on GitHub Pages reachable? */
async function flatpakRepoOnline(): Promise<boolean> {
  if (repoOnlineCache && Date.now() - repoOnlineCache.at < 10 * 60 * 1000) return repoOnlineCache.online;
  let online = false;
  try {
    const ctl = new AbortController();
    const t = setTimeout(() => ctl.abort(), 6000);
    const res = await net.fetch(PAGES_URL + 'repo/summary', { method: 'HEAD', signal: ctl.signal });
    clearTimeout(t);
    online = res.ok;
  } catch { /* offline */ }
  repoOnlineCache = { at: Date.now(), online };
  return online;
}

/** Install-specific "how do I update" instructions for the manager and CLI. */
/** Exact release file name for an install kind and version. */
export function packageFile(kind: InstallKind, v: string): string | null {
  switch (kind) {
    case 'flatpak': return `webroost-${v}-x86_64.flatpak`;
    case 'manual': return `webroost-${v}-x64.tar.gz`;
    default: return assetName(kind, v);
  }
}

/**
 * One terminal command that downloads the right package for this install,
 * checks it against the release's SHA256SUMS.txt and installs it.
 */
export function curlCommand(kind: InstallKind, v: string, opts: { rpmTool?: string; dir?: string; appImage?: string } = {}): string | null {
  const name = packageFile(kind, v);
  if (!name) return null;
  const base = `https://github.com/${REPO}/releases/download/v${v}`;
  const fetch = `curl -fL -o ${name} ${base}/${name} && curl -fsSL ${base}/SHA256SUMS.txt | grep " ${name}$" | sha256sum -c -`;
  // The last step starts the new version once, which makes running apps restart onto it.
  switch (kind) {
    case 'flatpak': return `cd ~/Downloads && ${fetch} && flatpak install -y --user ./${name} && flatpak run --branch=stable ${FLATPAK_ID} --restart-all`;
    case 'rpm': {
      const t = opts.rpmTool ?? 'dnf';
      const inst = t === 'dnf' ? `sudo dnf install ./${name}` : t === 'zypper' ? `sudo zypper install ./${name}` : `sudo rpm -U ./${name}`;
      return `cd /tmp && ${fetch} && ${inst} && webroost --restart-all`;
    }
    case 'deb': return `cd /tmp && ${fetch} && sudo apt install ./${name} && webroost --restart-all`;
    case 'pacman': return `cd /tmp && ${fetch} && sudo pacman -U ./${name} && webroost --restart-all`;
    case 'appimage': {
      const target = opts.appImage ?? '~/Applications/WebRoost.AppImage';
      return `cd /tmp && ${fetch} && chmod +x ${name} && mv ${name} "${target}" && "${target}" --restart-all`;
    }
    case 'manual': return `cd /tmp && ${fetch} && tar -xzf ${name} --strip-components=1 -C "${opts.dir ?? '.'}" && "${opts.dir ?? '.'}/webroost" --restart-all`;
    default: return null;
  }
}

/** Install-specific "how do I update" instructions for the manager and CLI. */
export async function updateGuide(): Promise<UpdateGuide> {
  const kind = await installKind();
  const st = readState();
  // The newest version we know of; never a placeholder.
  const v = st.latest && !isNewer(releaseVersion(), st.latest) ? st.latest : releaseVersion();
  const newer = isNewer(v, releaseVersion());
  const what = newer ? `WebRoost ${v}` : `WebRoost ${v} again (you already have it)`;
  const curlStep = (cmd: string | null): GuideStep[] => (cmd ? [{ text: `Download, verify and install ${what} in one go (paste into a terminal):`, command: cmd }] : []);
  switch (kind) {
    case 'flatpak': {
      const branch = flatpakBranch();
      const online = await flatpakRepoOnline();
      const tracksRepo = branch === 'stable';
      if (tracksRepo && online) {
        return {
          kind, label: 'Flatpak',
          summary: 'WebRoost updates itself (or click "Install update" when one is available); Discover and GNOME Software show its updates too. The commands below are only needed if that fails.',
          steps: [
            { text: 'Fallback, in a terminal:', command: `flatpak update ${FLATPAK_ID}` },
            ...curlStep(curlCommand(kind, v)).map((x) => ({ ...x, text: 'Or install the release file directly:' })),
          ],
        };
      }
      const file = path.join(os.homedir(), 'Downloads', packageFile(kind, v)!);
      const steps: GuideStep[] = [...curlStep(curlCommand(kind, v))];
      if (newer) {
        steps.push(
          { text: `Or click Download to save ${packageFile(kind, v)} to your Downloads folder (checked against the release's checksums)…`, download: true },
          { text: '…then run:', command: `flatpak install --user "${file}"` },
        );
      }
      if (!tracksRepo) {
        steps.push({ text: 'Or install from the WebRoost repository once, and Discover keeps it up to date from then on:', command: `flatpak install --user ${PAGES_URL}webroost.flatpakref` });
      }
      return {
        kind, label: 'Flatpak',
        summary: tracksRepo
          ? 'Click "Install update" when one is available: WebRoost downloads and checks the new version and opens it in your software center (Discover) to install. Once the WebRoost Flatpak repository is online it updates fully by itself. The commands below are a fallback.'
          : 'Click "Install update" when one is available: WebRoost downloads and checks the new version and opens it in your software center to install. The commands below are a fallback.',
        steps,
      };
    }
    case 'appimage':
      return {
        kind, label: 'AppImage', where: process.env.APPIMAGE,
        summary: 'WebRoost updates this AppImage by itself (or click "Install update" when one is available). The file is replaced in place.',
        steps: [
          { text: 'Or from a terminal:', command: `"${process.env.APPIMAGE}" --update` },
          ...curlStep(curlCommand(kind, v, { appImage: process.env.APPIMAGE })),
        ],
      };
    case 'rpm': {
      const tool = fs.existsSync('/usr/bin/dnf') ? 'dnf' : fs.existsSync('/usr/bin/zypper') ? 'zypper' : 'rpm';
      return {
        kind, label: 'RPM package', where: '/opt/webroost',
        summary: 'Click "Install update" when one is available. It asks for your password, then updates the package.',
        steps: [
          { text: 'Or from a terminal:', command: 'webroost --update' },
          ...curlStep(curlCommand(kind, v, { rpmTool: tool })),
        ],
      };
    }
    case 'deb':
      return {
        kind, label: 'Debian package', where: '/opt/webroost',
        summary: 'Click "Install update" when one is available. It asks for your password, then updates the package.',
        steps: [{ text: 'Or from a terminal:', command: 'webroost --update' }, ...curlStep(curlCommand(kind, v))],
      };
    case 'pacman':
      return {
        kind, label: 'Arch package', where: '/opt/webroost',
        summary: 'Click "Install update" when one is available. It asks for your password, then updates the package.',
        steps: [{ text: 'Or from a terminal:', command: 'webroost --update' }, ...curlStep(curlCommand(kind, v))],
      };
    case 'nsis':
      return {
        kind, label: 'Windows installer', where: path.dirname(process.execPath),
        summary: 'Click "Install update" when one is available, or let it install by itself while you\'re away from the computer: WebRoost downloads and checks the installer, closes your apps, installs it and reopens them.',
        steps: [{ text: `Or download the installer for ${what} and run it (Download below saves it to your Downloads folder).`, download: true }],
      };
    case 'manual': {
      const dir = path.dirname(fs.realpathSync(process.execPath));
      return {
        kind, label: 'tar.gz archive', where: dir,
        summary: manualDir()
          ? 'WebRoost updates this folder by itself (or click "Install update" when one is available). The command below is a fallback.'
          : 'This folder is not writable, so WebRoost cannot update it. Quit all WebRoost apps, then run the command below to unpack the new version over it.',
        steps: curlStep(curlCommand(kind, v, { dir })),
      };
    }
    default:
      return {
        kind, label: 'source checkout', where: app.getAppPath(),
        summary: 'You are running from source. Pull and rebuild to update.',
        steps: [{ text: 'In the repository folder:', command: 'git pull && npm ci && npm run build' }],
      };
  }
}

/** Download (and verify) this install's package for the latest version into ~/Downloads. */
export async function downloadUpdate(onProgress?: (p: number) => void): Promise<string> {
  const kind = await installKind();
  const s = await freshState();
  if (!s.latest || !isNewer(s.latest, releaseVersion())) throw new Error('WebRoost is up to date.');
  const name = kind === 'flatpak' ? `webroost-${s.latest}-x86_64.flatpak`
    : kind === 'manual' ? `webroost-${s.latest}-x64.tar.gz` : assetName(kind, s.latest);
  const url = name ? s.assets?.[name] : undefined;
  if (!name || !url) throw new Error('the release does not have a package for this install yet');
  const dir = path.join(os.homedir(), 'Downloads');
  ensureDir(dir);
  const file = path.join(dir, name);
  await download(url, file + '.part', onProgress);
  fs.renameSync(file + '.part', file);
  await verify(file, name, s.assets!);
  return file;
}
