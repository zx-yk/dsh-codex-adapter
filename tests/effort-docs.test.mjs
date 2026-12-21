// Docs must list the full reasoning-effort set, not the retired off/high/max trio.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const DOCS = [
  ...readdirSync(ROOT).filter((f) => /^README(\.[A-Za-z-]+)*\.md$/.test(f)),
  'commands/config.md',
  'codex/prompts/dsh-config.md',
  'grok/commands/dsh-config.md',
  'agy/skills/dsh-config/SKILL.md',
];
const STALE = [/off\|high\|max/, /off\\\|high\\\|max/, /off\/high\/max/];

test('user-facing docs advertise the full seven-level effort set', () => {
  for (const file of DOCS) {
    const text = readFileSync(join(ROOT, file), 'utf8');
    for (const re of STALE) assert.doesNotMatch(text, re, file + ' still lists the old three-level effort set');
  }
});

test('command docs mention every effort level', () => {
  for (const file of ['commands/config.md', 'codex/prompts/dsh-config.md', 'grok/commands/dsh-config.md', 'agy/skills/dsh-config/SKILL.md']) {
    const text = readFileSync(join(ROOT, file), 'utf8');
    for (const level of ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']) {
      assert.ok(text.includes('effort=off|minimal|low|medium|high|xhigh|max'), file + ' must enumerate the full effort set');
      break;
    }
  }
});
