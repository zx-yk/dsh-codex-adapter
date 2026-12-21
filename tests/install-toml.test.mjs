// The TOML the installers write must parse (#12).
//
// A Windows install path placed raw between double quotes is not TOML:
// `C:\Users\...` opens a `\U` unicode escape and `\node_modules` a `\n`, so
// grok refused to start ("too few unicode value digits"). The check parses
// with a real TOML parser (Python's tomllib) rather than comparing strings,
// since a string comparison would only restate the quoting rule under test.

import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setLang } from '../src/i18n.mjs';

const PY_PARSE = 'import sys, json, tomllib; print(json.dumps(tomllib.loads(sys.stdin.read())))';
// `python3` on Windows is often a .cmd shim that spawnSync cannot start
// without a shell; `python.exe` is the reliable name there.
const PY = process.platform === 'win32' ? 'python' : 'python3';

function parseToml(text) {
  const r = spawnSync(PY, ['-c', PY_PARSE], { input: text, encoding: 'utf8' });
  if (r.error || r.status !== 0) {
    return { ok: false, error: (r.stderr || String(r.error)).trim() };
  }
  return { ok: true, value: JSON.parse(r.stdout) };
}

const hasTomllib = spawnSync(PY, ['-c', 'import tomllib'], { encoding: 'utf8' }).status === 0;

// The installer migrates ~/.config at import time; keep that off the real home.
let home;
let install;
before(async () => {
  home = mkdtempSync(join(tmpdir(), 'dsh-adapter-toml-'));
  process.env.HOME = home;
  process.env.CODEX_HOME = join(home, '.codex');
  install = await import('../src/install/install.mjs');
});

test('a Windows path survives the round trip', { skip: !hasTomllib && 'python3 tomllib unavailable' }, () => {
  const path = 'C:\\Users\\kk\\.dsh\\profiles\\web\\node_modules\\@zseven-w\\dsh-adapter\\lib\\server.mjs';

  // The shape that shipped: rejected by the parser.
  assert.equal(parseToml(`args = ["${path}"]\n`).ok, false);

  const parsed = parseToml(`args = [${install.tomlString(path)}]\n`);
  assert.ok(parsed.ok, parsed.error);
  assert.deepEqual(parsed.value.args, [path]);
});

test('quotes and control characters survive the round trip', { skip: !hasTomllib && 'python3 tomllib unavailable' }, () => {
  for (const path of [`C:\\Users\\O'Brien\\x`, '/home/a "b"/x', 'C:\\tab\there', 'del\x7fchar']) {
    const parsed = parseToml(`v = ${install.tomlString(path)}\n`);
    assert.ok(parsed.ok, `${JSON.stringify(path)}: ${parsed.error}`);
    assert.equal(parsed.value.v, path);
  }
});

test('installGrok writes a config.toml that parses', { skip: !hasTomllib && 'python3 tomllib unavailable' }, () => {
  const result = install.installGrok({ home });
  assert.ok(result.ok);
  const parsed = parseToml(readFileSync(join(home, '.grok', 'config.toml'), 'utf8'));
  assert.ok(parsed.ok, parsed.error);
  const server = parsed.value.mcp_servers['dsh-adapter'];
  // installGrok resolves the launcher (system/bundled node or Electron), so
  // the command is a concrete path on most machines, not the bare string.
  assert.match(server.command, /(^|[\\/])node(\.exe)?$/i);
  assert.match(server.args[0], /server\.mjs$/);
});

test('installed Codex roles inherit the dispatcher model and select their DSH tier', { skip: !hasTomllib && 'python3 tomllib unavailable' }, () => {
  install.installCodex({ home });
  for (const tier of ['flash', 'pro']) {
    const f = `ds-${tier}.toml`;
    const parsed = parseToml(readFileSync(join(home, '.codex', 'agents', f), 'utf8'));
    assert.ok(parsed.ok, `${f}: ${parsed.error}`);
    assert.equal(parsed.value.name, `ds-${tier}`);
    assert.equal(Object.hasOwn(parsed.value, 'model'), false, f);
    assert.ok(parsed.value.developer_instructions.includes(`tier "${tier}"`), f);
    assert.match(parsed.value.mcp_servers['dsh-adapter'].args[0], /server\.mjs$/);
    assert.doesNotMatch(parsed.value.mcp_servers['dsh-adapter'].args[0], /[\\/]Users[\\/]fini|[\\/]home[\\/]fini/);
  }
});

test('Codex install returns a localized restart notice', () => {
  setLang('zh');
  try {
    const result = install.installCodex({ home });
    assert.equal(result.notice, '本地文件已更新，需要重启 Codex');
    assert.ok(result.actions.includes('本地文件已更新，需要重启 Codex'));
  } finally {
    setLang('en');
  }
});

test.after(() => rmSync(home, { recursive: true, force: true }));
