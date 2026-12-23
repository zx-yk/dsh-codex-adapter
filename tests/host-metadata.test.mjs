// DSH 0.3.0-rc.5 host metadata contracts: locale preference from
// SettingsForms.describe() and packaged plugin display descriptions.

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { localePreferenceFromSettings } from '../src/i18n.mjs';

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const readJson = (p) => JSON.parse(readFileSync(join(root, p), 'utf8'));
const hasHan = (text) => /[\u3400-\u9fff]/.test(text);

test('localePreferenceFromSettings reads DSH 0.3 SettingsForms.describe()', () => {
  const settings = { describe: () => [{ ns: 'other', value: {} }, { ns: 'locale', value: { preference: 'zh' } }] };
  assert.equal(localePreferenceFromSettings(settings), 'zh');
  assert.equal(localePreferenceFromSettings({ describe: () => [{ ns: 'locale', value: {} }] }), undefined);
});

test('localePreferenceFromSettings falls back to the older settings.get shape', () => {
  assert.equal(localePreferenceFromSettings({ get: (ns) => (ns === 'locale' ? { preference: 'en' } : undefined) }), 'en');
  assert.equal(localePreferenceFromSettings({ describe: () => { throw new Error('bad'); } }), undefined);
});

test('plugin display metadata ships a Chinese description and DSH locale resources', () => {
  const pkg = readJson('package.json');
  assert.equal(hasHan(pkg.description), true);
  assert.equal(pkg.exports['./locale/*.json'], './locale/*.json');
  assert.equal(pkg.files.includes('locale'), true);
  const zh = readJson('locale/zh.json');
  const en = readJson('locale/en.json');
  assert.equal(zh.meta.title, 'DSH Adapter');
  assert.equal(en.meta.title, 'DSH Adapter');
  assert.equal(hasHan(zh.meta.description), true);
  assert.equal(zh.meta.description, pkg.description);
  assert.equal(typeof en.meta.description, 'string');
  assert.notEqual(en.meta.description, zh.meta.description);
  const plugin = readJson('.claude-plugin/plugin.json');
  const market = readJson('.claude-plugin/marketplace.json');
  assert.equal(hasHan(plugin.description), true);
  assert.equal(hasHan(market.description), true);
  assert.equal(hasHan(market.plugins[0].description), true);
});
