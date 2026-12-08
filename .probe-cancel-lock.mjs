import { WorkerRegistry } from './src/hub/index.mjs';
import { hubViewTerminal } from './src/cwd-lock.mjs';

const shard = { publish() {}, writer: 'test' };
const ctx = {
  get(name) {
    if (name === 'loader') return { await: async () => {} };
    if (name === 'agentPresets') return undefined;
    return undefined;
  },
  sessions: { flush: async () => {} },
  logger: { info() {}, warn() {} },
};
const r = new WorkerRegistry(ctx, shard);
r.getConfig = () => ({ stall_timeout_seconds: 600, idle_release_seconds: 300 });

const calls = [];
const agent = {
  steer: (m) => calls.push(['steer']),
  cancel: () => calls.push(['cancel']),
  whenIdle: async () => { calls.push(['whenIdle']); },
  session: {},
};
const job = {
  id: 'hub-c1', sessionId: 'session-c1', status: 'running', cwd: '/repo/c1', mode: 'hub',
  messages: { delivered: 0, pending: 0, refused: 0 }, waiters: [],
  handle: { agent, dispose: async () => { calls.push(['dispose']); } },
};
r.jobs.set(job.id, job);

const out = await r.cancel(job.id);
const terminal = hubViewTerminal(out);
console.log(JSON.stringify({
  status: out.status,
  disposing: out.disposing,
  handleStillWarm: Boolean(out.handle),
  hubViewTerminal: terminal,
  calls,
}, null, 2));
