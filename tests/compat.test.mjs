import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { hostCompatibility, compareHost, hostVersionFromContext, TESTED_HOST } from '../src/compat.mjs';

test('the tested host is supported', () => {
  const c = hostCompatibility(TESTED_HOST);
  assert.equal(c.status, 'supported');
  assert.equal(c.continue_supported, true);
});

test('legacy hosts keep dispatch but lose continue/message', () => {
  const c = hostCompatibility('0.1.0-rc.6');
  assert.equal(c.status, 'legacy');
  assert.equal(c.continue_supported, false);
  assert.match(c.note, /agents\.resume/);
});

test('unknown host version is not refused', () => {
  assert.equal(hostCompatibility(null).status, 'unknown');
  assert.equal(hostCompatibility('garbage').status, 'unknown');
});

test('compareHost handles prereleases', () => {
  assert.equal(compareHost('0.2.2-rc.5', '0.2.2-rc.1'), 1);
  assert.equal(compareHost('0.2.2', '0.2.2-rc.5'), 1);
});

test('hostVersionFromContext never throws on a DSH 0.3 Context that requires inject', () => {
  // A real DSH 0.3 Context throws "cannot get property ... without inject" when
  // an un-injected service is read directly. /doctor called hostVersionFromContext(ctx)
  // and answered 500 on a live host because of it.
  // The last candidate reads process.env.DSH_VERSION, so isolate the test from
  // an ambient value in the environment.
  const saved = process.env.DSH_VERSION;
  delete process.env.DSH_VERSION;
  try {
    const hostile = new Proxy({}, { get() { throw new Error('cannot get property "version" without inject'); } });
    assert.equal(hostVersionFromContext(hostile), null);
    // A plain object / older host still reports its version.
    assert.equal(hostVersionFromContext({ version: '0.3.0-rc.4' }), '0.3.0-rc.4');
    assert.equal(hostVersionFromContext({ get: (k) => (k === 'app' ? { version: '0.2.2-rc.5' } : undefined) }), '0.2.2-rc.5');
  } finally {
    if (saved === undefined) delete process.env.DSH_VERSION;
    else process.env.DSH_VERSION = saved;
  }
});

test('a webServer host IP is never reported as a host version', () => {
  // ctx.get('webServer')?.host is a bind address such as 127.0.0.1, not a
  // version; it used to be a candidate and would have made /doctor report
  // host.version="127.0.0.1".
  const ctx = { get: (k) => (k === 'webServer' ? { host: '127.0.0.1' } : undefined) };
  assert.equal(hostVersionFromContext(ctx), null);
});

test('DSH includes prereleases within the host range starting at 0.4.0-rc.1 for 0.4.x', () => {
  for (const version of ['0.3.0-rc.5', '0.3.0', '0.3.1', '0.3.9', '0.4.0-rc.1', '0.4.0-rc.10', '0.4.0', '0.4.1-rc.1', '0.4.9']) {
    const c = hostCompatibility(version);
    assert.equal(c.status, 'supported', version);
    assert.equal(c.max_exclusive, '0.5.0');
  }
  for (const version of ['0.4.0-alpha.1', '0.4.0-rc.0', '0.5.0-rc.1', '0.5.0']) {
    assert.equal(hostCompatibility(version).status, 'untested', version);
  }
});

test('hostVersionFromContext tolerates Cordis strict-inject getters that throw', () => {
  const strictCtx = {
    get version() { throw new Error('cannot get property "version" without inject'); },
    get app() { throw new Error('cannot get property "app" without inject'); },
    get: () => undefined,
  };
  assert.equal(hostVersionFromContext(strictCtx), process.env.DSH_VERSION?.trim() || null);
});

test('hostVersionFromContext reads the runtime version from the DSH plugin package table', () => {
  const lookups = [];
  const ctx = {
    baseUrl: 'file:///profile/index.mjs',
    get: (k) => (k === 'pluginPackages' ? {
      packageOf: (spec, parent) => {
        lookups.push([spec, parent]);
        return spec === '@deepseek-ai/dsh-app-boot' ? { version: '0.3.0-rc.5' } : undefined;
      },
    } : undefined),
  };
  assert.equal(hostVersionFromContext(ctx), '0.3.0-rc.5');
  assert.deepEqual(lookups[0], ['@deepseek-ai/dsh-app-boot', 'file:///profile/index.mjs']);
});

test('the declared tested host matches the compatibility matrix constant', () => {
  const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  assert.equal(pkg.dshHostRuntime.testedHost, TESTED_HOST);
});
