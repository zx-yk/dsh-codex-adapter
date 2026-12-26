#!/usr/bin/env node
// node scripts/release-local.mjs                         build, test and retain dist/*.tgz
// node scripts/release-local.mjs --draft [--tarball X]  verify and stage on GitHub
// node scripts/release-local.mjs --resume --tarball X [--draft]  retry readback only
// --publish publishes the tested file to npm; with --draft it also opens the
// verified draft to the public. --tag creates/pushes the matching Git tag.
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { runPackage, withPublishConfig } from './package-cli.mjs';
import { integrity, verifyDownload } from './release-artifact.mjs';
import { githubRelease, readNpmRelease, publishNpm } from './release-publish.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const flag = { type: 'boolean' };
const { values: opts } = parseArgs({ options: {
  publish: flag, resume: flag, tag: flag, draft: flag, force: flag, tarball: { type: 'string' },
} });
if (opts.resume && (!opts.tarball || opts.publish || opts.tag)) {
  throw new Error('--resume requires --tarball and cannot be combined with --publish or --tag');
}
const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
const tag = 'v' + pkg.version;
const filename = `${pkg.name.replace(/^@/, '').replace('/', '-')}-${pkg.version}.tgz`;
const dist = join(root, 'dist');
const path = join(dist, filename);
const run = { cwd: root, stdio: 'inherit' };
const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim();
const ghToken = process.env.GH_TOKEN || process.env.GITHUB_TOKEN;
const npmToken = process.env.NODE_AUTH_TOKEN;
delete process.env.GH_TOKEN;
delete process.env.GITHUB_TOKEN;
// Keep setup-node's npmrc placeholder resolvable without passing a token to tests.
if (npmToken !== undefined) process.env.NODE_AUTH_TOKEN = '';

function checkClean() {
  if (opts.force) return;
  const dirty = git('status', '--porcelain');
  if (dirty) throw new Error(`Commit changes before release or use --force:\n${dirty}`);
}

checkClean();
const head = git('rev-parse', 'HEAD');
const tagged = git('tag', '--list', tag);
if (process.env.GITHUB_REF_TYPE === 'tag' && process.env.GITHUB_REF_NAME !== tag) {
  throw new Error(`${process.env.GITHUB_REF_NAME} does not match ${tag}`);
}
if (opts.resume && opts.draft && !tagged) throw new Error(`Cannot resume the GitHub release without the local tag ${tag}`);
if ((opts.tag || opts.draft || opts.resume) && tagged && git('rev-parse', `refs/tags/${tag}^{commit}`) !== head) {
  throw new Error(`${tag} does not point at HEAD`);
}
const github = opts.draft ? await githubRelease({
  repo: process.env.GITHUB_REPOSITORY || 'zx-yk/dsh-codex-adapter', token: ghToken, tag, filename,
}) : null;
if (opts.resume) {
  const expected = integrity(readFileSync(resolve(opts.tarball)));
  if (github) {
    if (!github.existing) throw new Error(`Cannot resume without the existing GitHub asset ${filename}`);
    verifyDownload(`GitHub ${tag}`, github.existing, expected);
  }
  verifyDownload(`npm ${pkg.name}@${pkg.version}`, await readNpmRelease(pkg), expected);
  if (github) await github.finish(expected);
  console.log(`Verified ${pkg.name}@${pkg.version}: ${resolve(opts.tarball)}`);
} else {
  await release();
}

async function release() {
  const published = opts.publish ? await readNpmRelease(pkg, { preflight: true }) : null;
  const candidate = opts.tarball ? readFileSync(resolve(opts.tarball)) : github?.existing ?? published;

  let pm = process.env.ADAPTER_PM;
  if (!pm) {
    try { runPackage('pnpm', ['--version'], { cwd: root, stdio: 'ignore' }); pm = 'pnpm'; }
    catch { pm = 'npm'; }
  }
  if (!existsSync(join(root, 'node_modules'))) {
    runPackage(pm, pm === 'pnpm' ? ['install', '--frozen-lockfile'] : ['install', '--no-package-lock'], run);
  }
  for (const script of ['build', 'smoke:cwd', 'smoke:mcp', 'test']) {
    runPackage(pm, ['run', script], run);
    if (script === 'build') checkClean();
  }

  mkdirSync(dist, { recursive: true });
  if (candidate) {
    if (!opts.tarball || resolve(opts.tarball) !== path) writeFileSync(path, candidate);
  } else {
    // The normal prepack gates already ran above; don't rebuild between checks.
    runPackage('npm', ['pack', '--ignore-scripts', '--pack-destination', dist, '--silent'], run);
  }
  const bytes = readFileSync(path);
  const expected = integrity(bytes);
  execFileSync(process.execPath, ['scripts/smoke-pack.mjs', '--tarball', path], run);
  verifyDownload(path, readFileSync(path), expected);
  checkClean();

  if (published) verifyDownload('Existing npm release', published, expected);
  if (github) {
    const file = join(root, 'docs', 'releases', tag + '.md');
    const notes = existsSync(file) ? readFileSync(file, 'utf8') : tag;
    await github.stage({ commit: head, notes, bytes, expected });
  }
  if (opts.tag) {
    if (!tagged) git('tag', '-a', tag, '-m', tag);
    git('push', 'origin', tag);
  }
  if (opts.publish) {
    await publishNpm(pkg, expected, () => {
      const env = { ...process.env };
      if (npmToken) env.NODE_AUTH_TOKEN = npmToken;
      withPublishConfig(env, publishEnv => runPackage('npm', [
        'publish', path, '--access', 'public', '--tag', 'latest', '--ignore-scripts', '--registry', 'https://registry.npmjs.org',
      ], { ...run, env: publishEnv }));
    }, published);
    if (github) await github.finish(expected);
  }
  console.log(`Verified ${pkg.name}@${pkg.version}: ${path}`);
}
