// README consistency: 15 translations, one version marker, one switcher order.
//
// Why this test exists: README.zh.md sat at 0.1.22 while the package shipped
// 0.2.8, and 13 translations advertised "DSH 0.1.1-rc.1" long after the host
// requirement moved to 0.2.2-rc.1+. The switcher was also hand-edited per file,
// so some translations linked to the English README.md as the default and one
// even bolded English on a non-English page. Every one of those drifts is
// invisible to a build and obvious to a reader, which is exactly the class of
// defect a test should own.

import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'));

// README.md is the Simplified Chinese page (the project's primary audience);
// English lives in README.en.md.
const CANONICAL = [
  ['README.md', '简体中文'],
  ['README.en.md', 'English'],
  ['README.zh-TW.md', '繁體中文'],
  ['README.ja.md', '日本語'],
  ['README.ko.md', '한국어'],
  ['README.fr.md', 'Français'],
  ['README.es.md', 'Español'],
  ['README.de.md', 'Deutsch'],
  ['README.pt.md', 'Português'],
  ['README.ru.md', 'Русский'],
  ['README.hi.md', 'हिन्दी'],
  ['README.tr.md', 'Türkçe'],
  ['README.th.md', 'ไทย'],
  ['README.vi.md', 'Tiếng Việt'],
  ['README.id.md', 'Bahasa Indonesia'],
];
const FILES = CANONICAL.map(([file]) => file);
const read = (file) => readFileSync(join(ROOT, file), 'utf8');

function switcherLine(text) {
  return text.split('\n').find((line) => line.includes('README.zh-TW.md') && line.includes('<a href'));
}

test('exactly the 15 expected README files exist (no stale README.zh.md)', () => {
  const found = readdirSync(ROOT).filter((f) => /^README(\.[A-Za-z-]+)*\.md$/.test(f)).sort();
  assert.deepEqual(found, [...FILES].sort());
  assert.equal(existsSync(join(ROOT, 'README.zh.md')), false, 'README.zh.md is superseded by README.md');
});

test('README.md is the Simplified Chinese page and README.en.md the English one', () => {
  const primary = read('README.md');
  assert.match(primary, /<b>简体中文<\/b>/, 'README.md must bold 简体中文 in its switcher');
  assert.match(primary, /[\u4e00-\u9fff]{4,}/, 'README.md must contain Chinese prose');
  const english = read('README.en.md');
  assert.match(english, /<b>English<\/b>/, 'README.en.md must bold English in its switcher');
  assert.ok(english.includes('## Quick start'), 'README.en.md must be the English document');
});

test('every README carries the package version in the stable marker', () => {
  for (const file of FILES) {
    const text = read(file);
    const found = [...text.matchAll(/<code data-adapter-version>([^<]+)<\/code>/g)].map((m) => m[1]);
    assert.equal(found.length, 1, file + ' must carry exactly one data-adapter-version marker');
    assert.equal(found[0], pkg.version, file + ' version badge drifted from package.json');
  }
});

test('every README lists all 15 languages in the same order, Chinese first', () => {
  for (const file of FILES) {
    const line = switcherLine(read(file));
    assert.ok(line, file + ' has no language switcher line');
    const hrefs = [...line.matchAll(/href="\.\/([^"]+)"/g)].map((m) => m[1]);
    assert.deepEqual(hrefs, FILES, file + ' switcher order drifted');
    assert.ok(line.trimStart().startsWith('<a href="./README.md">'), file + ' switcher must lead with README.md');
    for (const [target, label] of CANONICAL) {
      const expected = target === file ? `<a href="./${target}"><b>${label}</b></a>` : `<a href="./${target}">${label}</a>`;
      assert.ok(line.includes(expected), file + ' is missing or mis-bolds ' + target);
    }
  }
});

test('every README states the same DSH host requirement', () => {
  const versions = new Set();
  for (const file of FILES) {
    const m = /DSH[^<]*<code>([^<]+)<\/code>/.exec(read(file));
    assert.ok(m, file + ' does not state a DSH requirement');
    versions.add(m[1]);
  }
  assert.equal(versions.size, 1, 'DSH requirement differs between READMEs: ' + [...versions].join(', '));
  assert.equal([...versions][0], '0.2.2-rc.1+');
});

test('the primary READMEs link only to files that exist', () => {
  for (const file of ['README.md', 'README.en.md']) {
    const text = read(file);
    const links = [...text.matchAll(/\]\((\.\/[^)\s]+|docs\/[^)\s]+)\)/g)].map((m) => m[1]);
    assert.ok(links.length >= 5, file + ' should link to local documents');
    for (const link of links) {
      const target = link.replace(/#.*$/, '');
      assert.ok(existsSync(join(ROOT, target)), file + ' links to a missing file: ' + link);
    }
  }
});

test('no README still points at the removed README.zh.md page', () => {
  for (const file of FILES) {
    assert.ok(!read(file).includes('README.zh.md'), file + ' still references the removed README.zh.md');
  }
});
