// Release versions are MAJOR.MINOR (1.0, 1.1 … 1.9, then 2.0), and betas of
// the next one are MAJOR.MINOR-beta.N (6.0-beta.1). package.json stores them
// as MAJOR.MINOR.0 or MAJOR.MINOR.0-beta.N because npm requires semver.
const pkg = require('../package.json');
const m = /^(\d+)\.(\d+)\.\d+(?:-beta\.(\d+))?$/.exec(pkg.version);
if (!m) throw new Error(`package.json version ${pkg.version} is not MAJOR.MINOR.0 or MAJOR.MINOR.0-beta.N`);
const major = Number(m[1]), minor = Number(m[2]);
const beta = m[3] ? Number(m[3]) : null;
const release = `${major}.${minor}${beta ? `-beta.${beta}` : ''}`;
module.exports = { major, minor, beta, release, stable: `${major}.${minor}` };
if (require.main === module) process.stdout.write(process.argv[2] === '--is-beta' ? (beta ? 'true' : 'false') : release);
