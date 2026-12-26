import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { packageCli, withPublishConfig } from '../scripts/package-cli.mjs';
import { integrity, verifyInstalledFiles } from '../scripts/release-artifact.mjs';
import { githubRelease, npmTarball, publishNpm, readNpmRelease } from '../scripts/release-publish.mjs';

function temp(t) {
  const root = mkdtempSync(join(tmpdir(), 'dsh release-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

test('Windows locates npm and pnpm shims apart from the Node installation', t => {
  const root = temp(t);
  const bin = join(root, 'bin');
  const npm = join(root, 'npm-cli.js');
  const pnpm = join(root, 'pnpm.mjs');
  mkdirSync(bin);
  writeFileSync(npm, '');
  writeFileSync(pnpm, '');
  writeFileSync(join(bin, 'npm.cmd'), 'node "%~dp0\\..\\npm-cli.js" %*');
  writeFileSync(join(bin, 'pnpm.cmd'), 'node "%~dp0..\\pnpm.mjs" %*');
  const options = { platform: 'win32', node: 'elsewhere/node.exe', env: { PATH: bin, npm_execpath: pnpm } };
  assert.deepEqual(packageCli('npm', options), [options.node, npm]);
  delete options.env.npm_execpath;
  assert.deepEqual(packageCli('pnpm', options), [options.node, pnpm]);
});

test('only a token without an npm config gets a temporary placeholder for publish', t => {
  const home = temp(t);
  const env = { NODE_AUTH_TOKEN: 'test-value' };
  let file;
  assert.throws(() => withPublishConfig(env, child => {
    file = child.NPM_CONFIG_USERCONFIG;
    assert.equal(readFileSync(file, 'utf8'), '//registry.npmjs.org/:_authToken=${NODE_AUTH_TOKEN}\n');
    assert.equal(child.NODE_AUTH_TOKEN, env.NODE_AUTH_TOKEN);
    throw new Error('publish failed');
  }, home), /publish failed/);
  assert.equal(existsSync(file), false);
  for (const config of [{}, { ...env, NPM_CONFIG_USERCONFIG: 'actions' }, { ...env, npm_config_userconfig: 'custom' }]) {
    withPublishConfig(config, child => assert.equal(child, config), home);
  }
  writeFileSync(join(home, '.npmrc'), 'existing auth');
  withPublishConfig(env, child => assert.equal(child, env), home);
});

test('bump checks all badges before editing and restores sources and bundles after build failure', t => {
  const root = temp(t);
  for (const dir of ['scripts', '.claude-plugin', 'lib']) mkdirSync(join(root, dir));
  for (const file of ['bump-version.mjs', 'package-cli.mjs']) {
    copyFileSync(new URL('../scripts/' + file, import.meta.url), join(root, 'scripts', file));
  }
  const json = '{"version":"1.2.3"}';
  const badge = '<code data-adapter-version>1.2.3</code>';
  const files = ['package.json', '.claude-plugin/plugin.json'];
  const badges = Array.from('abcdefghijklmno', letter => `README.${letter}.md`);
  for (const file of files) writeFileSync(join(root, file), json);
  for (const file of badges) writeFileSync(join(root, file), badge);
  const npm = join(root, 'npm-cli.js');
  writeFileSync(npm, `
    if (process.argv[2] === '--version') process.exit(0);
    const fs = require('node:fs');
    fs.writeFileSync('lib/client.js', 'built');
    fs.writeFileSync('lib/server.mjs', 'built');
    if (process.env.FAIL_BUILD === '1') process.exit(2);
  `);
  const bump = (fail = false) => spawnSync(process.execPath, ['scripts/bump-version.mjs', 'patch'], {
    cwd: root, encoding: 'utf8',
    env: { ...process.env, HOME: root, USERPROFILE: root, npm_execpath: npm, FAIL_BUILD: fail ? '1' : '0' },
  });
  const last = join(root, badges.at(-1));
  writeFileSync(last, 'no badge');
  assert.match(bump().stderr, /version marker/);
  assert.equal(readFileSync(join(root, 'package.json'), 'utf8'), json);
  assert.equal(existsSync(join(root, 'lib/client.js')), false);

  writeFileSync(last, badge);
  writeFileSync(join(root, 'lib/client.js'), 'previous');
  assert.notEqual(bump(true).status, 0);
  for (const file of files) assert.equal(readFileSync(join(root, file), 'utf8'), json);
  for (const file of badges) assert.equal(readFileSync(join(root, file), 'utf8'), badge);
  assert.equal(readFileSync(join(root, 'lib/client.js'), 'utf8'), 'previous');
  assert.equal(existsSync(join(root, 'lib/server.mjs')), false);

  const success = bump();
  assert.equal(success.status, 0, success.stderr);
  assert.equal(JSON.parse(readFileSync(join(root, 'package.json'))).version, '1.2.4');
  assert.equal(readFileSync(last, 'utf8'), badge.replace('1.2.3', '1.2.4'));
});

test('draft contents must match this checkout, allowing Git text line endings', t => {
  const root = temp(t);
  const installed = join(root, 'installed');
  mkdirSync(installed);
  const files = [{ path: 'server.js' }];
  writeFileSync(join(root, 'server.js'), 'same\n');
  writeFileSync(join(installed, 'server.js'), 'same\r\n');
  verifyInstalledFiles(root, installed, files);
  assert.throws(() => verifyInstalledFiles(root, installed, []), /unexpected file/);
  assert.throws(() => verifyInstalledFiles(root, installed, [...files, { path: 'other' }]), /missing file/);
  writeFileSync(join(installed, 'server.js'), 'other\n');
  assert.throws(() => verifyInstalledFiles(root, installed, files), /differs from checkout/);
});

test('stage once, reuse the downloaded draft bytes for npm and verify both public assets', async () => {
  const bytes = Buffer.from('verified tgz');
  const expected = integrity(bytes);
  const options = { repo: 'owner/test', token: 'test', filename: 'test-1.2.3.tgz', tag: 'v1.2.3' };
  let release, uploaded, published;
  const writes = [];
  const request = async (url, init) => {
    if (!init.method) {
      if (url.endsWith('/assets/2')) return new Response(uploaded);
      return Response.json(release ? [release] : []);
    }
    writes.push(init.method);
    if (url.endsWith('/releases')) {
      release = { ...JSON.parse(init.body), id: 1, html_url: 'https://example.invalid/release', upload_url: 'https://uploads.invalid/assets{?name}', assets: [] };
    } else if (url.startsWith('https://uploads.invalid/')) {
      uploaded = init.body;
      const asset = { id: 2, name: options.filename };
      release.assets.push(asset);
      return Response.json(asset);
    } else {
      assert.equal(init.method, 'PATCH');
      assert.deepEqual(published, bytes);
      Object.assign(release, JSON.parse(init.body));
    }
    return Response.json(release);
  };
  const local = await githubRelease(options, request);
  await local.stage({ bytes, expected, notes: 'changes', commit: 'sha' });
  assert.equal(release.draft, true);
  const ci = await githubRelease(options, request);
  assert.deepEqual(ci.existing, bytes);
  await ci.stage({ bytes: ci.existing, expected });
  const pkg = { name: 'test', version: '1.2.3' };
  await publishNpm(pkg, expected, () => { published = ci.existing; }, null, async () => published);
  await assert.rejects(ci.finish('not-the-hash'), /different bytes/);
  assert.equal(release.draft, true);
  await ci.finish(expected);
  assert.equal(release.draft, false);
  assert.deepEqual(writes, ['POST', 'POST', 'PATCH']);

  const neverPublish = () => assert.fail('must not publish an existing version');
  await publishNpm(pkg, expected, neverPublish, published);
  await assert.rejects(publishNpm(pkg, expected, neverPublish, Buffer.from('different')), /different bytes/);
  await assert.rejects(ci.stage({ bytes, expected: 'not-the-hash' }), /different bytes/);
  assert.equal(await npmTarball(pkg, async () => new Response(null, { status: 404 })), null);
  await assert.rejects(npmTarball(pkg, async () => new Response(null, { status: 503 })), /HTTP 503/);
});

const pkg = { name: '@example/test', version: '1.2.3' };
const archive = Buffer.from('known tarball');
const expected = integrity(archive);

function registry(...responses) {
  const waits = [], log = [];
  let elapsed = 0;
  const request = async (url, { cache, signal }) => {
    assert.equal(cache, 'no-store');
    assert.ok(signal instanceof AbortSignal);
    const next = responses.length > 1 ? responses.shift() : responses[0];
    if (typeof next === 'number') return new Response(null, { status: next });
    if (next === 'metadata') {
      assert.match(url, /%40example%2Ftest\/1.2.3$/);
      return Response.json({ dist: { tarball: 'https://example.invalid/archive.tgz' } });
    }
    assert.equal(url, 'https://example.invalid/archive.tgz');
    return new Response(next);
  };
  const read = (pkg, preflight = false) => readNpmRelease(pkg, {
    preflight, request, now: () => elapsed, log: line => log.push(line),
    sleep(ms) { elapsed += ms; waits.push(ms); },
  });
  return { read, waits, log };
}

test('npm publishes once and shares one backoff across metadata and archive 404s', async () => {
  const { read, waits, log } = registry(404, 404, 'metadata', 404, 404, 'metadata', archive);
  const existing = await read(pkg, true);
  assert.equal(existing, null);
  assert.deepEqual(waits, []);
  let uploads = 0;
  await publishNpm(pkg, expected, () => uploads++, existing, read);
  assert.equal(uploads, 1);
  assert.deepEqual(waits, [1000, 2000, 4000]);
  assert.match(log[0], /metadata.*404/);
  assert.match(log[1], /tarball.*404/);
});

test('a missing archive during preflight never authorizes publishing an existing version', async () => {
  const { read, waits } = registry('metadata', 404, 404, 'metadata', archive);
  const existing = await read(pkg, true);
  assert.deepEqual(existing, archive);
  assert.deepEqual(waits, [1000, 2000]);
  await publishNpm(pkg, expected, () => assert.fail('duplicate upload'), existing, read);
});

test('unavailable npm readback stops after ten minutes without another upload', async () => {
  const { read, waits } = registry(404, 'metadata', 404, 404);
  let uploads = 0;
  await assert.rejects(publishNpm(pkg, expected, () => uploads++, null, read), /10 minutes.*--resume/);
  assert.equal(uploads, 1);
  assert.equal(waits.reduce((total, ms) => total + ms, 0), 600_000);
  assert.equal(Math.max(...waits), 30_000);
});

test('npm authorization failures and different archive bytes stop immediately', async () => {
  for (const [sequence, error] of [[[401], /HTTP 401/], [['metadata', 403], /HTTP 403/], [['metadata', 'wrong'], /different bytes/]]) {
    const { read, waits } = registry(...sequence);
    await assert.rejects(publishNpm(pkg, expected, () => {}, null, read), error);
    assert.deepEqual(waits, []);
  }
});

test('--resume only reads existing archives and finalizes a verified draft', t => {
  const root = temp(t);
  mkdirSync(join(root, 'scripts'));
  for (const file of ['release-local.mjs', 'release-publish.mjs', 'release-artifact.mjs', 'package-cli.mjs']) {
    copyFileSync(new URL('../scripts/' + file, import.meta.url), join(root, 'scripts', file));
  }
  writeFileSync(join(root, 'package.json'), JSON.stringify(pkg));
  writeFileSync(join(root, 'tested.tgz'), archive);
  // Run the real argument parser and release flow without a repository,
  // network, or a package manager. Any attempt to build/upload fails.
  writeFileSync(join(root, 'offline.mjs'), `
    import cp from 'node:child_process';
    import timers from 'node:timers/promises';
    import { syncBuiltinESMExports } from 'node:module';
    const scenario = process.env.SCENARIO;
    cp.execFileSync = (command, args) => {
      const query = command + ' ' + args.join(' ');
      if (query === 'git status --porcelain') return '';
      if (query === 'git rev-parse HEAD') return 'head';
      if (query === 'git tag --list v1.2.3') return 'v1.2.3';
      if (query === 'git rev-parse refs/tags/v1.2.3^{commit}') return scenario === 'wrong-tag' ? 'other' : 'head';
      throw new Error('unexpected command: ' + query);
    };
    let elapsed = 0, requests = 0;
    Date.now = () => elapsed;
    timers.setTimeout = async ms => { elapsed += ms; };
    syncBuiltinESMExports();
    const release = { draft: true, tag_name: 'v1.2.3', id: 1, assets: [{ id: 2, name: 'example-test-1.2.3.tgz' }] };
    globalThis.fetch = async (url, { method } = {}) => {
      if (method === 'PATCH' && url.endsWith('/releases/1')) {
        console.log('draft made public');
        return Response.json({ ...release, draft: false });
      }
      if (method) throw new Error('unexpected write: ' + method);
      if (url.includes('/releases?')) return Response.json(scenario === 'missing' ? [] : [release]);
      if (url.endsWith('/assets/2')) return new Response(scenario === 'wrong-asset' ? 'other' : 'known tarball');
      if (url.startsWith('https://registry.npmjs.org/')) {
        if (++requests === 1 || scenario === 'timeout') return new Response(null, { status: 404 });
        return Response.json({ dist: { tarball: 'https://example.invalid/archive' } });
      }
      if (url.endsWith('/archive')) return new Response(scenario === 'wrong-npm' ? 'other' : 'known tarball');
      throw new Error('unexpected URL: ' + url);
    };
  `);
  const run = (scenario, ...flags) => spawnSync(process.execPath, [
    '--import', './offline.mjs', 'scripts/release-local.mjs', '--resume', '--tarball', 'tested.tgz', ...flags,
  ], {
    cwd: root, encoding: 'utf8', windowsHide: true, timeout: 5000,
    env: { HOME: root, USERPROFILE: root, GH_TOKEN: 'fixture', GITHUB_REPOSITORY: 'example/test', SCENARIO: scenario },
  });
  const npm = run('ok');
  assert.equal(npm.status, 0, npm.stderr);
  assert.doesNotMatch(npm.stdout, /draft made public/);
  const done = run('ok', '--draft');
  assert.equal(done.status, 0, done.stderr);
  assert.match(done.stdout, /metadata returned HTTP 404.*npm .* matches.*draft made public.*GitHub Release .* matches/s);
  for (const [scenario, message] of [
    ['timeout', /10 minutes/], ['missing', /existing GitHub asset/], ['wrong-tag', /does not point at HEAD/],
    ['wrong-asset', /different bytes/], ['wrong-npm', /different bytes/],
  ]) {
    const failed = run(scenario, '--draft');
    assert.notEqual(failed.status, 0);
    assert.match(failed.stderr, message);
    assert.doesNotMatch(failed.stdout, /draft made public/);
  }
  for (const flag of ['--publish', '--tag']) assert.match(run('ok', flag).stderr, /cannot be combined/);
});
