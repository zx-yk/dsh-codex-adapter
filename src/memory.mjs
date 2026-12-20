// Durable memory and skill notes for orchestrators.
//
// A memory is a short fact the orchestrator wants to recall across sessions
// (a convention, a path, a decision). A skill is a reusable instruction block
// (a prompt or checklist) that can be injected into a worker task. Both live in
// one JSON store under ~/.config/dsh-adapter/memory.json and are deliberately
// small: bounded count, bounded entry size, no execution.

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { randomBytes } from 'node:crypto';

const MAX_ENTRIES = 500;
const MAX_CONTENT = 32 * 1024;
const KINDS = new Set(['memory', 'skill']);

const clone = (v) => (v === undefined ? undefined : JSON.parse(JSON.stringify(v)));
const newId = (kind) => (kind === 'skill' ? 'skill-' : 'mem-') + randomBytes(5).toString('hex');

export function createMemoryStore({ file, now = () => new Date().toISOString(), maxEntries = MAX_ENTRIES } = {}) {
  if (!file) throw new Error('createMemoryStore needs a file path');
  let state = { version: 1, entries: [] };

  function load() {
    try {
      if (!existsSync(file)) return;
      const raw = JSON.parse(readFileSync(file, 'utf8'));
      if (raw && Array.isArray(raw.entries)) state = { version: 1, entries: raw.entries };
    } catch {
      state = { version: 1, entries: [] };
    }
  }

  function persist() {
    mkdirSync(dirname(file), { recursive: true });
    const tmp = file + '.tmp-' + process.pid;
    writeFileSync(tmp, JSON.stringify(state, null, 2));
    try { renameSync(tmp, file); } catch (err) {
      if (err && (err.code === 'EPERM' || err.code === 'EBUSY')) {
        try { writeFileSync(file, JSON.stringify(state, null, 2)); } finally { /* best effort */ }
        return;
      }
      throw err;
    }
  }

  load();

  function validate(input) {
    if (!input || typeof input !== 'object') throw new Error('entry must be an object');
    const kind = input.kind ?? 'memory';
    if (!KINDS.has(kind)) throw new Error("kind must be 'memory' or 'skill'");
    if (typeof input.name !== 'string' || input.name.trim() === '') throw new Error('name must be a non-empty string');
    if (typeof input.content !== 'string' || input.content.trim() === '') throw new Error('content must be a non-empty string');
    if (input.content.length > MAX_CONTENT) throw new Error(`content too large (max ${MAX_CONTENT} chars)`);
    return kind;
  }

  return {
    list({ kind, tag } = {}) {
      let out = state.entries;
      if (kind !== undefined) out = out.filter((e) => e.kind === kind);
      if (tag !== undefined) out = out.filter((e) => Array.isArray(e.tags) && e.tags.includes(tag));
      return clone(out);
    },

    get(id) { return clone(state.entries.find((e) => e.id === id) ?? null); },

    save(input) {
      const kind = validate(input);
      const existing = input.id ? state.entries.find((e) => e.id === input.id) : undefined;
      const stamp = now();
      const entry = {
        id: existing?.id ?? newId(kind),
        kind,
        name: input.name.trim(),
        content: input.content,
        tags: Array.isArray(input.tags) ? [...new Set(input.tags.map(String))] : (existing?.tags ?? []),
        createdAt: existing?.createdAt ?? stamp,
        updatedAt: stamp,
      };
      if (!existing && state.entries.length >= maxEntries) throw new Error(`entry limit reached (${maxEntries})`);
      if (existing) state.entries[state.entries.indexOf(existing)] = entry;
      else state.entries.push(entry);
      persist();
      return clone(entry);
    },

    remove(id) {
      const idx = state.entries.findIndex((e) => e.id === id);
      if (idx === -1) return false;
      state.entries.splice(idx, 1);
      persist();
      return true;
    },

    /** Case-insensitive substring search over name, content and tags. */
    search(query, { kind } = {}) {
      const q = String(query ?? '').toLowerCase();
      if (!q) return [];
      return clone(state.entries.filter((e) => {
        if (kind !== undefined && e.kind !== kind) return false;
        return [e.name, e.content, ...(e.tags ?? [])].some((v) => String(v).toLowerCase().includes(q));
      }));
    },
  };
}

export const MEMORY_MAX = MAX_ENTRIES;
export const MEMORY_CONTENT_MAX = MAX_CONTENT;
