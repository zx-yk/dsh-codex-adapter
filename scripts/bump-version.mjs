#!/usr/bin/env node
// node scripts/bump-version.mjs <version|patch|minor|major>
// MCP and Hub now derive the version from package.json at build/load time.
import { existsSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runPackage } from './package-cli.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const read = file => readFileSync(join(root, file), 'utf8');
const current = JSON.parse(read('package.json')).version;
const input = process.argv[2];
const version = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;
if (!version.test(current)) throw new Error('unparseable current version: ' + current);
const [major, minor, patch] = current.split('-', 1)[0].split('.').map(Number);
const next = new Map([
  ['major', `${major + 1}.0.0`],
  ['minor', `${major}.${minor + 1}.0`],
  ['patch', `${major}.${minor}.${patch + 1}`],
]).get(input) ?? input;
if (!version.test(next)) throw new Error('usage: node scripts/bump-version.mjs <version|patch|minor|major>');
if (next === current) throw new Error(`version is already ${current}`);

// Prepare every edit before the first write, including all translated badges.
const readmes = readdirSync(root).filter(file => /^README(\.[A-Za-z-]+)*\.md$/.test(file)).sort();
if (readmes.length < 15) throw new Error(`expected at least 15 README files, found ${readmes.length}`);
const edits = new Map();
const before = new Map();
for (const file of ['package.json', '.claude-plugin/plugin.json', ...readmes]) {
  const text = read(file);
  const marker = file.endsWith('.json') ? /("version"\s*:\s*")([^"]+)(")/ : /(<code data-adapter-version>)([^<]+)(<\/code>)/g;
  const updated = text.replace(marker, (_, left, value, right) => {
    if (value !== current) throw new Error(`${file} has version ${value}, expected ${current}`);
    return left + next + right;
  });
  if (updated === text) throw new Error(`could not find version marker in ${file}`);
  before.set(file, text);
  edits.set(file, updated);
}
for (const file of ['lib/client.js', 'lib/server.mjs']) {
  const path = join(root, file);
  before.set(file, existsSync(path) ? readFileSync(path) : null);
}
runPackage('npm', ['--version'], { cwd: root });

try {
  for (const [file, text] of edits) writeFileSync(join(root, file), text);
  runPackage('npm', ['run', 'build'], { cwd: root, stdio: 'inherit' });
} catch (err) {
  for (const [file, content] of before) {
    if (content === null) rmSync(join(root, file), { force: true });
    else writeFileSync(join(root, file), content);
  }
  throw err;
}
console.log(`${current} -> ${next} (${readmes.length} README badges). Commit the changes before releasing.`);
