// Verify a previously packed candidate against this checkout, then use its
// exact bytes when comparing the GitHub and npm downloads.
import { createHash } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

export function verifyInstalledFiles(root, installed, files) {
  const expected = new Set(files.map(file => file.path));
  function visit(dir) {
    for (const item of readdirSync(join(installed, dir), { withFileTypes: true })) {
      if (item.name === 'node_modules') continue;
      const path = dir + item.name;
      if (item.isDirectory()) { visit(path + '/'); continue; }
      if (!expected.delete(path)) throw new Error(`unexpected file in tarball: ${path}`);
      const a = readFileSync(join(root, path));
      const b = readFileSync(join(installed, path));
      if (a.equals(b)) continue;
      // Git checkouts on Windows and Linux can differ only in text line endings.
      if (!a.includes(0) && a.toString('latin1').replaceAll('\r\n', '\n') === b.toString('latin1').replaceAll('\r\n', '\n')) continue;
      throw new Error(`tarball differs from checkout: ${path}`);
    }
  }
  visit('');
  if (expected.size) throw new Error(`missing file in tarball: ${[...expected].join(', ')}`);
}

export const integrity = bytes => 'sha512-' + createHash('sha512').update(bytes).digest('base64');

export function verifyDownload(source, bytes, expected) {
  if (integrity(bytes) !== expected) throw new Error(`${source} has different bytes from the verified tarball`);
  console.log(`${source} matches ${expected}`);
}
