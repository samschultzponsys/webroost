// Bumps the release version: 1.0 -> 1.1 -> … -> 1.9 -> 2.0.
// Moves the "Unreleased" section of CHANGELOG.md under the new version heading.
//   node scripts/bump.js           next release (from a beta: that beta's release)
//   node scripts/bump.js --beta    next beta: 5.9 -> 6.0-beta.1, 6.0-beta.1 -> 6.0-beta.2
//   node scripts/bump.js --final   a beta's release: 6.0-beta.2 -> 6.0
// Betas only go to people who tick "Get beta versions"; the Flatpak
// metainfo and the README keep showing the last release.
const fs = require('fs');
const path = require('path');
const root = path.join(__dirname, '..');
const pkgFile = path.join(root, 'package.json');
const pkg = JSON.parse(fs.readFileSync(pkgFile, 'utf8'));
const m = /^(\d+)\.(\d+)\.\d+(?:-beta\.(\d+))?$/.exec(pkg.version);
if (!m) throw new Error(`package.json version ${pkg.version} is not MAJOR.MINOR.0[-beta.N]`);
let major = Number(m[1]), minor = Number(m[2]);
const curBeta = m[3] ? Number(m[3]) : null;
const wantBeta = process.argv.includes('--beta');
const final = process.argv.includes('--final') || (!wantBeta && curBeta);
let beta = null;
if (wantBeta && curBeta) beta = curBeta + 1;
else if (!(final && curBeta)) {
  minor += 1;
  if (minor > 9) { major += 1; minor = 0; }
  if (wantBeta) beta = 1;
}
const next = `${major}.${minor}${beta ? `-beta.${beta}` : ''}`;
pkg.version = `${major}.${minor}.0${beta ? `-beta.${beta}` : ''}`;
fs.writeFileSync(pkgFile, JSON.stringify(pkg, null, 2) + '\n');

const lockFile = path.join(root, 'package-lock.json');
if (fs.existsSync(lockFile)) {
  const lock = JSON.parse(fs.readFileSync(lockFile, 'utf8'));
  lock.version = pkg.version;
  if (lock.packages && lock.packages['']) lock.packages[''].version = pkg.version;
  fs.writeFileSync(lockFile, JSON.stringify(lock, null, 2) + '\n');
}

const clFile = path.join(root, 'CHANGELOG.md');
let cl = fs.readFileSync(clFile, 'utf8');
const date = new Date().toISOString().slice(0, 10);
if (cl.includes('## [Unreleased]')) {
  cl = cl.replace('## [Unreleased]', `## [Unreleased]\n\n## [${next}] - ${date}`);
} else {
  cl = cl.replace(/^(# .*\n(?:.*\n)*?)(## )/m, `$1## [${next}] - ${date}\n\n$2`);
}
fs.writeFileSync(clFile, cl);
console.log(`Version bumped to ${next}`);
if (beta) process.exit(0);

// Keep the Flatpak AppStream release list in sync.
const metaFile = path.join(root, 'flatpak', 'io.github.samschultzponsys.WebRoost.metainfo.xml');
if (fs.existsSync(metaFile)) {
  const meta = fs.readFileSync(metaFile, 'utf8');
  fs.writeFileSync(metaFile, meta.replace('<releases>', `<releases>\n    <release version="${next}" date="${date}"/>`));
}

// …and the version shown at the top of the README.
const readmeFile = path.join(root, 'README.md');
if (fs.existsSync(readmeFile)) {
  const readme = fs.readFileSync(readmeFile, 'utf8');
  fs.writeFileSync(readmeFile, readme.replace(/Current version: <b>[\d.]+<\/b>/, `Current version: <b>${next}</b>`));
}
