import { mkdirSync, writeFileSync, readFileSync, unlinkSync, statSync } from 'node:fs';
import { dirname } from 'node:path';

export function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch (err) { return err?.code === 'EPERM'; }
}

const pause = new Int32Array(new SharedArrayBuffer(4));
const busy = err => ['EPERM', 'EBUSY', 'EACCES'].includes(err.code);

function clearStaleLock(path) {
  try {
    const pid = Number(readFileSync(path, 'utf8'));
    if (pid > 0 ? !pidAlive(pid) : Date.now() - statSync(path).mtimeMs > 5000) unlinkSync(path);
  } catch (err) {
    // A disappeared lock was released. Unlinking by name now could remove
    // the next writer's lock.
    if (err.code !== 'ENOENT' && !busy(err)) throw err;
  }
}

/** Serialize short synchronous file updates shared by Hub and MCP processes. */
export function withFileMutex(path, fn) {
  mkdirSync(dirname(path), { recursive: true });
  const deadline = Date.now() + 5000;
  for (;;) {
    try {
      writeFileSync(path, String(process.pid), { flag: 'wx' });
      break;
    } catch (err) {
      if ((err.code !== 'EEXIST' && !busy(err)) || Date.now() >= deadline) throw err;
      Atomics.wait(pause, 0, 0, 15);
      if (err.code === 'EEXIST') clearStaleLock(path);
    }
  }
  try { return fn(); }
  finally {
    // A Windows reader can briefly delay removal of the lock.
    for (let attempt = 0; ; attempt++) {
      try { unlinkSync(path); break; }
      catch (err) {
        if (!busy(err) || attempt >= 3) throw err;
        Atomics.wait(pause, 0, 0, 15);
      }
    }
  }
}
