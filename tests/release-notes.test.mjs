// Release notes are checked in per tag and must describe functional changes
// only, without personal information (names, emails, handles, machine paths).
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const DIR = join(ROOT, 'docs', 'releases');

test('release notes exist for v0.2.30 and stay free of personal details', () => {
  assert.ok(existsSync(DIR), 'docs/releases directory is missing');
  const files = readdirSync(DIR).filter((f) => /^v\d+\.\d+\.\d+\.md$/.test(f));
  assert.ok(files.includes('v0.2.30.md'), 'v0.2.30 release notes are missing');
  for (const file of files) {
    const text = readFileSync(join(DIR, file), 'utf8');
    assert.ok(text.trim().length > 0, file + ' is empty');
    assert.match(text, /[\u4e00-\u9fff]/, file + ' must be written in Chinese');
    assert.doesNotMatch(text, /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/, file + ' contains an email address');
    assert.doesNotMatch(text, /^\s*(author|maintainer|co-authored-by)\s*:/im, file + ' contains an author line');
    assert.doesNotMatch(text, /\b[A-Za-z]:\\|\/Users\/|\/home\//, file + ' contains a machine-specific path');
  }
});

test('the release workflow and sync script publish docs/releases notes when present', () => {
  const workflow = readFileSync(join(ROOT, '.github', 'workflows', 'github-release.yml'), 'utf8');
  const script = readFileSync(join(ROOT, 'scripts', 'sync-github-releases.mjs'), 'utf8');
  assert.match(workflow, /docs\/releases\/\$tag\.md/, 'workflow must read docs/releases/<tag>.md');
  assert.match(script, /docs['", ]+releases/, 'sync script must read docs/releases/<tag>.md');
  assert.match(workflow, /git tag --list 'v\*'/, 'workflow must compare against the newest v* tag');
  const guide = readFileSync(join(ROOT, 'docs', 'RELEASING.md'), 'utf8');
  assert.match(guide, /docs\/releases\/vX\.Y\.Z\.md/, 'RELEASING.md must document the release notes file');
  assert.match(guide, /personal/i, 'RELEASING.md must forbid personal information in release notes');
});
