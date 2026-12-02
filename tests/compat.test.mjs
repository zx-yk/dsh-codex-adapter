import test from 'node:test';
import assert from 'node:assert/strict';
import { hostCompatibility, compareHost, TESTED_HOST } from '../src/compat.mjs';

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
