// Wait until the npm registry serves a just-published version, so the consumer
// bump PRs do not ask for it before it exists.
//
// Why: `npm publish` returns before the version is visible to `npm install`
// ("Your package is being processed and may take a few minutes to become
// available"). On the v0.3.1 release (2026-11-30) the dispatch job fired seconds
// later, and all five consumer bump runs failed with ETARGET ("No matching
// version found") and had to be re-run by hand.
//
// It needs the version to answer on REQUIRED_HITS checks in a row, not once,
// because the registry is served from many caches and one may answer before
// the others.
//
// Usage: node .github/scripts/wait-for-npm.mjs <package> <version> [timeoutSec] [intervalSec]
// Exit 0 once visible; exit 1 if it is still not visible at the timeout.
import { execFileSync } from 'node:child_process';

const [pkg, version, timeoutArg = '600', intervalArg = '15'] = process.argv.slice(2);
if (!pkg || !version) {
  console.error('usage: wait-for-npm.mjs <package> <version> [timeoutSec] [intervalSec]');
  process.exit(2);
}
const timeoutMs = Number(timeoutArg) * 1000;
const intervalMs = Number(intervalArg) * 1000;
const REQUIRED_HITS = 2;

function served() {
  try {
    const out = execFileSync(
      'npm',
      ['view', `${pkg}@${version}`, 'version', '--prefer-online'],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] },
    ).trim();
    return out === version;
  } catch {
    return false; // E404 / ETARGET until the registry serves it
  }
}

const start = Date.now();
let hits = 0;
for (;;) {
  const elapsed = Math.round((Date.now() - start) / 1000);
  if (served()) {
    hits++;
    console.log(`${pkg}@${version}: served (${hits}/${REQUIRED_HITS}) after ${elapsed}s`);
    if (hits >= REQUIRED_HITS) process.exit(0);
  } else {
    hits = 0;
    console.log(`${pkg}@${version}: not served yet after ${elapsed}s`);
  }
  if (Date.now() - start >= timeoutMs) {
    console.error(`::error::${pkg}@${version} still not served by npm after ${timeoutArg}s`);
    process.exit(1);
  }
  await new Promise((r) => setTimeout(r, intervalMs));
}
