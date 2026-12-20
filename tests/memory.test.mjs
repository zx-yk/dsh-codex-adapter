import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createMemoryStore, MEMORY_MAX } from '../src/memory.mjs';

function makeStore() {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-memory-'));
  const file = join(dir, 'memory.json');
  const store = createMemoryStore({ file });
  return { store, file, dir };
}

test('memory and skill entries persist across reload', () => {
  const { store, file, dir } = makeStore();
  const m = store.save({ kind: 'memory', name: 'convention', content: 'run tests before commit', tags: ['ci'] });
  assert.match(m.id, /^mem-/);
  const s = store.save({ kind: 'skill', name: 'review', content: 'check for secrets' });
  assert.match(s.id, /^skill-/);
  const again = createMemoryStore({ file });
  assert.equal(again.list().length, 2);
  assert.equal(again.list({ kind: 'skill' })[0].name, 'review');
  assert.equal(again.list({ tag: 'ci' })[0].id, m.id);
  rmSync(dir, { recursive: true, force: true });
});

test('memory save validates and updates keep createdAt', () => {
  const { store, dir } = makeStore();
  assert.throws(() => store.save({}), /name must be/);
  assert.throws(() => store.save({ name: 'x', content: 'y', kind: 'bad' }), /kind must be/);
  assert.throws(() => store.save({ name: '', content: 'y' }), /name must be/);
  assert.throws(() => store.save({ name: 'x', content: '' }), /content must be/);
  const a = store.save({ name: 'n', content: 'c' });
  const b = store.save({ id: a.id, name: 'n2', content: 'c2' });
  assert.equal(b.id, a.id);
  assert.equal(b.createdAt, a.createdAt);
  assert.equal(store.get(a.id).name, 'n2');
  assert.equal(store.get('nope'), null);
  rmSync(dir, { recursive: true, force: true });
});

test('memory search, remove and cap', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-memory-'));
  const store = createMemoryStore({ file: join(dir, 'm.json'), maxEntries: 2 });
  store.save({ kind: 'memory', name: 'Path', content: 'repo is at D:/x' });
  store.save({ kind: 'skill', name: 'Deploy', content: 'run release script' });
  assert.equal(store.search('repo').length, 1);
  assert.equal(store.search('REPO', { kind: 'memory' }).length, 1);
  assert.equal(store.search('', { kind: 'skill' }).length, 0);
  assert.throws(() => store.save({ name: 'third', content: 'x' }), /limit/);
  const first = store.list()[0];
  assert.equal(store.remove(first.id), true);
  assert.equal(store.remove('nope'), false);
  assert.equal(MEMORY_MAX > 0, true);
  rmSync(dir, { recursive: true, force: true });
});
