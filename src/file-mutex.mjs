import { openSync, closeSync, mkdirSync, writeFileSync, readFileSync, unlinkSync, statSync } from 'node:fs';
import { dirname } from 'node:path';

export function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch (err) { return err?.code === 'EPERM'; }
}

/** Serialize short synchronous file updates shared by Hub and MCP processes. */
export function withFileMutex(path, fn) {
  mkdirSync(dirname(path), { recursive: true });
  let held = false;
  const deadline = Date.now() + 5000;
  for (;;) {
    try {
      const fd = openSync(path, 'wx');
      try { writeFileSync(fd, String(process.pid)); } finally { closeSync(fd); }
      held = true;
      break;
    } catch (err) {
      if (err?.code !== 'EEXIST') break; // cannot lock: proceed unlocked
      let stale = false;
      let holderPid = NaN;
      try { holderPid = Number(readFileSync(path, 'utf8').trim()); } catch { /* unreadable */ }
      if (Number.isInteger(holderPid) && holderPid > 0) stale = !pidAlive(holderPid);
      else { try { stale = Date.now() - statSync(path).mtimeMs > 5000; } catch { stale = true; } }
      if (stale) { try { unlinkSync(path); } catch {} continue; }
      if (Date.now() >= deadline) break;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 15);
    }
  }
  try { return fn(); } finally { if (held) { try { unlinkSync(path); } catch {} } }
}
