import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');

test('package declares the supported DSH host range in engines.dsh', () => {
  const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'));
  assert.deepEqual(pkg.engines.dsh.split(' || '), [
    '>=0.2.2-rc.1 <0.4.0-0',
    '>=0.3.0-rc.1 <0.4.0-0',
    '>=0.4.0-rc.1 <0.5.0-0',
  ]);
});
