import test from 'node:test';
import assert from 'node:assert/strict';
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

test('all 0.3.x releases are supported and 0.4.0+ is untested', () => {
  for (const version of ['0.3.0', '0.3.1', '0.3.9']) {
    const c = hostCompatibility(version);
    assert.equal(c.status, 'supported', version);
    assert.equal(c.max_exclusive, '0.4.0');
  }
  for (const version of ['0.4.0-rc.1', '0.4.0']) {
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
