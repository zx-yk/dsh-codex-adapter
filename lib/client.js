window.__ModuleLoader__.load({ id: "@zoraxylia/dsh-codex-adapter", factory: (require) => {
var module = { exports: {} }; var exports = module.exports;
Object.defineProperty(exports, Symbol.toStringTag, { value: "Module" });
let react = require("react");
let react_dom = require("react-dom");
let react_jsx_runtime = require("react/jsx-runtime");
//#region src/client/config-save.mjs
/** Persist one optimistic config patch and reconcile the UI with server state. */
async function persistConfigPatch(patch, { post, get, onConfig, onNotice, copy }) {
	try {
		const response = await post("/config", patch);
		if (response.ok !== true) throw new Error(String(response.error ?? `HTTP ${response.status ?? "error"}`));
		onConfig(response.config);
		onNotice(copy.saved);
		return true;
	} catch (error) {
		let detail = String(error?.message ?? error);
		try {
			const latest = await get("/config");
			if (latest.ok && latest.config) onConfig(latest.config);
			else detail = `${detail} (${copy.emptyResponse("/config", latest.status ?? 0)})`;
		} catch {}
		onNotice(`${copy.saveFailed} ${detail}`);
		return false;
	}
}
//#endregion
//#region src/client/history-view.mjs
/**
* Four summary tiles shown above the history table. Labels come from the
* active locale copy; values fall back to zero before the first response so
* the panel never renders "undefined" while /history is still pending.
*/
function historyStatItems(stats, copy) {
	return [
		{
			key: "total",
			label: copy.historyTotal,
			value: stats?.total ?? 0
		},
		{
			key: "done",
			label: copy.historyDone,
			value: stats?.done ?? 0
		},
		{
			key: "failed",
			label: copy.historyFailed,
			value: stats?.failed ?? 0
		},
		{
			key: "avg",
			label: copy.historyAvg,
			value: formatHistoryAvg(stats?.avgSeconds)
		}
	];
}
const pad2 = (n) => String(n).padStart(2, "0");
/** A calendar day ends at the following local midnight, including DST changes. */
function historyPath(filters, page) {
	const search = new URLSearchParams({
		limit: String(25),
		offset: String(page * 25)
	});
	for (const [key, value] of Object.entries(filters)) {
		if (!value || key === "project" && filters.project_id) continue;
		if (key === "from" || key === "to") {
			const day = /* @__PURE__ */ new Date(value + "T00:00:00");
			if (key === "to") day.setDate(day.getDate() + 1);
			search.set(key, day.toISOString());
		} else search.set(key, value);
	}
	return "/history?" + search;
}
/** "12s" / "1m05s" / "2h05m" — never an unbounded seconds count. */
function formatHistoryAvg(seconds) {
	const s = Math.max(0, Math.round(Number(seconds) || 0));
	if (s >= 3600) return `${Math.floor(s / 3600)}h${pad2(Math.floor(s % 3600 / 60))}m`;
	if (s >= 60) return `${Math.floor(s / 60)}m${pad2(s % 60)}s`;
	return `${s}s`;
}
/** Local calendar day key for `now`, matching historyDayKey. */
function historyTodayKey(now = /* @__PURE__ */ new Date()) {
	return `${now.getFullYear()}-${pad2(now.getMonth() + 1)}-${pad2(now.getDate())}`;
}
/**
* Local calendar day key ("YYYY-MM-DD") for a history row timestamp. Rows
* without a parseable timestamp land in the "unknown" bucket at the end.
*/
function historyDayKey(iso) {
	const d = new Date(iso ?? "");
	if (Number.isNaN(d.getTime())) return "unknown";
	return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
}
/**
* Group history rows by day, newest day first, preserving row order inside
* each group. The board expands one day at a time; the default day is today
* when it has rows, otherwise the newest day that does.
*/
function groupHistoryByDay(rows) {
	const groups = /* @__PURE__ */ new Map();
	for (const row of Array.isArray(rows) ? rows : []) {
		const day = historyDayKey(row?.startedAt ?? row?.endedAt);
		const list = groups.get(day);
		if (list) list.push(row);
		else groups.set(day, [row]);
	}
	return [...groups.entries()].map(([day, items]) => ({
		day,
		items,
		count: items.length
	})).sort((a, b) => {
		if (a.day === "unknown") return 1;
		if (b.day === "unknown") return -1;
		return a.day < b.day ? 1 : a.day > b.day ? -1 : 0;
	});
}
/** The day group to expand first: today when present, else the newest day. */
function defaultHistoryDay(days, now = /* @__PURE__ */ new Date()) {
	if (!Array.isArray(days) || days.length === 0) return null;
	const today = historyTodayKey(now);
	return days.some((d) => d.day === today) ? today : days[0].day;
}
/** "3m4s ago"-style readable age for a timestamp (ISO string or epoch ms). */
function timeAgo(ts) {
	if (ts === void 0 || ts === null || ts === "") return "";
	const at = +new Date(ts);
	if (!Number.isFinite(at)) return "";
	const s = Math.max(0, Math.round((Date.now() - at) / 1e3));
	if (s < 60) return `${s}s`;
	if (s < 3600) return `${Math.floor(s / 60)}m`;
	return `${Math.floor(s / 3600)}h${Math.floor(s % 3600 / 60)}m`;
}
/**
* Epoch ms at which an orphaned job was last known alive. Its elapsed clock
* freezes here instead of running forever: an orphaned job is no longer
* reporting, so counting minutes past its last sighting is meaningless.
*/
function orphanFreezeAt(job) {
	const explicit = job?.orphan?.lastSeenAt;
	const explicitAt = typeof explicit === "number" && Number.isFinite(explicit) ? explicit : typeof explicit === "string" && explicit !== "" ? Date.parse(explicit) : NaN;
	if (Number.isFinite(explicitAt)) return explicitAt;
	const candidates = [
		job?.originShardUpdatedAt,
		job?.lastEventAt,
		job?.lastSeenAt,
		job?.startedAt
	];
	let best = NaN;
	for (const c of candidates) {
		let t = NaN;
		if (typeof c === "number" && Number.isFinite(c)) t = c;
		else if (typeof c === "string" && c !== "") {
			const parsed = Date.parse(c);
			if (Number.isFinite(parsed)) t = parsed;
		}
		if (Number.isFinite(t) && (!Number.isFinite(best) || t > best)) best = t;
	}
	return best;
}
/**
* Seconds a job was actually reachable: ended jobs stop at endedAt, orphaned
* jobs stop at their last-seen time, and time spent disconnected is removed
* via pausedMs so a reconnect resumes where the clock stopped.
*/
function activeElapsedSeconds(job, now = Date.now()) {
	const start = Date.parse(job?.startedAt ?? "");
	if (!Number.isFinite(start)) return null;
	const paused = Number.isFinite(job?.pausedMs) ? Math.max(0, job.pausedMs) : 0;
	const status = job?.status;
	const active = status === "running" || status === "needs_input";
	let end;
	if (job?.endedAt) end = Date.parse(job.endedAt);
	else if (status === "orphaned") end = orphanFreezeAt(job);
	else if (active) end = now;
	else end = NaN;
	if (!Number.isFinite(end)) return null;
	return Math.max(0, Math.round((end - start - paused) / 1e3));
}
/** "7m42s" / "2h05m" / "45s"; hours for long runs so it never reads "41816m33s". */
function formatElapsed(seconds) {
	if (seconds === null || seconds === void 0 || !Number.isFinite(seconds)) return "—";
	const s = Math.max(0, Math.round(seconds));
	if (s >= 3600) return `${Math.floor(s / 3600)}h${String(Math.floor(s % 3600 / 60)).padStart(2, "0")}m`;
	if (s >= 60) return `${Math.floor(s / 60)}m${String(s % 60).padStart(2, "0")}s`;
	return `${s}s`;
}
/** One-call renderer for the progress cell. */
function elapsedOf(job, now = Date.now()) {
	return formatElapsed(activeElapsedSeconds(job, now));
}
function isQueued(job) {
	return job.status === "running" && job.queued === true && job.originWriterAlive !== false;
}
function isExecuting(job) {
	return job.status === "running" && !job.queued && job.originWriterAlive !== false;
}
/** Auto refresh waits for an in-flight snapshot. A manual refresh supersedes
* it, and a stalled connection must not block the board indefinitely. */
function createJobPoll(load, onJobs, onError) {
	let pending = null;
	const cancel = () => {
		pending?.abort();
		pending = null;
	};
	const refresh = async (force = false) => {
		if (pending && !force) return;
		cancel();
		const request = pending = new AbortController();
		const timeout = setTimeout(() => request.abort(), 3e4);
		try {
			const jobs = await load(request.signal);
			if (request === pending) onJobs(jobs);
		} catch (error) {
			if (request === pending) onError(error);
		} finally {
			clearTimeout(timeout);
			if (request === pending) pending = null;
		}
	};
	return {
		refresh,
		cancel
	};
}
/** A short job can start and finish between polls. Ignore older jobs first seen
* after a reconnect, but still report transitions of jobs active at mount. */
function jobNoticeChanges(previous, jobs, mountedAt) {
	const statuses = new Map(previous);
	const changed = [];
	const continued = /* @__PURE__ */ new Set();
	for (const job of jobs) {
		const prior = previous?.get(job.id);
		statuses.set(job.id, job.status);
		if (!previous || prior === job.status) continue;
		if (prior === "needs_input" && job.status === "continued") continued.add(job.id);
		if (!prior && !(Date.parse(job.startedAt) >= mountedAt)) continue;
		if ([
			"done",
			"failed",
			"needs_input"
		].includes(job.status)) changed.push(job);
	}
	return {
		statuses,
		changed,
		continued
	};
}
/** Ordering rank: running → orphaned → everything else (finished). */
function rankOf(j) {
	return j?.status === "running" || j?.status === "needs_input" ? 0 : j?.status === "orphaned" ? 1 : 2;
}
/** Check history once when a row would become orphaned. Reuse the board's
* bounded cache for recovered summaries, never the full answer or event log. */
async function boardSnapshot(live, ghosts, lookup) {
	const rows = new Map(live.map((job) => [job.id, job]));
	const missing = [];
	for (const [id, g] of Object.entries(ghosts)) {
		if (g.settled || !g.job || rows.has(id)) continue;
		if (g.job.from_history) rows.set(id, g.job);
		else if (g.misses === 1 && g.job.originWriterAlive !== false) missing.push(id);
	}
	for (const job of live) {
		if (job.originWriterAlive !== false || rankOf(job) !== 0) continue;
		const previous = ghosts[job.id]?.job;
		if (previous?.from_history) rows.set(job.id, previous);
		else if (previous?.originWriterAlive !== false) missing.push(job.id);
	}
	await Promise.all(missing.map(async (id) => {
		const saved = await lookup(id).catch(() => null);
		if (!saved?.from_history) return;
		const { result, message_log, events, ...summary } = saved;
		rows.set(id, summary);
	}));
	const continued = /* @__PURE__ */ new Map();
	for (const job of rows.values()) if (job.status === "done" && job.continued_from) continued.set(job.continued_from, job.id);
	return [...rows.values()].map((job) => {
		const successor = job.continued_by ?? continued.get(job.id);
		return job.status === "needs_input" && successor ? {
			...job,
			status: "continued",
			continued_by: successor
		} : job;
	});
}
/**
* Fold a fresh OK /jobs snapshot into the ghost registry. Running jobs are
* (re-)registered with a fresh snapshot; a previously-running job missing
* from ORPHAN_MISSES consecutive OK snapshots becomes an orphaned ghost —
* rendered on the board instead of silently disappearing (WPC10 incident:
* a hub restart killed a running job and erased every trace of it).
* A non-OK fetch must never reach this function.
*/
function reconcileGhosts(live, ghosts, now) {
	const next = {};
	const terminal = /* @__PURE__ */ new Set();
	for (const j of live ?? []) {
		if (!j || !j.id) continue;
		const prev = ghosts?.[j.id];
		if (j.from_history) {
			next[j.id] = {
				job: j,
				lastSeenAt: prev?.lastSeenAt ?? now,
				misses: 0
			};
			continue;
		}
		if (j.status === "running" || j.status === "needs_input") {
			let pausedMs = Number.isFinite(prev?.pausedMs) ? prev.pausedMs : 0;
			if (prev && prev.job?.status === "orphaned") {
				const frozenAt = orphanFreezeAt(prev.job);
				if (Number.isFinite(frozenAt) && now > frozenAt) pausedMs += now - frozenAt;
			}
			next[j.id] = {
				job: j,
				lastSeenAt: now,
				misses: 0,
				...pausedMs > 0 ? { pausedMs } : {}
			};
		} else {
			let pausedMs = Number.isFinite(prev?.pausedMs) ? prev.pausedMs : 0;
			if (prev && prev.job?.status === "orphaned") {
				const frozenAt = orphanFreezeAt(prev.job);
				const ended = Date.parse(j.endedAt ?? "");
				const resumeAt = Number.isFinite(ended) ? ended : now;
				if (Number.isFinite(frozenAt) && resumeAt > frozenAt) pausedMs += resumeAt - frozenAt;
			}
			terminal.add(j.id);
			if (pausedMs > 0) next[j.id] = {
				job: {
					id: j.id,
					status: j.status,
					startedAt: j.startedAt ?? null,
					endedAt: j.endedAt ?? null
				},
				lastSeenAt: now,
				misses: 0,
				pausedMs,
				settled: true
			};
		}
	}
	for (const [id, g] of Object.entries(ghosts ?? {})) {
		if (!g || !g.job) continue;
		if (g.settled) continue;
		if (next[id] || terminal.has(id)) continue;
		const lastSeenAt = Number.isFinite(g.lastSeenAt) ? g.lastSeenAt : now;
		const misses = (Number.isFinite(g.misses) ? g.misses : 0) + 1;
		const writerGone = g.job.originWriterAlive === false;
		const frozenAt = writerGone ? orphanFreezeAt(g.job) : NaN;
		const orphanLastSeen = Number.isFinite(frozenAt) ? Math.min(lastSeenAt, frozenAt) : lastSeenAt;
		next[id] = {
			job: misses >= 2 ? {
				...g.job,
				status: "orphaned",
				orphan: {
					kind: writerGone ? "writer-gone" : "vanished",
					origin: g.job.origin ?? null,
					lastSeenAt: orphanLastSeen
				}
			} : g.job,
			lastSeenAt,
			misses,
			...Number.isFinite(g.pausedMs) && g.pausedMs > 0 ? { pausedMs: g.pausedMs } : {}
		};
	}
	const ids = Object.keys(next).sort((a, b) => next[b].lastSeenAt - next[a].lastSeenAt);
	const liveIds = new Set((live ?? []).filter((j) => j?.id && !j.from_history && rankOf(j) === 0).map((j) => j.id));
	const ghostIds = ids.filter((id) => !liveIds.has(id) && !next[id]?.settled);
	for (const id of ghostIds.slice(40)) delete next[id];
	return next;
}
/**
* The rows the board renders: the live snapshot plus any ghost rows (jobs the
* feed no longer lists), with running jobs whose writer process is gone
* re-labeled as orphaned — sorted running-first (running → orphaned →
* finished, newest startedAt first within each group).
*/
function displayJobs(live, ghosts) {
	const rows = [];
	for (const j of live ?? []) {
		const g = j?.id ? ghosts?.[j.id] : void 0;
		const pausedMs = Number.isFinite(g?.pausedMs) ? g.pausedMs : 0;
		rows.push(pausedMs > 0 ? {
			...j,
			pausedMs
		} : j);
	}
	const seen = new Set(rows.map((j) => j?.id));
	for (const [id, g] of Object.entries(ghosts ?? {})) {
		if (seen.has(id) || !g?.job || g.settled) continue;
		const pausedMs = Number.isFinite(g.pausedMs) ? g.pausedMs : 0;
		rows.push(pausedMs > 0 ? {
			...g.job,
			pausedMs
		} : g.job);
	}
	return rows.map((j) => {
		if ((j?.status === "running" || j?.status === "needs_input") && j.originWriterAlive === false) {
			const frozen = orphanFreezeAt(j);
			return {
				...j,
				status: "orphaned",
				orphan: {
					kind: "writer-gone",
					origin: j.origin ?? null,
					lastSeenAt: Number.isFinite(frozen) ? frozen : null
				}
			};
		}
		return j;
	}).sort((a, b) => {
		const d = rankOf(a) - rankOf(b);
		if (d !== 0) return d;
		return +new Date(b?.startedAt ?? 0) - +new Date(a?.startedAt ?? 0);
	});
}
/** Older writers omit holds_lock. Their running and disposal states are the best available signal. */
function holdsWorkspace(job) {
	if (job.queued || job.originWriterAlive === false || job.status === "orphaned") return false;
	return job.holds_lock ?? (isExecuting(job) || job.disposing === true || job.workspaceHeld === true);
}
/** Dot color + label + tooltip for a job's status cell. */
function statusInfoOf(job, copy) {
	const st = job?.status;
	if (st === "orphaned") {
		if (job.orphan?.kind === "writer-gone") return {
			color: "#f0883e",
			label: copy.statusOrphaned,
			title: copy.orphanWriterGone(job.orphan?.origin ?? job.origin ?? "?")
		};
		return {
			color: "#f0883e",
			label: copy.statusOrphaned,
			title: copy.orphanVanished(timeAgo(job.orphan?.lastSeenAt) || "…")
		};
	}
	if (st === "running") {
		if (job.queued) return {
			color: "#a077d7",
			label: copy.statusQueued(job.queue_position),
			title: copy.queueWait(job.waiting_for)
		};
		if ((job.staleSeconds ?? 0) >= 120) return {
			color: "#d29922",
			label: copy.statusStalled,
			title: copy.quietTip(job.currentTool ?? "")
		};
		if (job.liveness === "stalled") {
			const last = job.activityLastEventAt ? timeAgo(job.activityLastEventAt) : "";
			return {
				color: "#d29922",
				label: copy.statusStalled,
				title: copy.stalledTip(last)
			};
		}
		if (job.originShardUpdatedAt) {
			const shardAt = +new Date(job.originShardUpdatedAt);
			const mins = Number.isFinite(shardAt) ? Math.floor((Date.now() - shardAt) / 6e4) : 0;
			if (mins >= 5) return {
				color: mins >= 10 ? "#d29922" : "#4a9eff",
				label: copy.statusRunning,
				title: copy.shardStale(mins)
			};
		}
		return {
			color: "#4a9eff",
			label: copy.statusRunning,
			title: copy.statusTitle(st)
		};
	}
	if (st === "done") return {
		color: "#3fb950",
		label: copy.statusDone,
		title: copy.statusTitle(st)
	};
	if (st === "failed" && job.stopReason === "timeout") return {
		color: "#e5484d",
		label: copy.statusTimeout,
		title: job.error || copy.statusTimeout
	};
	if (st === "needs_input") return {
		color: "#d29922",
		label: copy.statusNeedsInput,
		title: copy.statusNeedsInput
	};
	if (st === "continued") return {
		color: "#8b949e",
		label: copy.statusContinued,
		title: job.continued_by
	};
	if (st === "cancelled") return {
		color: "#f85149",
		label: copy.statusCancelled,
		title: copy.statusTitle(st)
	};
	return {
		color: "#f85149",
		label: copy.statusFailed,
		title: copy.statusTitle(st ?? "?")
	};
}
/**
* Stable localStorage key for a workspace path (FNV-1a 32-bit → hex): the
* panel keys per-workspace collapse state by this, so paths never leak into
* storage keys and survive path reordering.
*/
function workspaceKey(cwd) {
	let h = 2166136261;
	const s = cwd == null || cwd === "" ? "\0" : String(cwd);
	for (let i = 0; i < s.length; i++) {
		h ^= s.charCodeAt(i);
		h = Math.imul(h, 16777619) >>> 0;
	}
	return "w" + h.toString(16).padStart(8, "0");
}
/**
* Directory basename for the group header ("/a/b/c/" → "c", "/" → "/",
* "D:\\repo\\sub" → "sub", null → ''). Both separators are understood because
* worker cwds may be Windows paths even when the panel runs elsewhere.
*/
function basenameOf(cwd) {
	if (cwd == null || cwd === "") return "";
	const s = String(cwd);
	if (/^[\\/]+$/.test(s)) return s.includes("\\") ? "\\" : "/";
	if (/^[A-Za-z]:[\\/]+$/.test(s)) return s.slice(0, 2) + (s.includes("\\") ? "\\" : "/");
	const trimmed = s.replace(/[\\/]+$/, "");
	const i = Math.max(trimmed.lastIndexOf("/"), trimmed.lastIndexOf("\\"));
	return i < 0 ? trimmed : trimmed.slice(i + 1);
}
/**
* Abbreviated full path for the group header: $HOME collapses to ~, and a
* still-too-long result is middle-ellipsized with both head and tail kept.
* `home` is optional — browsers cannot read $HOME, so the panel calls this
* without it and gets the middle-ellipsis behavior alone.
*/
function abbrevPath(p, home) {
	let s = String(p ?? "");
	if (home) {
		const h = String(home).replace(/[\\/]+$/, "");
		const norm = (x) => x.replace(/\\/g, "/").replace(/\/+/g, "/");
		if (norm(s) === norm(h)) return "~";
		if (norm(s).startsWith(norm(h) + "/")) {
			const sep = s.charAt(h.length) === "\\" ? "\\" : "/";
			const suffix = s.slice(h.length).replace(/^[\\/]+/, "").replace(sep === "\\" ? /\//g : /\\/g, sep);
			return "~" + sep + suffix;
		}
	}
	if (s.length <= 44) return s;
	return s.slice(0, 16) + "…" + s.slice(-26);
}
/**
* WPC13 workspace grouping: every job row under its cwd; rows without a cwd
* collect in the trailing null-cwd group. Groups are sorted by path, and
* within a group running rows come first (running → orphaned → finished,
* newest startedAt first) — the finished ones feed the "已结束 (n)" fold.
* Non-job feed entries (kind: "cwd-lock" status rows) are skipped.
*/
function groupJobs(rows) {
	const byCwd = /* @__PURE__ */ new Map();
	const none = [];
	for (const j of rows ?? []) {
		if (!j || j.kind === "cwd-lock") continue;
		const cwd = j.cwd ? String(j.cwd) : null;
		const list = cwd === null ? none : byCwd.get(cwd) ?? [];
		if (cwd !== null) byCwd.set(cwd, list);
		list.push(j);
	}
	const sortJobs = (jobs) => jobs.sort((a, b) => {
		const d = rankOf(a) - rankOf(b);
		if (d !== 0) return d;
		if (isQueued(a) || isQueued(b)) return (a.queue_position ?? 0) - (b.queue_position ?? 0);
		return +new Date(b.startedAt ?? 0) - +new Date(a.startedAt ?? 0);
	});
	const groups = [...byCwd.entries()].map(([cwd, jobs]) => ({
		cwd,
		jobs: sortJobs(jobs)
	})).sort((a, b) => a.cwd.localeCompare(b.cwd));
	if (none.length > 0) groups.push({
		cwd: null,
		jobs: sortJobs(none)
	});
	return groups;
}
/**
* WPC13 lock view: which cwd is held by whom, feeding the group-header badge.
* Primary source: kind:"cwd-lock" status entries (holder = jobId / backend /
* mode / startedAt, as dsh_worker_status lists them), or a job's holds_lock
* field in the panel's /jobs feed.
*/
function workspaceLocks(rows) {
	const locks = [];
	const seen = /* @__PURE__ */ new Set();
	for (const j of rows ?? []) {
		if (!j || !j.cwd) continue;
		if (j.kind === "cwd-lock") {
			if (!j.holder) continue;
			const key = `lock:${j.cwd}:${j.holder.jobId ?? ""}`;
			if (seen.has(key)) continue;
			seen.add(key);
			locks.push({
				cwd: String(j.cwd),
				holder: j.holder
			});
			continue;
		}
		if (holdsWorkspace(j)) {
			const key = `job:${j.cwd}:${j.id ?? ""}`;
			if (seen.has(key)) continue;
			seen.add(key);
			locks.push({
				cwd: String(j.cwd),
				holder: {
					jobId: j.id,
					backend: j.backend ?? j.mode,
					mode: j.mode,
					startedAt: j.startedAt,
					cwd: String(j.cwd),
					...Number.isFinite(j.pausedMs) && j.pausedMs > 0 ? { pausedMs: j.pausedMs } : {}
				}
			});
		}
	}
	return locks;
}
/** "7m42s"-style running age since startedAt (epoch ms or ISO), computed against `now`. */
function lockAge(startedAt, now, pausedMs = 0) {
	if (startedAt === void 0 || startedAt === null || startedAt === "") return "";
	const at = +new Date(startedAt);
	if (!Number.isFinite(at)) return "";
	const paused = Number.isFinite(pausedMs) ? Math.max(0, pausedMs) : 0;
	return formatElapsed(Math.max(0, Math.round(((now ?? Date.now()) - at - paused) / 1e3)));
}
/**
* Compact lock badge for a workspace group header: "🔒 backend · 7m42s" with
* the old held-workspaces explanation moved into the title. Returns null when
* the workspace is free (or has no path). The age is derived from the
* holder's startedAt, so it ticks on every panel refresh.
*/
function lockBadgeOf(locks, cwd, copy, now) {
	if (cwd === null) return null;
	const lock = (locks ?? []).find((l) => l.cwd === cwd);
	if (!lock) return null;
	const { holder } = lock;
	return {
		text: `🔒 ${holder?.backend ?? "?"} · ${lockAge(holder?.startedAt, now, holder?.pausedMs ?? 0)}`,
		title: copy?.lockBadgeTip?.(holder) ?? ""
	};
}
/**
* The pid/pgid pair recorded on a job snapshot, or null when absent or
* invalid. pid must be a positive integer; a present pgid must be one too.
* Hub jobs never carry a pid, so their tombstones derive nothing here.
*/
function ghostPidOf(job) {
	if (!job || typeof job !== "object") return null;
	const pid = job.pid;
	if (!Number.isInteger(pid) || pid <= 0) return null;
	const pgid = job.pgid;
	if (pgid === void 0 || pgid === null) return {
		pid,
		pgid: null
	};
	if (!Number.isInteger(pgid) || pgid <= 0) return null;
	return {
		pid,
		pgid
	};
}
/**
* Badge/button derivation for an orphaned ghost row: only an affirmative
* proc-alive probe shows the "process still alive" badge and the kill
* button. No pid, no probe yet, a failed probe (alive: null = probe error /
* hub unreachable / stale hub) or a dead-process probe all hide it, so the
* row stays a plain tombstone. A probe failure must never look like a dead
* process, and a dead process never gets a kill button.
*/
function procBadgeOf(job, probe) {
	if (!job || job.status !== "orphaned") return null;
	const p = ghostPidOf(job);
	if (!p) return null;
	if (!probe || typeof probe.alive !== "boolean" || !probe.alive) return null;
	return p;
}
/**
* Which orphaned ghosts are due for a fresh proc-alive probe: pid-carrying
* tombstones whose last probe attempt (probedAt, keyed by job id) is older
* than PROC_PROBE_INTERVAL_MS. Keeps the per-refresh probe storm down to at
* most one request per ghost per interval, batched by the caller.
*/
function dueProcProbes(ghosts, probedAt, now) {
	const out = [];
	for (const [id, g] of Object.entries(ghosts ?? {})) {
		if (!g?.job || g.job.status !== "orphaned" && g.job.originWriterAlive !== false) continue;
		const p = ghostPidOf(g.job);
		if (!p) continue;
		const at = probedAt?.[id];
		if (Number.isFinite(at) && now - at < 1e4) continue;
		out.push({
			id,
			...p
		});
	}
	return out;
}
/** "1.2k/3.4k tok · 12 calls · 4 steps" cap summary, or empty when unset. */
function budgetSummary(budget) {
	if (!budget || typeof budget !== "object") return "";
	const parts = [];
	if (Number.isFinite(Number(budget.tokens)) && Number(budget.tokens) > 0) parts.push(`${Number(budget.tokens)} tok`);
	if (Number.isFinite(Number(budget.tool_calls)) && Number(budget.tool_calls) > 0) parts.push(`${Number(budget.tool_calls)} calls`);
	if (Number.isFinite(Number(budget.max_steps)) && Number(budget.max_steps) > 0) parts.push(`${Number(budget.max_steps)} steps`);
	return parts.join(" · ");
}
/** Short labels next to a job title. */
function jobMetaChips(job, locale = "en") {
	const chips = [];
	const zh = locale === "zh";
	if (job?.role === "reviewer") chips.push(zh ? "只读复查" : "reviewer");
	if (job?.worktree?.branch) chips.push((zh ? "工作树 " : "wt:") + job.worktree.branch);
	const count = changedFileCount(job);
	if (count) chips.push(zh ? `${count} 个文件` : `${count} ${count === 1 ? "file" : "files"}`);
	return chips;
}
/** Count of changed files from a workspaceChanges summary (0 when absent). */
function changedFileCount(job) {
	const files = job?.changed_files?.files;
	return Array.isArray(files) ? files.length : 0;
}
/** Delivery-ledger summary: delivered / pending / refused counts. */
function messageLedgerSummary(job) {
	const m = job?.messages;
	if (!m || typeof m !== "object") return "";
	const d = Number(m.delivered) || 0;
	const p = Number(m.pending) || 0;
	const r = Number(m.refused) || 0;
	if (d + p + r === 0) return "";
	return `${d} delivered · ${p} pending · ${r} refused`;
}
//#endregion
//#region src/client/styles.ts
const S = {
	row: {
		display: "flex",
		alignItems: "center",
		flexWrap: "wrap",
		gap: 8
	},
	muted: {
		fontSize: 11.5,
		opacity: .68
	},
	truncate: {
		minWidth: 0,
		whiteSpace: "nowrap",
		overflow: "hidden",
		textOverflow: "ellipsis"
	},
	alert: {
		padding: "8px 12px",
		border: "1px solid rgba(248,81,73,0.35)",
		borderRadius: 8,
		fontSize: 12,
		color: "#e5484d",
		overflowWrap: "anywhere"
	},
	section: {
		margin: "8px 0 -2px",
		fontSize: 13,
		fontWeight: 600,
		opacity: .9
	},
	group: {
		margin: "4px 0 -3px",
		fontSize: 12,
		opacity: .55
	},
	block: {
		border: "1px solid rgba(128,128,128,0.22)",
		borderRadius: 10,
		padding: "11px 14px 13px",
		display: "flex",
		flexDirection: "column",
		gap: 10
	},
	blockGrid: {
		display: "grid",
		gridTemplateColumns: "repeat(auto-fit, minmax(min(100%, 220px), 1fr))",
		gap: "12px 14px",
		alignItems: "end"
	},
	settingTitle: {
		fontWeight: 600,
		fontSize: 13
	},
	settingDesc: {
		fontSize: 11.5,
		opacity: .6,
		marginTop: 2,
		lineHeight: 1.5
	},
	card: {
		border: "1px solid rgba(128,128,128,0.22)",
		borderRadius: 8,
		padding: "10px 14px",
		display: "flex",
		alignItems: "center",
		gap: 10,
		flexWrap: "wrap"
	},
	grid: {
		border: "1px solid rgba(128,128,128,0.22)",
		borderRadius: 8,
		padding: "12px 14px",
		display: "grid",
		gridTemplateColumns: "repeat(2, minmax(0, 1fr))",
		gap: "12px 14px",
		alignItems: "end"
	},
	btn: {
		padding: "4px 12px",
		borderRadius: 6,
		border: "1px solid rgba(128,128,128,0.35)",
		background: "transparent",
		color: "inherit",
		cursor: "pointer",
		fontSize: 12.5
	},
	chip: (on) => ({
		fontSize: 11.5,
		padding: "1px 8px",
		borderRadius: 99,
		border: "1px solid",
		borderColor: on ? "rgba(63,185,80,0.5)" : "rgba(128,128,128,0.35)",
		color: on ? "#3fb950" : "inherit",
		opacity: on ? 1 : .55
	}),
	field: {
		display: "flex",
		flexDirection: "column",
		gap: 3
	},
	fieldLabel: {
		fontSize: 11,
		opacity: .6
	},
	input: {
		padding: "3px 8px",
		borderRadius: 5,
		border: "1px solid rgba(128,128,128,0.35)",
		background: "transparent",
		color: "inherit",
		fontSize: 12.5
	},
	cell: {
		padding: "5px 10px 5px 0",
		borderBottom: "1px solid rgba(128,128,128,0.16)",
		textAlign: "left",
		verticalAlign: "top"
	},
	tight: {
		padding: "5px 8px 5px 0",
		borderBottom: "1px solid rgba(128,128,128,0.16)",
		textAlign: "left",
		verticalAlign: "top",
		whiteSpace: "nowrap",
		overflow: "hidden",
		textOverflow: "ellipsis"
	},
	mono: {
		fontFamily: "ui-monospace, Menlo, monospace",
		fontSize: 12,
		fontVariantNumeric: "tabular-nums"
	},
	statGrid: {
		display: "grid",
		gridTemplateColumns: "repeat(4, minmax(0, 118px))",
		gap: 6,
		padding: 0,
		minWidth: 0
	},
	stat: {
		display: "flex",
		flexDirection: "column",
		gap: 1,
		border: "1px solid rgba(128,128,128,0.20)",
		borderRadius: 8,
		padding: "5px 9px",
		minWidth: 0,
		overflow: "hidden"
	},
	statLabel: {
		fontSize: 10.5,
		opacity: .55,
		whiteSpace: "nowrap",
		overflow: "hidden",
		textOverflow: "ellipsis"
	},
	statValue: {
		fontSize: 15,
		fontWeight: 600,
		fontVariantNumeric: "tabular-nums",
		whiteSpace: "nowrap"
	},
	emptyBox: {
		border: "1px dashed rgba(128,128,128,0.35)",
		borderRadius: 10,
		padding: "20px 14px",
		textAlign: "center",
		fontSize: 12,
		minWidth: 0
	},
	emptyTitle: {
		fontSize: 12.5,
		fontWeight: 500,
		opacity: .95,
		marginBottom: 3
	},
	emptyHint: { opacity: .65 }
};
//#endregion
//#region src/client/job-feedback.tsx
function canNotifyDesktop() {
	return typeof Notification !== "undefined" && Notification.permission === "granted";
}
/** Keep the first good snapshot quiet. Track changes even while alerts are off. */
function JobNotices({ jobs, enabled, desktop, copy }) {
	const [mountedAt] = (0, react.useState)(Date.now);
	const previous = (0, react.useRef)(null);
	const [alerts, setAlerts] = (0, react.useState)([]);
	(0, react.useEffect)(() => {
		if (!jobs) return;
		const { statuses, changed, continued } = jobNoticeChanges(previous.current, jobs, mountedAt);
		previous.current = statuses;
		if (!enabled) {
			setAlerts((old) => old.length ? [] : old);
			return;
		}
		if (!changed.length && !continued.size) return;
		setAlerts((old) => [...changed, ...old.filter((j) => !continued.has(j.id) && !changed.some((n) => n.id === j.id))]);
		if (desktop && canNotifyDesktop() && (document.hidden || !document.hasFocus())) for (const job of changed) try {
			new Notification(`DSH · ${statusInfoOf(job, copy).label}`, {
				body: job.title || job.id,
				tag: `dsh-adapter-${job.id}`
			});
		} catch {}
	}, [
		jobs,
		enabled,
		desktop,
		copy,
		mountedAt
	]);
	(0, react.useEffect)(() => {
		if (!alerts.length) return;
		const id = setTimeout(() => setAlerts([]), 1e4);
		return () => clearTimeout(id);
	}, [alerts]);
	if (!enabled || !alerts.length) return null;
	return /* @__PURE__ */ (0, react_jsx_runtime.jsxs)("div", {
		role: "status",
		"aria-live": "polite",
		style: {
			...S.card,
			padding: "6px 10px",
			background: "Canvas",
			position: "sticky",
			top: 44,
			zIndex: 5,
			borderColor: "rgba(76,141,255,0.35)"
		},
		children: [/* @__PURE__ */ (0, react_jsx_runtime.jsx)("div", {
			style: {
				flex: 1,
				minWidth: 0,
				maxHeight: 96,
				overflowY: "auto"
			},
			children: alerts.map((job) => {
				const info = statusInfoOf(job, copy);
				return /* @__PURE__ */ (0, react_jsx_runtime.jsxs)("div", {
					style: {
						...S.truncate,
						fontSize: 12
					},
					children: [
						/* @__PURE__ */ (0, react_jsx_runtime.jsx)("strong", {
							style: { color: info.color },
							children: info.label
						}),
						" · ",
						job.title || job.task || job.id
					]
				}, job.id);
			})
		}), /* @__PURE__ */ (0, react_jsx_runtime.jsx)("button", {
			type: "button",
			"aria-label": copy.dismiss,
			style: {
				...S.btn,
				border: 0,
				padding: "2px 6px"
			},
			onClick: () => setAlerts([]),
			children: "×"
		})]
	});
}
function ProjectAttachment({ job, copy, post, onUpdated }) {
	const [busy, setBusy] = (0, react.useState)(false);
	const [error, setError] = (0, react.useState)("");
	const project = job.project;
	if (!project) return null;
	if (project.status !== "failed") return /* @__PURE__ */ (0, react_jsx_runtime.jsxs)("span", {
		style: {
			...S.muted,
			...S.truncate
		},
		title: project.path,
		children: [project.status === "pending" ? `${copy.projectPending} · ` : "", project.title]
	});
	const retry = async () => {
		setBusy(true);
		setError("");
		try {
			const result = await post(`/jobs/${encodeURIComponent(job.id)}/attach-project`, {});
			if (!result.ok) throw new Error(result.error || result.job?.project?.error || copy.projectFailed);
			onUpdated(result.job);
		} catch (e) {
			setError(e.message);
		} finally {
			setBusy(false);
		}
	};
	return /* @__PURE__ */ (0, react_jsx_runtime.jsxs)("div", {
		style: {
			...S.row,
			gap: 4,
			whiteSpace: "normal",
			fontSize: 11.5,
			color: "#d97706",
			overflowWrap: "anywhere"
		},
		children: [
			/* @__PURE__ */ (0, react_jsx_runtime.jsxs)("span", { children: [
				copy.projectFailed,
				" · ",
				project.title
			] }),
			/* @__PURE__ */ (0, react_jsx_runtime.jsx)("button", {
				type: "button",
				style: {
					...S.btn,
					padding: "1px 6px",
					fontSize: 11.5
				},
				disabled: busy,
				title: copy.projectRetryHint,
				onKeyDown: (e) => e.stopPropagation(),
				onClick: (e) => {
					e.stopPropagation();
					retry();
				},
				children: busy ? copy.working : copy.projectRetry
			}),
			(error || project.error) && /* @__PURE__ */ (0, react_jsx_runtime.jsx)("span", {
				role: "status",
				children: error || project.error
			})
		]
	});
}
//#endregion
//#region src/client/history-panel.tsx
const number = (n) => n == null ? "—" : n.toLocaleString();
const bareButton = {
	...S.btn,
	padding: "2px 4px",
	border: "none",
	textAlign: "left"
};
const header = {
	...S.tight,
	fontWeight: 500,
	opacity: .7
};
const numeric = {
	...S.tight,
	...S.mono,
	textAlign: "right"
};
function GroupStats({ rows, label, copy, onSelect }) {
	const names = /* @__PURE__ */ new Map();
	for (const row of rows) if (row.project_id) names.set(row.key, (names.get(row.key) ?? 0) + 1);
	const rowLabel = (row) => names.get(row.key) > 1 ? `${row.key} · ${row.project_path || row.project_id}` : row.key;
	return /* @__PURE__ */ (0, react_jsx_runtime.jsxs)(react_jsx_runtime.Fragment, { children: [/* @__PURE__ */ (0, react_jsx_runtime.jsx)("div", {
		style: S.muted,
		children: copy.historyGroupTip
	}), /* @__PURE__ */ (0, react_jsx_runtime.jsx)("div", {
		style: {
			overflow: "auto",
			maxHeight: 480
		},
		children: /* @__PURE__ */ (0, react_jsx_runtime.jsxs)("table", {
			style: {
				width: "100%",
				minWidth: 560,
				borderCollapse: "collapse",
				fontSize: 12
			},
			children: [/* @__PURE__ */ (0, react_jsx_runtime.jsx)("thead", {
				style: {
					position: "sticky",
					top: 0,
					background: "Canvas"
				},
				children: /* @__PURE__ */ (0, react_jsx_runtime.jsxs)("tr", { children: [/* @__PURE__ */ (0, react_jsx_runtime.jsx)("th", {
					style: header,
					children: label
				}), [
					copy.historyRuns,
					copy.historyFailed,
					copy.historySuccess,
					copy.historyInput,
					copy.historyOutput,
					copy.historyReasoning
				].map((text) => /* @__PURE__ */ (0, react_jsx_runtime.jsx)("th", {
					style: {
						...header,
						textAlign: "right"
					},
					children: text
				}, text))] })
			}), /* @__PURE__ */ (0, react_jsx_runtime.jsx)("tbody", { children: rows.map((row) => /* @__PURE__ */ (0, react_jsx_runtime.jsxs)("tr", { children: [
				/* @__PURE__ */ (0, react_jsx_runtime.jsx)("td", {
					style: {
						...S.cell,
						maxWidth: 240
					},
					children: row.key === "unknown" || !row.key ? copy.unknown : /* @__PURE__ */ (0, react_jsx_runtime.jsx)("button", {
						type: "button",
						style: {
							...bareButton,
							color: "#4c8dff",
							overflowWrap: "anywhere"
						},
						onClick: () => onSelect(rowLabel(row), row.project_id),
						children: rowLabel(row)
					})
				}),
				/* @__PURE__ */ (0, react_jsx_runtime.jsx)("td", {
					style: numeric,
					children: number(row.total)
				}),
				/* @__PURE__ */ (0, react_jsx_runtime.jsx)("td", {
					style: numeric,
					children: number(row.failed)
				}),
				/* @__PURE__ */ (0, react_jsx_runtime.jsx)("td", {
					style: numeric,
					children: row.total ? (row.done * 100 / row.total).toFixed(1) + "%" : "—"
				}),
				[
					"input",
					"output",
					"reasoning"
				].map((key) => /* @__PURE__ */ (0, react_jsx_runtime.jsx)("td", {
					style: numeric,
					children: number(row.tokens?.[key])
				}, key))
			] }, row.project_id ?? row.key)) })]
		})
	})] });
}
function Corrections({ messages, copy }) {
	if (!messages?.length) return null;
	return /* @__PURE__ */ (0, react_jsx_runtime.jsxs)("div", {
		style: {
			margin: "6px 0 2px 20px",
			paddingLeft: 10,
			borderLeft: "2px solid rgba(76,141,255,0.35)"
		},
		children: [/* @__PURE__ */ (0, react_jsx_runtime.jsxs)("div", {
			style: S.muted,
			children: [
				copy.historyCorrections,
				" · ",
				messages.length
			]
		}), messages.map((entry) => /* @__PURE__ */ (0, react_jsx_runtime.jsxs)("div", {
			style: {
				...S.row,
				gap: 6,
				fontSize: 11.5
			},
			children: [
				/* @__PURE__ */ (0, react_jsx_runtime.jsx)("time", {
					style: S.muted,
					dateTime: entry.at,
					children: entry.at ? new Date(entry.at).toLocaleString() : "—"
				}),
				entry.mode && /* @__PURE__ */ (0, react_jsx_runtime.jsx)("strong", {
					title: entry.mode,
					children: copy.messageModes[entry.mode] ?? entry.mode
				}),
				/* @__PURE__ */ (0, react_jsx_runtime.jsx)("span", {
					style: { color: entry.status === "delivered" ? "#3fb950" : "inherit" },
					children: copy.messageStates[entry.status] ?? entry.status
				}),
				/* @__PURE__ */ (0, react_jsx_runtime.jsx)("span", {
					style: { overflowWrap: "anywhere" },
					children: entry.summary || entry.id
				})
			]
		}, entry.id))]
	});
}
function HistoryJob({ job, copy, post, onUpdated, openSession, sessionIndex }) {
	const [open, setOpen] = (0, react.useState)(false);
	const info = statusInfoOf(job, copy);
	const start = new Date(job.startedAt ?? job.endedAt ?? "");
	const inSession = sessionIndex !== void 0;
	const time = Number.isNaN(start.getTime()) ? "—" : inSession ? start.toLocaleString() : start.toLocaleTimeString([], {
		hour: "2-digit",
		minute: "2-digit",
		hour12: false
	});
	const model = [
		job.tier,
		job.model,
		job.effort && "@" + job.effort
	].filter(Boolean).join(" · ");
	return /* @__PURE__ */ (0, react_jsx_runtime.jsxs)("div", {
		style: {
			padding: "6px 10px",
			borderTop: "1px solid rgba(128,128,128,0.14)",
			fontSize: 12
		},
		children: [
			/* @__PURE__ */ (0, react_jsx_runtime.jsxs)("div", {
				style: {
					...S.row,
					gap: 6,
					flexWrap: "nowrap"
				},
				children: [/* @__PURE__ */ (0, react_jsx_runtime.jsxs)("button", {
					type: "button",
					style: {
						...bareButton,
						flex: 1,
						minWidth: 0,
						display: "flex",
						alignItems: "baseline",
						gap: 7
					},
					"aria-expanded": open,
					onClick: () => setOpen(!open),
					title: job.task,
					children: [
						/* @__PURE__ */ (0, react_jsx_runtime.jsx)("span", {
							style: S.muted,
							"aria-hidden": "true",
							children: open ? "▾" : "▸"
						}),
						!inSession && /* @__PURE__ */ (0, react_jsx_runtime.jsx)("span", {
							style: S.muted,
							children: time
						}),
						/* @__PURE__ */ (0, react_jsx_runtime.jsx)("span", {
							style: {
								fontSize: 11.5,
								color: info.color,
								whiteSpace: "nowrap"
							},
							children: info.label
						}),
						/* @__PURE__ */ (0, react_jsx_runtime.jsx)("span", {
							style: {
								...S.truncate,
								flex: 1,
								fontWeight: 500
							},
							children: job.title || job.task || job.id
						}),
						/* @__PURE__ */ (0, react_jsx_runtime.jsx)("span", {
							style: {
								...S.muted,
								...S.truncate,
								maxWidth: "32%"
							},
							title: model,
							children: model
						}),
						/* @__PURE__ */ (0, react_jsx_runtime.jsx)("span", {
							style: S.mono,
							children: elapsedOf(job)
						})
					]
				}), !inSession && job.sessionId && /* @__PURE__ */ (0, react_jsx_runtime.jsx)("button", {
					type: "button",
					style: {
						...bareButton,
						fontSize: 11.5,
						color: "#4c8dff"
					},
					onClick: () => openSession(job.sessionId),
					children: copy.historySession
				})]
			}),
			/* @__PURE__ */ (0, react_jsx_runtime.jsxs)("div", {
				style: {
					...S.row,
					marginLeft: 20,
					fontSize: 11.5
				},
				children: [
					inSession && /* @__PURE__ */ (0, react_jsx_runtime.jsxs)(react_jsx_runtime.Fragment, { children: [/* @__PURE__ */ (0, react_jsx_runtime.jsxs)("strong", { children: [
						sessionIndex === 0 && !job.continued_from ? copy.historyFirst : copy.historyFollowUp,
						" · ",
						time
					] }), /* @__PURE__ */ (0, react_jsx_runtime.jsxs)("span", {
						style: {
							...S.muted,
							overflowWrap: "anywhere"
						},
						children: [job.continued_from && `${job.continued_from} → `, job.id]
					})] }),
					job.project?.status !== "failed" && job.project && /* @__PURE__ */ (0, react_jsx_runtime.jsx)(ProjectAttachment, {
						job,
						copy,
						post,
						onUpdated
					}),
					job.cwd && /* @__PURE__ */ (0, react_jsx_runtime.jsx)("span", {
						style: {
							...S.truncate,
							...S.muted
						},
						title: job.cwd,
						children: job.cwd
					})
				]
			}),
			job.project?.status === "failed" && /* @__PURE__ */ (0, react_jsx_runtime.jsx)(ProjectAttachment, {
				job,
				copy,
				post,
				onUpdated
			}),
			inSession && /* @__PURE__ */ (0, react_jsx_runtime.jsx)(Corrections, {
				messages: job.message_log,
				copy
			}),
			open && /* @__PURE__ */ (0, react_jsx_runtime.jsxs)("div", {
				style: {
					padding: "6px 10px 2px 20px",
					overflowWrap: "anywhere",
					whiteSpace: "pre-wrap"
				},
				children: [
					/* @__PURE__ */ (0, react_jsx_runtime.jsx)("div", {
						style: S.muted,
						children: [
							job.id,
							job.provider,
							model,
							job.source
						].filter(Boolean).join(" · ")
					}),
					job.cwd && /* @__PURE__ */ (0, react_jsx_runtime.jsxs)("div", {
						style: S.muted,
						children: [
							copy.historyFolder,
							" · ",
							job.cwd
						]
					}),
					/* @__PURE__ */ (0, react_jsx_runtime.jsxs)("div", {
						style: S.muted,
						children: [
							"Token · ",
							copy.historyInput,
							" ",
							number(job.tokens?.input),
							" · ",
							copy.historyOutput,
							" ",
							number(job.tokens?.output),
							" · ",
							copy.historyReasoning,
							" ",
							number(job.tokens?.reasoning)
						]
					}),
					job.task && /* @__PURE__ */ (0, react_jsx_runtime.jsx)("div", {
						style: { marginTop: 5 },
						children: job.task
					}),
					job.error && /* @__PURE__ */ (0, react_jsx_runtime.jsx)("div", {
						style: { color: "#e5484d" },
						children: job.error
					}),
					job.result && /* @__PURE__ */ (0, react_jsx_runtime.jsxs)("div", {
						style: { marginTop: 5 },
						children: [
							/* @__PURE__ */ (0, react_jsx_runtime.jsx)("strong", { children: copy.historyResult }),
							"\n",
							job.result
						]
					})
				]
			})
		]
	});
}
function HistoryPanel({ active, get, post, copy }) {
	const [query, setQuery] = (0, react.useState)("");
	const [filters, setFilters] = (0, react.useState)({});
	const [page, setPage] = (0, react.useState)(0);
	const [groupBy, setGroupBy] = (0, react.useState)("");
	const [sessionId, setSessionId] = (0, react.useState)("");
	const [sessionPage, setSessionPage] = (0, react.useState)(0);
	const [response, setResponse] = (0, react.useState)(null);
	const [error, setError] = (0, react.useState)("");
	const [reload, setReload] = (0, react.useState)(0);
	const [expandedDay, setExpandedDay] = (0, react.useState)();
	const groups = {
		byProject: copy.historyProject,
		byModel: copy.historyModel,
		byDay: copy.historyDay
	};
	const currentPage = sessionId ? sessionPage : page;
	const go = sessionId ? setSessionPage : setPage;
	const path = historyPath(sessionId ? { sessionId } : filters, currentPage);
	const changeFilters = (changes) => {
		setFilters((old) => ({
			...old,
			...changes
		}));
		setPage(0);
	};
	const reset = () => {
		setQuery("");
		setFilters({});
		setPage(0);
	};
	const refresh = () => setReload((n) => n + 1);
	const filtered = Object.values(filters).some(Boolean);
	(0, react.useEffect)(() => {
		if (query.trim() === (filters.q || "")) return;
		const timer = setTimeout(() => changeFilters({ q: query.trim() }), 280);
		return () => clearTimeout(timer);
	}, [query, filters.q]);
	(0, react.useEffect)(() => {
		if (!active) return;
		let current = true;
		setError("");
		setResponse(null);
		get(path).then((result) => {
			if (!current) return;
			if (!result.ok) throw new Error(result.error || copy.historyLoadFailed);
			const lastPage = Math.max(0, Math.ceil(result.total / 25) - 1);
			if (currentPage > lastPage) {
				go(lastPage);
				return;
			}
			setResponse(result);
			setExpandedDay(void 0);
		}).catch((e) => {
			if (current) setError(e.message);
		});
		return () => {
			current = false;
		};
	}, [
		active,
		get,
		path,
		reload,
		copy,
		currentPage,
		go
	]);
	const days = (0, react.useMemo)(() => groupHistoryByDay(response?.records), [response]);
	if (!active) return null;
	const stats = response?.stats;
	const loading = !error && !response;
	const pages = Math.ceil(response?.total / 25);
	const pager = pages > 1 && !groupBy && /* @__PURE__ */ (0, react_jsx_runtime.jsxs)("div", {
		style: {
			...S.row,
			justifyContent: "flex-end"
		},
		children: [
			/* @__PURE__ */ (0, react_jsx_runtime.jsx)("button", {
				type: "button",
				style: {
					...S.btn,
					opacity: currentPage ? 1 : .45
				},
				disabled: !currentPage,
				onClick: () => go(currentPage - 1),
				children: copy.historyPrev
			}),
			/* @__PURE__ */ (0, react_jsx_runtime.jsx)("span", {
				style: S.muted,
				children: copy.historyPage(currentPage + 1, pages, response.total)
			}),
			/* @__PURE__ */ (0, react_jsx_runtime.jsx)("button", {
				type: "button",
				style: {
					...S.btn,
					opacity: currentPage + 1 < pages ? 1 : .45
				},
				disabled: currentPage + 1 >= pages,
				onClick: () => go(currentPage + 1),
				children: copy.historyNext
			})
		]
	});
	const openSession = (id) => {
		setSessionPage(0);
		setSessionId(id);
	};
	const renderJob = (job, index) => /* @__PURE__ */ (0, react_jsx_runtime.jsx)(HistoryJob, {
		job,
		copy,
		post,
		onUpdated: refresh,
		openSession,
		sessionIndex: index
	}, job.id);
	const selectGroup = (key, projectId) => {
		changeFilters(groupBy === "byDay" ? {
			from: key,
			to: key
		} : groupBy === "byProject" ? {
			project: key,
			project_id: projectId
		} : { model: key });
		setGroupBy("");
	};
	return /* @__PURE__ */ (0, react_jsx_runtime.jsxs)("div", {
		style: {
			display: "flex",
			flexDirection: "column",
			gap: 8
		},
		"aria-busy": loading,
		children: [
			sessionId ? /* @__PURE__ */ (0, react_jsx_runtime.jsxs)("div", {
				style: S.row,
				children: [
					/* @__PURE__ */ (0, react_jsx_runtime.jsxs)("button", {
						type: "button",
						style: S.btn,
						onClick: () => setSessionId(""),
						children: ["← ", copy.historyBack]
					}),
					/* @__PURE__ */ (0, react_jsx_runtime.jsx)("strong", { children: copy.historyChain }),
					/* @__PURE__ */ (0, react_jsx_runtime.jsx)("span", {
						style: {
							...S.muted,
							...S.truncate
						},
						children: sessionId
					})
				]
			}) : /* @__PURE__ */ (0, react_jsx_runtime.jsxs)(react_jsx_runtime.Fragment, { children: [/* @__PURE__ */ (0, react_jsx_runtime.jsxs)("div", {
				style: S.row,
				children: [
					/* @__PURE__ */ (0, react_jsx_runtime.jsx)("input", {
						type: "search",
						value: query,
						"aria-label": copy.historyQuery,
						placeholder: copy.historyQuery,
						onChange: (e) => setQuery(e.target.value),
						style: {
							...S.input,
							flex: "1 1 248px",
							minWidth: 0,
							padding: "5px 8px"
						}
					}),
					/* @__PURE__ */ (0, react_jsx_runtime.jsx)("input", {
						type: "date",
						"aria-label": copy.historyFrom,
						title: copy.historyFrom,
						value: filters.from || "",
						max: filters.to,
						style: S.input,
						onChange: (e) => changeFilters({ from: e.target.value })
					}),
					/* @__PURE__ */ (0, react_jsx_runtime.jsx)("span", {
						style: S.muted,
						children: "–"
					}),
					/* @__PURE__ */ (0, react_jsx_runtime.jsx)("input", {
						type: "date",
						"aria-label": copy.historyTo,
						title: copy.historyTo,
						value: filters.to || "",
						min: filters.from,
						style: S.input,
						onChange: (e) => changeFilters({ to: e.target.value })
					}),
					/* @__PURE__ */ (0, react_jsx_runtime.jsxs)("label", {
						style: {
							...S.row,
							gap: 3,
							fontSize: 12
						},
						children: [/* @__PURE__ */ (0, react_jsx_runtime.jsx)("input", {
							type: "checkbox",
							checked: filters.status === "failed",
							onChange: (e) => changeFilters({ status: e.target.checked ? "failed" : "" })
						}), copy.historyFailures]
					}),
					(filtered || query) && /* @__PURE__ */ (0, react_jsx_runtime.jsx)("button", {
						type: "button",
						style: S.btn,
						onClick: reset,
						children: copy.historyReset
					}),
					["project", "model"].map((key) => filters[key] && /* @__PURE__ */ (0, react_jsx_runtime.jsxs)("button", {
						type: "button",
						style: S.btn,
						onClick: () => changeFilters(key === "project" ? {
							project: "",
							project_id: ""
						} : { model: "" }),
						children: [
							key === "model" ? copy.historyModel : copy.historyProject,
							" · ",
							filters[key],
							" ×"
						]
					}, key))
				]
			}), /* @__PURE__ */ (0, react_jsx_runtime.jsx)("div", {
				style: S.row,
				children: [
					"",
					"byProject",
					"byModel",
					"byDay"
				].map((key) => /* @__PURE__ */ (0, react_jsx_runtime.jsx)("button", {
					type: "button",
					"aria-pressed": groupBy === key,
					style: {
						...S.btn,
						borderColor: "transparent",
						background: groupBy === key ? "rgba(76,141,255,0.14)" : "transparent",
						color: groupBy === key ? "#4c8dff" : "inherit"
					},
					onClick: () => setGroupBy(key),
					children: key ? groups[key] : copy.historyJobs
				}, key))
			})] }),
			/* @__PURE__ */ (0, react_jsx_runtime.jsxs)("div", {
				style: S.row,
				children: [
					stats && /* @__PURE__ */ (0, react_jsx_runtime.jsx)("div", {
						style: S.statGrid,
						role: "status",
						children: historyStatItems(stats, copy).map(({ key, label, value }) => /* @__PURE__ */ (0, react_jsx_runtime.jsxs)("div", {
							style: S.stat,
							children: [/* @__PURE__ */ (0, react_jsx_runtime.jsx)("span", {
								style: S.statLabel,
								children: label
							}), /* @__PURE__ */ (0, react_jsx_runtime.jsx)("strong", {
								style: S.statValue,
								children: value
							})]
						}, key))
					}),
					/* @__PURE__ */ (0, react_jsx_runtime.jsx)("span", { style: { flex: 1 } }),
					pager,
					/* @__PURE__ */ (0, react_jsx_runtime.jsx)("button", {
						type: "button",
						style: S.btn,
						disabled: loading,
						onClick: refresh,
						children: loading ? copy.loading : copy.historyRefresh
					})
				]
			}),
			error ? /* @__PURE__ */ (0, react_jsx_runtime.jsxs)("div", {
				style: S.alert,
				role: "alert",
				children: [
					copy.historyLoadFailed,
					" · ",
					error
				]
			}) : loading ? null : response.total === 0 ? /* @__PURE__ */ (0, react_jsx_runtime.jsxs)("div", {
				style: S.emptyBox,
				children: [/* @__PURE__ */ (0, react_jsx_runtime.jsx)("div", {
					style: S.emptyTitle,
					children: sessionId || filtered ? copy.historyNoMatch : copy.historyEmpty
				}), !sessionId && !filtered && /* @__PURE__ */ (0, react_jsx_runtime.jsx)("div", {
					style: S.emptyHint,
					children: copy.historyEmptyHint
				})]
			}) : groupBy ? stats?.[groupBy] ? /* @__PURE__ */ (0, react_jsx_runtime.jsx)(GroupStats, {
				rows: stats[groupBy],
				label: groups[groupBy],
				copy,
				onSelect: selectGroup
			}) : /* @__PURE__ */ (0, react_jsx_runtime.jsx)("div", {
				role: "alert",
				style: S.alert,
				children: copy.staleHub
			}) : sessionId ? /* @__PURE__ */ (0, react_jsx_runtime.jsx)("div", { children: response.records.map((job, i) => renderJob(job, currentPage * 25 + i)) }) : days.map(({ day, items, count }) => {
				const open = day === (expandedDay === void 0 ? defaultHistoryDay(days) : expandedDay);
				return /* @__PURE__ */ (0, react_jsx_runtime.jsxs)("div", {
					style: {
						border: "1px solid rgba(128,128,128,0.16)",
						borderRadius: 10,
						overflow: "hidden"
					},
					children: [/* @__PURE__ */ (0, react_jsx_runtime.jsxs)("button", {
						type: "button",
						"aria-expanded": open,
						onClick: () => setExpandedDay(open ? null : day),
						style: {
							...S.row,
							...bareButton,
							width: "100%",
							padding: "8px 12px",
							background: "rgba(128,128,128,0.05)"
						},
						children: [
							/* @__PURE__ */ (0, react_jsx_runtime.jsx)("span", {
								"aria-hidden": "true",
								children: open ? "▾" : "▸"
							}),
							/* @__PURE__ */ (0, react_jsx_runtime.jsx)("strong", { children: day === "unknown" ? copy.historyUnknownDay : day === historyTodayKey() ? `${copy.historyToday} · ${day}` : day }),
							/* @__PURE__ */ (0, react_jsx_runtime.jsx)("span", {
								style: S.muted,
								children: copy.historyDayCount(count)
							})
						]
					}), open && items.map((job) => renderJob(job))]
				}, day);
			}),
			response?.records.length > 8 && pager
		]
	});
}
//#endregion
//#region src/semver.mjs
/** Minimal strict semver comparison, including numeric prerelease ordering. */
function compareSemver(a, b) {
	const parse = (v) => {
		const m = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?/.exec(String(v ?? ""));
		return m ? {
			nums: [
				Number(m[1]),
				Number(m[2]),
				Number(m[3])
			],
			pre: m[4] ? m[4].split(".") : null
		} : null;
	};
	const pa = parse(a), pb = parse(b);
	if (!pa || !pb) return null;
	for (let i = 0; i < 3; i += 1) if (pa.nums[i] !== pb.nums[i]) return pa.nums[i] > pb.nums[i] ? 1 : -1;
	if (!pa.pre && !pb.pre) return 0;
	if (!pa.pre) return 1;
	if (!pb.pre) return -1;
	for (let i = 0; i < Math.max(pa.pre.length, pb.pre.length); i += 1) {
		const x = pa.pre[i], y = pb.pre[i];
		if (x === void 0) return -1;
		if (y === void 0) return 1;
		const xn = /^\d+$/.test(x), yn = /^\d+$/.test(y);
		if (xn && yn) {
			const nx = Number(x), ny = Number(y);
			if (nx !== ny) return nx > ny ? 1 : -1;
			continue;
		}
		if (xn !== yn) return xn ? -1 : 1;
		if (x !== y) return x > y ? 1 : -1;
	}
	return 0;
}
//#endregion
//#region src/client/doctor-panel.tsx
function updateState(info) {
	if (info?.ok === false) return "failed";
	const order = compareSemver(info?.current, info?.latest);
	if (order === null) return "unknown";
	return order > 0 ? "ahead" : order === 0 ? "current" : "available";
}
function DoctorReport({ report, copy }) {
	const { versions = {}, bindings, providers } = report;
	const mcp = versions.mcp ?? [];
	const differs = (version) => (compareSemver(versions.installed, version) ?? 0) !== 0;
	const connection = report.hub_reachable === true ? copy.doctorConnected : report.hub_reachable === false ? copy.doctorDisconnected : copy.unknown;
	const token = report.hub_token_configured === true ? copy.keySet : report.hub_token_configured === false ? copy.doctorNoToken : copy.unknown;
	const versionsToShow = [
		[copy.doctorDisk, versions.installed],
		[copy.doctorHub, versions.hub],
		[copy.doctorMcp, mcp.join(", ")],
		[copy.doctorLatest, versions.latest]
	];
	return /* @__PURE__ */ (0, react_jsx_runtime.jsxs)("div", {
		style: S.block,
		children: [
			/* @__PURE__ */ (0, react_jsx_runtime.jsx)("div", {
				style: {
					...S.blockGrid,
					gridTemplateColumns: "repeat(auto-fit, minmax(132px, 1fr))"
				},
				children: versionsToShow.map(([label, version]) => /* @__PURE__ */ (0, react_jsx_runtime.jsxs)("div", { children: [/* @__PURE__ */ (0, react_jsx_runtime.jsx)("div", {
					style: S.muted,
					children: label
				}), /* @__PURE__ */ (0, react_jsx_runtime.jsx)("strong", {
					style: S.mono,
					children: version || copy.unknown
				})] }, label))
			}),
			differs(versions.hub) && /* @__PURE__ */ (0, react_jsx_runtime.jsx)("div", {
				style: { color: "#d97706" },
				children: copy.doctorHubRestart
			}),
			mcp.some(differs) && /* @__PURE__ */ (0, react_jsx_runtime.jsx)("div", {
				style: { color: "#d97706" },
				children: copy.doctorMcpRestart
			}),
			/* @__PURE__ */ (0, react_jsx_runtime.jsxs)("div", {
				style: {
					...S.row,
					fontSize: 12,
					overflowWrap: "anywhere"
				},
				children: [
					/* @__PURE__ */ (0, react_jsx_runtime.jsx)("strong", { children: copy.doctorConnection }),
					/* @__PURE__ */ (0, react_jsx_runtime.jsxs)("span", { children: [
						connection,
						" · ",
						report.hub_url || copy.unknown
					] }),
					/* @__PURE__ */ (0, react_jsx_runtime.jsxs)("span", {
						style: S.muted,
						children: [
							copy.mode,
							" · ",
							report.mode || copy.unknown
						]
					}),
					/* @__PURE__ */ (0, react_jsx_runtime.jsxs)("span", {
						style: S.muted,
						children: [
							copy.doctorToken,
							" · ",
							token
						]
					}),
					/* @__PURE__ */ (0, react_jsx_runtime.jsxs)("span", {
						style: S.muted,
						children: [
							copy.doctorHost,
							" · ",
							report.host?.version || copy.unknown
						]
					})
				]
			}),
			/* @__PURE__ */ (0, react_jsx_runtime.jsxs)("div", {
				style: {
					fontSize: 12,
					overflowWrap: "anywhere"
				},
				children: [
					/* @__PURE__ */ (0, react_jsx_runtime.jsx)("strong", { children: copy.doctorRoute }),
					["flash", "pro"].map((tier) => {
						const binding = bindings?.[tier];
						const availability = binding?.availability ?? "unknown";
						return /* @__PURE__ */ (0, react_jsx_runtime.jsxs)("div", {
							style: S.row,
							children: [
								/* @__PURE__ */ (0, react_jsx_runtime.jsx)("span", {
									style: {
										...S.mono,
										width: 44
									},
									children: tier
								}),
								/* @__PURE__ */ (0, react_jsx_runtime.jsxs)("span", { children: [
									binding?.provider || copy.unknown,
									" / ",
									binding?.model || copy.unknown
								] }),
								/* @__PURE__ */ (0, react_jsx_runtime.jsx)("span", {
									style: {
										...S.muted,
										color: availability === "missing" ? "#d97706" : "inherit"
									},
									children: copy.modelAvailability[availability]
								}),
								binding?.provider && providers?.length > 0 && !providers.includes(binding.provider) && /* @__PURE__ */ (0, react_jsx_runtime.jsx)("span", {
									style: { color: "#d97706" },
									children: copy.doctorUnlisted
								})
							]
						}, tier);
					}),
					/* @__PURE__ */ (0, react_jsx_runtime.jsxs)("div", {
						style: S.settingDesc,
						children: [
							copy.doctorProviders,
							" · ",
							providers?.join(", ") || copy.unknown
						]
					})
				]
			})
		]
	});
}
function DoctorPanel({ get, copy, onVersions }) {
	const [busy, setBusy] = (0, react.useState)(false);
	const [error, setError] = (0, react.useState)("");
	const [report, setReport] = (0, react.useState)(null);
	const run = async () => {
		setBusy(true);
		setReport(null);
		setError("");
		try {
			const result = await get("/doctor");
			if (!result.ok) throw new Error(result.error || copy.doctorFailed);
			setReport(result);
			if (result.versions?.latest) onVersions({
				current: result.versions.installed,
				latest: result.versions.latest
			});
		} catch (e) {
			setError(e.message);
		} finally {
			setBusy(false);
		}
	};
	return /* @__PURE__ */ (0, react_jsx_runtime.jsxs)(react_jsx_runtime.Fragment, { children: [
		/* @__PURE__ */ (0, react_jsx_runtime.jsxs)("div", {
			style: S.row,
			children: [
				/* @__PURE__ */ (0, react_jsx_runtime.jsx)("button", {
					type: "button",
					style: S.btn,
					disabled: busy,
					onClick: run,
					children: busy ? copy.working : copy.doctor
				}),
				/* @__PURE__ */ (0, react_jsx_runtime.jsx)("span", {
					style: S.muted,
					children: copy.doctorTip
				}),
				report && /* @__PURE__ */ (0, react_jsx_runtime.jsx)("button", {
					type: "button",
					style: S.btn,
					onClick: () => setReport(null),
					children: copy.collapse
				})
			]
		}),
		error && /* @__PURE__ */ (0, react_jsx_runtime.jsxs)("div", {
			role: "alert",
			style: S.alert,
			children: [
				copy.doctorFailed,
				" · ",
				error
			]
		}),
		report && /* @__PURE__ */ (0, react_jsx_runtime.jsx)(DoctorReport, {
			report,
			copy
		})
	] });
}
//#endregion
//#region src/client/index.tsx
const inject = ["slots", "locale"];
const API = "/_dsh/dsh-adapter";
const JOB_SUMMARY = "/jobs?summary=1";
const DESKTOP_NOTICE_KEY = "dsh-adapter.desktop-notices";
const COLLAPSE_PREFIX = "dsh-adapter.settings.collapse.";
const WS_COLLAPSE_PREFIX = "dsh-adapter.jobs.collapse.";
const localFlags = {};
function readLocalFlag(key, fallback = false) {
	let stored = null;
	try {
		stored = window.localStorage.getItem(key);
	} catch {}
	if (stored === "1") return true;
	if (stored === "0") return false;
	return localFlags[key] ?? fallback;
}
function persistLocalFlag(key, value) {
	try {
		window.localStorage.setItem(key, value ? "1" : "0");
	} catch {
		localFlags[key] = value;
	}
}
const GHOST_STORE_KEY = "dsh-adapter.jobs.ghosts";
const ghostSessionMemory = {};
function readGhosts() {
	try {
		const raw = window.localStorage.getItem(GHOST_STORE_KEY);
		if (!raw) return {};
		const parsed = JSON.parse(raw);
		return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
	} catch {
		return { ...ghostSessionMemory };
	}
}
let lastGhostJSON = "";
function writeGhosts(ghosts) {
	const json = JSON.stringify(ghosts);
	if (json === lastGhostJSON) return;
	lastGhostJSON = json;
	try {
		window.localStorage.setItem(GHOST_STORE_KEY, json);
	} catch {}
	for (const key of Object.keys(ghostSessionMemory)) delete ghostSessionMemory[key];
	Object.assign(ghostSessionMemory, ghosts);
}
/** Section open state + toggle, persisted under dsh-adapter.settings.collapse.<section>. */
function useCollapseSection(section, defaultCollapsed = false) {
	const [collapsed, setCollapsed] = (0, react.useState)(() => readLocalFlag(COLLAPSE_PREFIX + section, defaultCollapsed));
	return [collapsed, (0, react.useCallback)(() => {
		const next = !collapsed;
		setCollapsed(next);
		persistLocalFlag(COLLAPSE_PREFIX + section, next);
	}, [section, collapsed])];
}
/** Per-workspace job-group collapse, persisted under dsh-adapter.jobs.collapse.<workspaceKey> (WPC13). */
function useWorkspaceCollapse(wsKey) {
	const [collapsed, setCollapsed] = (0, react.useState)(() => readLocalFlag(WS_COLLAPSE_PREFIX + wsKey));
	return [collapsed, (0, react.useCallback)(() => {
		const next = !collapsed;
		setCollapsed(next);
		persistLocalFlag(WS_COLLAPSE_PREFIX + wsKey, next);
	}, [wsKey, collapsed])];
}
const COPY = {
	zh: {
		label: "DSH Adapter",
		title: "DSH Adapter",
		intro: "Claude Code / Codex 可以给 DSH agent 分派任务，在宿主里显示为原生子代理、进度可见。配置派发默认值、执行方式，以及接入视觉与生图能力，一键装进宿主。",
		integrations: "集成",
		globalMcp: "Codex 全局 MCP（CLI 与桌面端都可直接调用）",
		globalMcpHint: "关闭后只安装 ds-flash / ds-pro 子代理角色，不注册全局 MCP；桌面端将无法直接调用。",
		collapse: "折叠",
		expand: "展开",
		doneAt: (t) => `已更新 · ${t}`,
		installed: "已安装",
		notInstalled: "未安装",
		hud: "HUD 段",
		hostDetected: "已检测到",
		hostMissing: "未检测到",
		notIntegrated: "未接入",
		install: "安装",
		update: "更新",
		restore: "还原",
		confirmRestore: (name) => `确定从 ${name} 移除 dsh-adapter 集成？（settings 会先备份）`,
		globalConfig: "全局配置",
		globalHint: "修改即时保存到 ~/.config/dsh-adapter/config.json；CC / Codex 的新会话自动读取为默认值（会话内可用 /dsh-adapter:config 临时覆盖）。",
		tier: "默认档位",
		effort: "默认推理",
		mode: "执行模式",
		timeout: "默认超时(秒)",
		hubUrl: "Hub 地址",
		tierFlash: "flash · 默认",
		tierPro: "pro · 备选",
		tierPolicy: "档位策略",
		escalate: "失败升档",
		tierPolicyDesc: {
			auto: "auto · orchestrator 自选",
			"flash-only": "只用 flash",
			"pro-only": "只用 pro"
		},
		escalateHint: "flash 失败自动用 pro 重试一次",
		presetFlash: "flash 模式",
		presetPro: "pro 模式",
		flashProvider: "flash provider",
		flashModel: "flash 模型",
		proProvider: "pro provider",
		proModel: "pro 模型",
		routeDefault: "默认",
		routeHint: "留空跟随该档位内置默认；自定义 provider 先在 DSH 里配置一次。",
		updateCurrent: "已安装",
		updateNone: "已是最新",
		updateFailed: "npm 查询失败",
		updateDone: "已更新，重启 DSH 后生效",
		updateBusy: "更新中…",
		unknown: "未知",
		updateUnknown: "版本信息不足，无法判断是否有更新",
		updateAhead: "已安装版本高于 npm 最新版",
		doctor: "一键诊断",
		doctorFailed: "诊断失败",
		doctorTip: "核对版本、Hub 连接和宿主模型列表，不发起付费模型调用。",
		modelAvailability: {
			available: "宿主已列出",
			missing: "未找到模型",
			unknown: "无法确认模型"
		},
		doctorDisk: "磁盘安装版",
		doctorHub: "运行中 Hub",
		doctorMcp: "运行中 MCP",
		doctorLatest: "npm 最新版",
		doctorHubRestart: "Hub 与磁盘版本不同，重启 DSH 加载已安装版本。",
		doctorMcpRestart: "MCP 与磁盘版本不同，重启对应的 MCP 客户端加载已安装版本。",
		doctorConnection: "Hub 连接",
		doctorConnected: "已连接",
		doctorDisconnected: "未连接",
		doctorHost: "DSH 版本",
		doctorToken: "Hub 令牌",
		doctorNoToken: "未配置",
		doctorProviders: "已检测到的服务商",
		doctorUnlisted: "未在服务商列表中找到",
		doctorRoute: "模型路由",
		builtInPresetNames: {
			standard: "标准模式",
			ptc: "PTC 模式",
			minimal: "极简模式",
			cordis: "创造模式"
		},
		multimodal: "多模态",
		visionProvider: "视觉 provider",
		visionModel: "视觉模型",
		imagegenProvider: "生图 provider",
		customProviders: "自定义 Provider",
		addProvider: "＋ 添加 Provider",
		noCustomProviders: "暂无。添加后会出现在上方的视觉 / 生图 provider 选择里。",
		providerName: "名称",
		modelsField: "模型列表（逗号分隔）",
		providerType: "接入方式",
		typeApi: "API · 兼容 OpenAI 接口",
		typeCli: "CLI · 本地命令",
		baseUrl: "Base URL",
		apiKey: "API Key",
		imagegenModel: "生图模型（留空=不提供生图）",
		visionCmd: "视觉命令（可选）",
		imagegenCmd: "生图命令（可选）",
		apiFormHint: "走 OpenAI 兼容接口：视觉调 {base}/chat/completions（图片以 base64 内联），生图调 {base}/images/generations。Key 保存在本机 ~/.config/dsh-adapter/config.json，不会外发到第三方。",
		cliFormHint: "命令经 bash 执行，占位符会被安全引用后代入。视觉: {image} {question} {model}，stdout 即答案；生图: {prompt} {output} {size}，命令须把图片写到 {output}。两条命令至少填一条。",
		saveProvider: "保存",
		cancel: "取消",
		edit: "编辑",
		del: "删除",
		testProvider: "连通测试",
		testing: "测试中…",
		testTip: "按当前填写的内容实测：API 会检查可达性与鉴权并真发一次视觉请求；CLI 会检查可执行文件并真跑一次视觉命令。生图只校验配置，不实际出图。",
		testPass: "连通正常",
		testFail: "连通失败",
		staleHub: "本 DSH 实例还在跑旧版插件，缺少该接口 —— 重启 DSH 后再试",
		emptyResponse: (path, status) => `${path} → HTTP ${status}，响应为空`,
		badJson: (path, body) => `${path} → 非 JSON 响应: ${body}`,
		refreshModels: "重新从 CLI 获取模型列表",
		presetDefault: (id) => `default · 跟随 DSH${id ? ` (${id})` : ""}`,
		progressTip: (t, turn, step, calls) => `耗时 ${t} · 第${turn}轮第${step}步 · ${calls} 次工具调用`,
		confirmDeleteProvider: (n) => `删除自定义 provider「${n}」？`,
		needName: "⚠ 名称必填",
		needCmd: "⚠ 视觉/生图命令至少填一条",
		needBaseUrl: "⚠ Base URL 必填",
		needModels: "⚠ 模型列表至少填一个",
		keySet: "已配置",
		keyPlaceholder: "sk-…（留空则不发送 Authorization）",
		addModelTip: "添加模型到列表",
		removeModelTip: "从列表移除当前模型",
		modelPlaceholder: "模型 id，回车确认",
		capVision: "视觉",
		capImagegen: "生图",
		groupDispatch: "派发",
		groupRuntime: "运行",
		groupMultimodal: "多模态",
		cardProject: {
			t: "新会话的项目归属",
			d: "仅对新建的 Hub 会话生效。任务仍在其指定的工作目录中执行，已有会话保持在原项目中。"
		},
		projectSingle: "全部归入同一项目（默认）",
		projectPerCwd: "按工作目录分别创建项目",
		projectName: "项目名称",
		projectPath: "项目目录（可选）",
		projectPathHint: "留空时使用专用目录，也可填写本机绝对路径。若该目录已存在项目，则沿用原项目名称。",
		cardDispatch: {
			t: "派发策略",
			d: "orchestrator 未指定时的档位与推理强度，以及档位约束、失败升档与两档各自挂载的 Agent 预设。"
		},
		cardRuntime: {
			t: "执行与连接",
			d: "worker 会话跑在本实例内还是独立进程，单个任务的超时上限，以及 CC / Codex 探测本实例的地址。"
		},
		cardMM: {
			t: "视觉与生图",
			d: "给纯文本的 DSH 模型借来眼睛和画笔：describe_image、会话贴图转写与 generate_image 都用这里的设置。"
		},
		cardCustomProv: {
			t: "自定义 Provider",
			d: "接入自己的 API 或本地命令；保存后会出现在上面的视觉 / 生图 provider 选择里。"
		},
		modeDesc: {
			hub: "hub · 默认（在 DSH 内运行）",
			auto: "auto · 回退独立进程（需源码依赖）",
			standalone: "standalone · 独立进程（需源码依赖）"
		},
		save: "保存",
		saved: "已保存",
		saveFailed: "保存失败，已恢复服务器中的配置：",
		jobs: "实时 Worker 任务",
		empty: "当前没有 worker 任务。",
		emptyHint: "派发任务后，这里会实时显示进度。",
		loading: "加载中…",
		workerStatus: "Worker 状态",
		liveHint: "每 3 秒自动刷新",
		runningCount: (n) => `${n} 个运行中`,
		history: "历史看板",
		historyEmpty: "还没有历史记录",
		historyEmptyHint: "完成的 Worker 任务会显示在这里。",
		historyTotal: "总数",
		historyDone: "成功",
		historyFailed: "失败",
		historyAvg: "平均耗时",
		historyRefresh: "刷新",
		historyModel: "模型",
		historyToday: "今天",
		historyUnknownDay: "未知日期",
		historyDayCount: (n) => `${n} 条`,
		historyQuery: "搜索任务、ID、工作目录、项目或模型",
		historyFrom: "开始日期",
		historyTo: "结束日期（含当天）",
		historyFailures: "只看失败",
		historyReset: "清空筛选",
		historyLoadFailed: "历史记录加载失败",
		historyNoMatch: "没有符合条件的任务",
		historyPrev: "上一页",
		historyNext: "下一页",
		historyPage: (page, pages, count) => `第 ${page} / ${pages} 页 · 共 ${count} 条`,
		historyJobs: "任务明细",
		historyProject: "项目",
		historyDay: "日期",
		historyRuns: "次数",
		historySuccess: "成功率",
		historyInput: "输入",
		historyOutput: "输出",
		historyReasoning: "推理",
		historyGroupTip: "统计所有符合条件的任务和 Token 用量。点击分组名称查看任务明细。",
		historySession: "查看会话",
		historyChain: "会话记录",
		historyBack: "返回列表",
		historyFirst: "首个任务",
		historyFollowUp: "续接",
		historyResult: "结果",
		historyFolder: "工作目录",
		historyCorrections: "纠偏记录",
		messageModes: {
			steer: "调整方向",
			interrupt: "中断并纠正",
			queue: "追加一轮",
			inject: "插入消息"
		},
		messageStates: {
			queued: "已排队",
			claimed: "已取出",
			delivered: "已送达",
			discarded: "已丢弃",
			withdrawn: "已撤回"
		},
		projectFailed: "项目关联失败",
		projectRetry: "重试关联",
		projectRetryHint: "仅重新关联项目，不会重新执行任务。",
		projectPending: "正在关联项目",
		queueOption: "工作目录被占用时自动排队",
		queueHint: "上一个任务释放目录后自动开始。关闭后，目录被占用时会拒绝新任务。",
		taskNotices: "任务提醒",
		panelNotices: "面板内提醒",
		panelNoticesHint: "打开面板时，提醒任务完成、失败、超时或需要输入。",
		desktopNotices: "面板在后台时同时发送桌面提醒",
		desktopNoticesHint: "本机已允许系统通知时可用。",
		dismiss: "关闭提醒",
		statusTimeout: "超时",
		statusQueued: (n) => n ? `排队 #${n}` : "排队中",
		queueWait: (id) => id ? `等待 ${id} 释放工作目录` : "等待工作目录空闲",
		queuedCount: (n) => `${n} 个排队中`,
		eventsTitle: "事件流",
		eventsEmpty: "还没有事件。",
		eventsOnlyHub: "只有 hub 任务有事件流。",
		eventsHint: "点击行展开事件流",
		eventsMeta: (j) => `${j.provider ?? "?"}/${j.model ?? "?"}${j.effort ? " @" + j.effort : ""} · ${j.timeoutSeconds ? j.timeoutSeconds + "s 上限" : "无上限"}${j.staleSeconds != null ? " · 静默 " + j.staleSeconds + "s" : ""}`,
		eventText: "输出",
		eventTool: "工具",
		eventResult: "结果",
		eventStep: "步骤",
		eventEnd: "结束",
		eventApproval: "审批",
		statusRunning: "运行中",
		statusStalled: "疑似卡住",
		statusNeedsInput: "需输入",
		statusContinued: "已续接",
		statusDone: "完成",
		statusFailed: "失败",
		statusCancelled: "已取消",
		statusOrphaned: "失联",
		statusTitle: (s) => `状态：${s}`,
		orphanWriterGone: (origin) => `写入任务状态的进程（${origin}）已退出，暂时无法确认最终结果。`,
		orphanVanished: (ago) => `上次收到任务状态是在 ${ago} 前，暂时无法确认最终结果。可点 × 清除此记录。`,
		orphanDismiss: "清除这条失联记录",
		elapsedFrozenTip: "失联计时已冻结，重连后继续计时",
		procAliveBadge: "进程仍在",
		procKill: "杀死",
		procKilling: "终止中…",
		procKillDone: "已向失联进程发送终止信号",
		procKillAlreadyGone: "进程已不存在（可能已自行退出）",
		procAliveBadgeTip: (pid) => `任务已失联，但其工作进程仍在运行（pid ${pid}）：很可能是派活宿主崩溃后留下的孤儿进程`,
		procKillTip: (pid) => `杀死 pid ${pid}：先读取命令行校验确为 dsh-adapter 工作进程（DSH 运行时 / agy / grok），再 SIGTERM，约 3 秒后仍存活则 SIGKILL`,
		finishedJobs: "已结束",
		noCwdGroup: "（未指定工作区）",
		lockBadgeTip: (h) => `任务 ${h.jobId} 自 ${h.startedAt} 起占用此目录。新任务按派发设置排队或拒绝。`,
		shardStale: (min) => `状态源已 ${min} 分钟没有写入（任务可能已无输出地卡住，或所属进程已死但状态源尚未清理）`,
		stalledTip: (last) => last ? `超过 120 秒无输出（上次输出 ${last} 前），进程仍存活；长时间工具调用可能误报` : "超过 120 秒无输出，进程仍存活；长时间工具调用可能误报",
		quiet: (d) => `静默 ${d}`,
		quietTip: (tool) => `超过 120 秒没有新事件${tool ? `（最后工具：${tool}）` : ""}；无进度超过 stall_timeout_seconds 后会被自动判为失败`,
		jobMetaTitle: "任务元数据",
		budgetLabel: "预算",
		roleLabel: "角色",
		worktreeLabel: "工作树",
		changedLabel: "变更文件",
		ledgerLabel: "消息投递",
		col: {
			id: "ID",
			source: "来源",
			tier: "档位",
			status: "状态",
			progress: "进度",
			tokens: "Token ⇅",
			task: "任务名称"
		},
		metaRole: "角色",
		metaBudget: "预算",
		metaWorktree: "工作树",
		metaChanged: "改动文件",
		metaMessages: "消息台账",
		working: "处理中…",
		tips: {
			claude: {
				install: "一键装进 Claude Code：注册本地 marketplace、claude plugin install、写入工具权限白名单、接线 claude-hud worker 段；修改 settings.json 前自动备份",
				update: "重跑安装流程：刷新注册与权限、迁移旧格式配置、更新 HUD 接线；幂等，可放心点",
				restore: "从 Claude Code 移除集成：清除 marketplace 注册、插件启用项与权限规则（settings 先备份）；不删除插件源码与已跑任务"
			},
			codex: {
				install: "把 ds-flash / ds-pro 角色和 /dsh-config、/dsh-status 命令复制到 ~/.codex/（MCP 路径按本机自动渲染，含 approve 审批与超时配置）",
				update: "重新渲染并覆盖角色文件与命令（插件路径或配置变更后用）；原文件先备份",
				restore: "删除 ~/.codex/ 下的 ds-flash / ds-pro 角色与 dsh 命令文件（角色文件先备份）"
			},
			agy: {
				install: "把 dsh-adapter MCP server 注册进 ~/.gemini/config/mcp_config.json，并将 ds-flash / ds-pro 代理与 dsh-config / dsh-status skills 复制到 ~/.gemini/config/agents 与 skills（修改前自动备份）",
				update: "重新覆盖 MCP 配置、代理与 skills（插件路径或配置变更后用）；原文件先备份",
				restore: "从 ~/.gemini/config 移除 dsh-adapter 的 mcp_config.json 条目、ds-flash / ds-pro 代理与 dsh-config / dsh-status skills（修改前备份）"
			},
			grok: {
				install: "把 dsh-adapter MCP server 段写入 ~/.grok/config.toml，并将 ds-flash / ds-pro 代理与 dsh-config / dsh-status 命令复制到 ~/.grok/agents 与 commands（修改前自动备份）。提示：grok 出于安全设计，在未信任的项目目录里不会启动仓库级 MCP server —— 全局安装不受影响，但在未信任目录里用 grok mcp doctor 检查时会看到 \"folder untrusted\"，换个目录或加 --trust 即可。",
				update: "重新覆盖 config.toml 的 MCP 段、代理与命令（插件路径或配置变更后用）；原文件先备份",
				restore: "从 ~/.grok 移除 dsh-adapter 的 config.toml 段、ds-flash / ds-pro 代理与 dsh-config / dsh-status 命令（修改前备份）"
			}
		}
	},
	en: {
		label: "DSH Adapter",
		title: "DSH Adapter",
		intro: "Claude Code / Codex can dispatch tasks to DSH agents and see them as native subagents in the host with live progress. Configure dispatch defaults, execution mode, and vision / image-generation access, then install into the host in one click.",
		integrations: "Integrations",
		globalMcp: "Codex global MCP (callable from both CLI and the desktop client)",
		globalMcpHint: "When off, only the ds-flash / ds-pro agent roles are installed; the desktop client cannot call the worker tools directly.",
		collapse: "Collapse",
		expand: "Expand",
		doneAt: (t) => `Updated · ${t}`,
		installed: "installed",
		notInstalled: "not installed",
		hud: "HUD segment",
		hostDetected: "detected",
		hostMissing: "not detected",
		notIntegrated: "not integrated",
		install: "Install",
		update: "Update",
		restore: "Restore",
		confirmRestore: (name) => `Remove the dsh-adapter integration from ${name}? (settings are backed up first)`,
		globalConfig: "Global configuration",
		globalHint: "Changes save instantly to ~/.config/dsh-adapter/config.json; new CC / Codex sessions pick them up as defaults (override per session with /dsh-adapter:config).",
		tier: "Default tier",
		effort: "Default effort",
		mode: "Mode",
		timeout: "Timeout (s)",
		hubUrl: "Hub URL",
		tierFlash: "flash · default",
		tierPro: "pro · alternate",
		tierPolicy: "Tier policy",
		escalate: "Escalate on failure",
		tierPolicyDesc: {
			auto: "auto · orchestrator picks",
			"flash-only": "flash only",
			"pro-only": "pro only"
		},
		escalateHint: "retry a failed flash run once on pro",
		presetFlash: "flash preset",
		presetPro: "pro preset",
		flashProvider: "flash provider",
		flashModel: "flash model",
		proProvider: "pro provider",
		proModel: "pro model",
		routeDefault: "default",
		routeHint: "Empty follows the tier built-in default; configure a custom provider in DSH first.",
		updateCurrent: "Installed",
		updateNone: "Up to date",
		updateFailed: "npm lookup failed",
		updateDone: "Updated. Restart DSH to apply.",
		updateBusy: "Updating…",
		unknown: "Unknown",
		updateUnknown: "Cannot compare versions",
		updateAhead: "Newer than the latest npm release",
		doctor: "Run diagnostics",
		doctorFailed: "Diagnostics failed",
		doctorTip: "Checks versions, the Hub connection and the host model list without making paid model calls.",
		modelAvailability: {
			available: "Listed by host",
			missing: "Model not found",
			unknown: "Model availability unknown"
		},
		doctorDisk: "Installed on disk",
		doctorHub: "Running Hub",
		doctorMcp: "Running MCP",
		doctorLatest: "npm latest",
		doctorHubRestart: "Hub differs from the installed version. Restart DSH to load it.",
		doctorMcpRestart: "MCP differs from the installed version. Restart the affected MCP client to load it.",
		doctorConnection: "Hub connection",
		doctorConnected: "Connected",
		doctorDisconnected: "Disconnected",
		doctorHost: "DSH version",
		doctorToken: "Hub token",
		doctorNoToken: "Not configured",
		doctorProviders: "Detected providers",
		doctorUnlisted: "Not in the provider list",
		doctorRoute: "Model routes",
		builtInPresetNames: {
			standard: "Standard mode",
			ptc: "PTC mode",
			minimal: "Minimal mode",
			cordis: "Creator mode"
		},
		multimodal: "Multimodal",
		visionProvider: "Vision provider",
		visionModel: "Vision model",
		imagegenProvider: "Image-gen provider",
		customProviders: "Custom providers",
		addProvider: "＋ Add provider",
		noCustomProviders: "None yet. Added providers appear in the vision / image-gen selects above.",
		providerName: "Name",
		modelsField: "Models (comma-separated)",
		providerType: "Connection",
		typeApi: "API · OpenAI-compatible",
		typeCli: "CLI · local command",
		baseUrl: "Base URL",
		apiKey: "API key",
		imagegenModel: "Image-gen model (empty = no image generation)",
		visionCmd: "Vision command (optional)",
		imagegenCmd: "Image-gen command (optional)",
		apiFormHint: "OpenAI-compatible: vision calls {base}/chat/completions (image inlined as base64), image-gen calls {base}/images/generations. The key is stored locally in ~/.config/dsh-adapter/config.json and never sent to third parties.",
		cliFormHint: "Commands run via bash with shell-quoted placeholders. Vision: {image} {question} {model}, stdout is the answer; image-gen: {prompt} {output} {size}, the command must write the image to {output}. Fill in at least one command.",
		saveProvider: "Save",
		cancel: "Cancel",
		edit: "Edit",
		del: "Delete",
		testProvider: "Test",
		testing: "Testing…",
		testTip: "Probes what is currently filled in: API checks reachability and auth then makes one real vision call; CLI checks the executable then runs the vision command once. Image generation is only validated, never actually run.",
		testPass: "Connection OK",
		testFail: "Connection failed",
		staleHub: "This DSH instance is still running an older build of the plugin and lacks this route — restart DSH and retry",
		emptyResponse: (path, status) => `${path} → HTTP ${status}, empty response`,
		badJson: (path, body) => `${path} → non-JSON response: ${body}`,
		refreshModels: "Re-fetch the model list from the CLI",
		presetDefault: (id) => `default · follow DSH${id ? ` (${id})` : ""}`,
		progressTip: (t, turn, step, calls) => `${t} elapsed · turn ${turn}, step ${step} · ${calls} tool calls`,
		confirmDeleteProvider: (n) => `Delete custom provider "${n}"?`,
		needName: "⚠ Name is required",
		needCmd: "⚠ Fill in at least one command",
		needBaseUrl: "⚠ Base URL is required",
		needModels: "⚠ Add at least one model",
		keySet: "set",
		keyPlaceholder: "sk-… (leave empty to send no Authorization header)",
		addModelTip: "Add a model to the list",
		removeModelTip: "Remove the current model from the list",
		modelPlaceholder: "model id, Enter to confirm",
		capVision: "vision",
		capImagegen: "image-gen",
		groupDispatch: "Dispatch",
		groupRuntime: "Runtime",
		groupMultimodal: "Multimodal",
		cardProject: {
			t: "Project grouping for new sessions",
			d: "Applies only to new Hub sessions. Tasks still run in their assigned working directory; existing sessions stay in their original projects."
		},
		projectSingle: "Group all sessions into one project (default)",
		projectPerCwd: "Create a project per working directory",
		projectName: "Project name",
		projectPath: "Project directory (optional)",
		projectPathHint: "Leave blank to use a dedicated directory, or enter an absolute path on this machine. If a project already exists at that path, its name is kept.",
		cardDispatch: {
			t: "Dispatch policy",
			d: "Tier and effort used when the orchestrator names none, plus tier clamping, failure escalation and the Agent preset mounted per tier."
		},
		cardRuntime: {
			t: "Execution & connection",
			d: "Whether worker sessions run inside this instance or a separate process, the per-job timeout, and the address CC / Codex probes."
		},
		cardMM: {
			t: "Vision & image generation",
			d: "Lends the harness's text-only models eyes and a brush: describe_image, pasted-image transcription and generate_image all use these settings."
		},
		cardCustomProv: {
			t: "Custom providers",
			d: "Bring your own API or local command; saved providers appear in the vision / image-gen selects above."
		},
		modeDesc: {
			hub: "hub · default (runs inside DSH)",
			auto: "auto · fall back to standalone (source checkout)",
			standalone: "standalone (source checkout)"
		},
		save: "Save",
		saved: "Saved",
		saveFailed: "Save failed; restored the server configuration:",
		jobs: "Live worker jobs",
		empty: "No worker jobs yet.",
		emptyHint: "Dispatched jobs appear here with live progress.",
		loading: "Loading…",
		workerStatus: "Workers",
		liveHint: "Refreshes every 3s",
		runningCount: (n) => `${n} running`,
		history: "History",
		historyEmpty: "No history yet",
		historyEmptyHint: "Finished worker jobs will appear here.",
		historyTotal: "Total",
		historyDone: "Done",
		historyFailed: "Failed",
		historyAvg: "Avg duration",
		historyRefresh: "Refresh",
		historyModel: "Model",
		historyToday: "Today",
		historyUnknownDay: "Unknown date",
		historyDayCount: (n) => `${n} items`,
		historyQuery: "Search tasks, IDs, folders, projects or models",
		historyFrom: "Start date",
		historyTo: "End date (inclusive)",
		historyFailures: "Failed only",
		historyReset: "Clear filters",
		historyLoadFailed: "Could not load history",
		historyNoMatch: "No matching tasks",
		historyPrev: "Previous",
		historyNext: "Next",
		historyPage: (page, pages, count) => `Page ${page} of ${pages} · ${count} total`,
		historyJobs: "Tasks",
		historyProject: "Project",
		historyDay: "Day",
		historyRuns: "Runs",
		historySuccess: "Success rate",
		historyInput: "Input",
		historyOutput: "Output",
		historyReasoning: "Reasoning",
		historyGroupTip: "Token counts and totals include all matching tasks. Select a group to see its tasks.",
		historySession: "View session",
		historyChain: "Session history",
		historyBack: "Back to list",
		historyFirst: "First task",
		historyFollowUp: "Follow-up",
		historyResult: "Result",
		historyFolder: "Working directory",
		historyCorrections: "Corrections",
		messageModes: {
			steer: "Steer",
			interrupt: "Interrupt",
			queue: "Next turn",
			inject: "Inject"
		},
		messageStates: {
			queued: "Queued",
			claimed: "Claimed",
			delivered: "Delivered",
			discarded: "Discarded",
			withdrawn: "Withdrawn"
		},
		projectFailed: "Project link failed",
		projectRetry: "Retry link",
		projectRetryHint: "Only links the session to its project. The task will not run again.",
		projectPending: "Linking project",
		queueOption: "Queue jobs when the folder is busy",
		queueHint: "Start when the previous job releases the folder. When off, dispatch to a busy folder is rejected.",
		taskNotices: "Task notifications",
		panelNotices: "In-panel alerts",
		panelNoticesHint: "While the panel is open, show completions, failures, timeouts and requests for input.",
		desktopNotices: "Also notify on the desktop when in the background",
		desktopNoticesHint: "Available when this device already allows system notifications.",
		dismiss: "Dismiss alerts",
		statusTimeout: "Timed out",
		statusQueued: (n) => n ? `Queued #${n}` : "Queued",
		queueWait: (id) => id ? `Waiting for ${id} to release the folder` : "Waiting for the folder",
		queuedCount: (n) => `${n} queued`,
		eventsTitle: "Events",
		eventsEmpty: "No events yet.",
		eventsOnlyHub: "Only hub jobs expose an event stream.",
		eventsHint: "Click a row to expand its event stream",
		eventsMeta: (j) => `${j.provider ?? "?"}/${j.model ?? "?"}${j.effort ? " @" + j.effort : ""} · ${j.timeoutSeconds ? j.timeoutSeconds + "s cap" : "no cap"}${j.staleSeconds != null ? " · quiet " + j.staleSeconds + "s" : ""}`,
		eventText: "text",
		eventTool: "tool",
		eventResult: "result",
		eventStep: "step",
		eventEnd: "end",
		eventApproval: "approval",
		statusRunning: "running",
		statusStalled: "stalled",
		statusNeedsInput: "needs input",
		statusContinued: "continued",
		statusDone: "done",
		statusFailed: "failed",
		statusCancelled: "cancelled",
		statusOrphaned: "orphaned",
		statusTitle: (s) => `status: ${s}`,
		orphanWriterGone: (origin) => `The process reporting this job (${origin}) exited. The final outcome is unknown.`,
		orphanVanished: (ago) => `Last seen ${ago} ago. The final outcome is unknown. Dismiss with ×.`,
		orphanDismiss: "Dismiss this orphaned record",
		elapsedFrozenTip: "Elapsed time is frozen while disconnected and resumes on reconnect",
		procAliveBadge: "process still alive",
		procKill: "Kill",
		procKilling: "killing…",
		procKillDone: "Termination signal sent to the orphaned process",
		procKillAlreadyGone: "The process is already gone (it may have exited on its own)",
		procAliveBadgeTip: (pid) => `The job lost contact with the board, but its worker process is still running (pid ${pid}) - most likely an orphan left behind after its dispatching host died`,
		procKillTip: (pid) => `Kill pid ${pid}: the command line is read and verified first (DSH runtime / agy / grok), then SIGTERM, and SIGKILL if it survives ~3s`,
		finishedJobs: "Finished",
		noCwdGroup: "(no workspace)",
		lockBadgeTip: (h) => `Job ${h.jobId} has held this folder since ${h.startedAt}. Dispatch settings determine whether new jobs queue or are rejected.`,
		shardStale: (min) => `status feed has not been written for ${min} min (job may be stuck with no output, or its process died but the feed was not cleaned up yet)`,
		stalledTip: (last) => last ? `No output for 120s (last output ${last} ago); the process is still alive — long tool runs can false-positive` : "No output for 120s; the process is still alive — long tool runs can false-positive",
		quiet: (d) => `quiet ${d}`,
		quietTip: (tool) => `No new session event for 120s${tool ? ` (last tool: ${tool})` : ""}; jobs with no progress beyond stall_timeout_seconds are failed automatically`,
		jobMetaTitle: "Job metadata",
		budgetLabel: "Budget",
		roleLabel: "Role",
		worktreeLabel: "Worktree",
		changedLabel: "Changed files",
		ledgerLabel: "Message delivery",
		col: {
			id: "ID",
			source: "Source",
			tier: "Tier",
			status: "Status",
			progress: "Progress",
			tokens: "Tokens ⇅",
			task: "Task title"
		},
		metaRole: "role",
		metaBudget: "budget",
		metaWorktree: "worktree",
		metaChanged: "changed files",
		metaMessages: "message ledger",
		working: "Working…",
		tips: {
			claude: {
				install: "One-click install into Claude Code: register local marketplace, claude plugin install, permission allowlist, claude-hud segment wiring; settings.json backed up first",
				update: "Re-run the installer: refresh registration & permissions, migrate legacy config, update HUD wiring; idempotent",
				restore: "Remove the integration from Claude Code: marketplace registration, plugin enablement and permission rules (settings backed up); plugin source and past jobs untouched"
			},
			codex: {
				install: "Copy ds-flash / ds-pro roles and /dsh-config, /dsh-status prompts into ~/.codex/ (MCP paths rendered for this machine, approve mode + timeout included)",
				update: "Re-render and overwrite role files and prompts (after path/config changes); originals backed up",
				restore: "Delete ds-flash / ds-pro roles and dsh prompts from ~/.codex/ (roles backed up first)"
			},
			agy: {
				install: "Register the dsh-adapter MCP server in ~/.gemini/config/mcp_config.json and copy ds-flash / ds-pro agents plus dsh-config / dsh-status skills into ~/.gemini/config/agents and skills (backed up first)",
				update: "Re-write the MCP entry, agents and skills (after path/config changes); originals backed up",
				restore: "Remove the dsh-adapter mcp_config.json entry, ds-flash / ds-pro agents and dsh-config / dsh-status skills from ~/.gemini/config (backed up first)"
			},
			grok: {
				install: "Write the dsh-adapter MCP server section into ~/.grok/config.toml and copy ds-flash / ds-pro agents plus dsh-config / dsh-status commands into ~/.grok/agents and commands (backed up first). Note: by security design grok does not start repo-level MCP servers in untrusted project directories — a global install is unaffected, but grok mcp doctor reports \"folder untrusted\" in an untrusted directory; change directory or pass --trust.",
				update: "Re-write the config.toml MCP section, agents and commands (after path/config changes); originals backed up",
				restore: "Remove the dsh-adapter config.toml section, ds-flash / ds-pro agents and dsh-config / dsh-status commands from ~/.grok (backed up first)"
			}
		}
	}
};
const VISION_MODELS = {
	"claude-code": [
		"haiku",
		"sonnet",
		"opus"
	],
	codex: [
		"default",
		"gpt-5.4-mini",
		"gpt-5.6"
	],
	grok: ["default"],
	agy: ["default"]
};
function CustomSelect({ value, options, onChange, minWidth }) {
	const [open, setOpen] = (0, react.useState)(null);
	const [active, setActive] = (0, react.useState)(0);
	(0, react.useEffect)(() => {
		if (!open) return;
		const close = () => setOpen(null);
		const onKey = (e) => {
			if (e.key === "Escape") close();
		};
		const t = setTimeout(() => document.addEventListener("mousedown", close), 0);
		document.addEventListener("keydown", onKey);
		window.addEventListener("scroll", close, true);
		window.addEventListener("resize", close);
		return () => {
			clearTimeout(t);
			document.removeEventListener("mousedown", close);
			document.removeEventListener("keydown", onKey);
			window.removeEventListener("scroll", close, true);
			window.removeEventListener("resize", close);
		};
	}, [open]);
	const current = options.find((o) => o.value === value);
	const choose = (v) => {
		onChange(v);
		setOpen(null);
	};
	const openMenu = (el) => {
		const r = el.getBoundingClientRect();
		const up = window.innerHeight - r.bottom < 240;
		setActive(Math.max(0, options.findIndex((o) => o.value === value)));
		setOpen({
			left: r.left,
			top: r.bottom + 4,
			bottom: window.innerHeight - r.top + 4,
			width: Math.max(r.width, 130),
			up
		});
	};
	const onKeyDown = (e) => {
		if (!open) {
			if (e.key === "ArrowDown" || e.key === "ArrowUp" || e.key === "Enter" || e.key === " ") {
				e.preventDefault();
				openMenu(e.currentTarget);
			}
			return;
		}
		if (e.key === "ArrowDown") {
			e.preventDefault();
			setActive((i) => Math.min(options.length - 1, i + 1));
		} else if (e.key === "ArrowUp") {
			e.preventDefault();
			setActive((i) => Math.max(0, i - 1));
		} else if (e.key === "Home") {
			e.preventDefault();
			setActive(0);
		} else if (e.key === "End") {
			e.preventDefault();
			setActive(options.length - 1);
		} else if (e.key === "Enter") {
			e.preventDefault();
			const o = options[active];
			if (o) choose(o.value);
		} else if (e.key === "Escape") {
			e.preventDefault();
			setOpen(null);
		}
	};
	return /* @__PURE__ */ (0, react_jsx_runtime.jsxs)(react_jsx_runtime.Fragment, { children: [/* @__PURE__ */ (0, react_jsx_runtime.jsxs)("button", {
		type: "button",
		style: {
			...S.input,
			display: "flex",
			alignItems: "center",
			gap: 6,
			cursor: "pointer",
			minWidth: minWidth ?? 92,
			width: "100%",
			boxSizing: "border-box",
			justifyContent: "space-between"
		},
		"aria-haspopup": "listbox",
		"aria-expanded": !!open,
		onMouseDown: (e) => e.stopPropagation(),
		onKeyDown,
		onClick: (e) => {
			if (open) setOpen(null);
			else openMenu(e.currentTarget);
		},
		children: [/* @__PURE__ */ (0, react_jsx_runtime.jsx)("span", {
			style: {
				overflow: "hidden",
				textOverflow: "ellipsis",
				whiteSpace: "nowrap"
			},
			children: current?.label ?? value
		}), /* @__PURE__ */ (0, react_jsx_runtime.jsx)("span", {
			style: {
				opacity: .5,
				fontSize: 10
			},
			children: "▾"
		})]
	}), open && (0, react_dom.createPortal)(/* @__PURE__ */ (0, react_jsx_runtime.jsx)("div", {
		role: "listbox",
		tabIndex: -1,
		style: {
			position: "fixed",
			left: open.left,
			...open.up ? { bottom: open.bottom } : { top: open.top },
			minWidth: open.width,
			zIndex: 9999,
			background: "Canvas",
			color: "CanvasText",
			border: "1px solid rgba(128,128,128,0.3)",
			borderRadius: 8,
			boxShadow: "0 8px 28px rgba(0,0,0,0.22)",
			padding: 4,
			maxHeight: 240,
			overflowY: "auto"
		},
		onMouseDown: (e) => e.stopPropagation(),
		children: options.map((o, index) => /* @__PURE__ */ (0, react_jsx_runtime.jsxs)("div", {
			role: "option",
			"aria-selected": o.value === value,
			onMouseEnter: () => setActive(index),
			onClick: () => choose(o.value),
			style: {
				padding: "5px 10px",
				borderRadius: 5,
				cursor: "pointer",
				fontSize: 12.5,
				whiteSpace: "nowrap",
				background: index === active ? "rgba(128,128,128,0.22)" : o.value === value ? "rgba(128,128,128,0.16)" : "transparent",
				display: "flex",
				justifyContent: "space-between",
				gap: 12,
				alignItems: "center"
			},
			children: [/* @__PURE__ */ (0, react_jsx_runtime.jsx)("span", { children: o.label ?? o.value }), o.value === value && /* @__PURE__ */ (0, react_jsx_runtime.jsx)("span", {
				style: {
					opacity: .6,
					fontSize: 11
				},
				children: "✓"
			})]
		}, o.value))
	}), document.body)] });
}
function sourceLabel(source) {
	if (source === "claude-code") return "CC";
	if (source === "codex") return "Codex";
	if (source === "api" || source === void 0) return "API";
	return source;
}
function ktok(n) {
	return n >= 1e3 ? `${Math.round(n / 100) / 10}k` : `${n}`;
}
var PanelBoundary = class extends react.Component {
	state = { error: null };
	static getDerivedStateFromError(error) {
		return { error };
	}
	render() {
		if (this.state.error) return /* @__PURE__ */ (0, react_jsx_runtime.jsxs)("div", {
			style: {
				padding: 12,
				color: "#f85149",
				fontSize: 12,
				whiteSpace: "pre-wrap",
				lineHeight: 1.5
			},
			children: [
				"DSH Adapter panel error. Open the browser console for the stack.",
				"\n\n" + String(this.state.error?.stack ?? this.state.error),
				"\n",
				/* @__PURE__ */ (0, react_jsx_runtime.jsx)("button", {
					type: "button",
					style: {
						...S.btn,
						marginTop: 8
					},
					onClick: () => this.setState({ error: null }),
					children: "Retry"
				})
			]
		});
		return this.props.children;
	}
};
function WorkersPanel({ ctx }) {
	const locale = (0, react.useSyncExternalStore)((notify) => ctx.on("locale/change", notify), () => ctx.locale.getLocale().active, () => ctx.locale.getLocale().active);
	const copy = COPY[locale === "zh" ? "zh" : "en"];
	const [jobs, setJobs] = (0, react.useState)([]);
	const [ghosts, setGhosts] = (0, react.useState)(() => readGhosts());
	const ghostsRef = (0, react.useRef)(ghosts);
	const [procProbe, setProcProbe] = (0, react.useState)({});
	const procProbeAt = (0, react.useRef)({});
	const [killing, setKilling] = (0, react.useState)({});
	const [jobsLoaded, setJobsLoaded] = (0, react.useState)(false);
	const expandedJobRef = (0, react.useRef)(null);
	const [jobsError, setJobsError] = (0, react.useState)("");
	const [hoverTask, setHoverTask] = (0, react.useState)(null);
	const [desktopNotices, setDesktopNotices] = (0, react.useState)(() => readLocalFlag(DESKTOP_NOTICE_KEY));
	const [status, setStatus] = (0, react.useState)(null);
	const [config, setConfig] = (0, react.useState)(null);
	const [timeoutDraft, setTimeoutDraft] = (0, react.useState)(null);
	const [hubDraft, setHubDraft] = (0, react.useState)(null);
	const [projectDraft, setProjectDraft] = (0, react.useState)(null);
	const [loadError, setLoadError] = (0, react.useState)("");
	const [dynModels, setDynModels] = (0, react.useState)({});
	const [presetRoster, setPresetRoster] = (0, react.useState)({ presets: [] });
	const [providers, setProviders] = (0, react.useState)([]);
	const [updateInfo, setUpdateInfo] = (0, react.useState)(null);
	const [updating, setUpdating] = (0, react.useState)(false);
	const [updateNote, setUpdateNote] = (0, react.useState)("");
	const presetOptions = (0, react.useMemo)(() => [{
		value: "default",
		label: copy.presetDefault(presetRoster.defaultId)
	}, ...presetRoster.presets.map((x) => ({
		value: x.id,
		label: x.trust === "system" && copy.builtInPresetNames[x.id] || x.name || x.id
	}))], [presetRoster, copy]);
	const providerOptions = (0, react.useMemo)(() => [{
		value: "",
		label: copy.routeDefault
	}, ...providers.map((p) => ({
		value: p.id,
		label: p.name || p.id
	}))], [providers, copy]);
	const modelOptions = (0, react.useCallback)((providerId) => {
		const provider = providers.find((p) => p.id === providerId);
		return [{
			value: "",
			label: copy.routeDefault
		}, ...(provider?.models ?? []).map((m) => {
			const efforts = provider?.model_info?.[m]?.efforts ?? [];
			return {
				value: m,
				label: efforts.length === 0 ? m : `${m} · @${efforts.join("/")}`
			};
		})];
	}, [providers, copy]);
	const [notice, setNotice] = (0, react.useState)("");
	const configSaveQueue = (0, react.useRef)(Promise.resolve());
	const configEpoch = (0, react.useRef)(0);
	const noticeTimer = (0, react.useRef)(null);
	const [rowNote, setRowNote] = (0, react.useState)({});
	const [busy, setBusy] = (0, react.useState)(false);
	const [expandedJob, setExpandedJob] = (0, react.useState)(null);
	const [jobEvents, setJobEvents] = (0, react.useState)({});
	const jobCursor = (0, react.useRef)({});
	const jobLoading = (0, react.useRef)(/* @__PURE__ */ new Set());
	const terminalFetched = (0, react.useRef)({});
	const [provForm, setProvForm] = (0, react.useState)(null);
	const [savingProvider, setSavingProvider] = (0, react.useState)(false);
	const [modelAdd, setModelAdd] = (0, react.useState)(null);
	const [testResult, setTestResult] = (0, react.useState)(null);
	const TABS = [
		"workers",
		"history",
		"integrations",
		"config"
	];
	const [tab, setTab] = (0, react.useState)(() => {
		try {
			const saved = localStorage.getItem("dsh-adapter-tab-v2");
			return TABS.includes(saved ?? "") ? saved : "workers";
		} catch {
			return "workers";
		}
	});
	(0, react.useEffect)(() => {
		try {
			localStorage.setItem("dsh-adapter-tab-v2", tab);
		} catch {}
	}, [tab]);
	/**
	* The panel is served from disk on every load, but the hub's routes are
	* registered at instance boot — after an upgrade the new UI can call a route
	* the running instance does not have yet, which answers 404/405 with an empty
	* body. Report that as "restart DSH" instead of a JSON parse error.
	*/
	const readJson = (0, react.useCallback)(async (res, path) => {
		const text = await res.text();
		if (text === "") throw new Error(res.status === 404 || res.status === 405 ? `${copy.staleHub}（${path} → HTTP ${res.status}）` : copy.emptyResponse(path, res.status));
		try {
			return JSON.parse(text);
		} catch {
			throw new Error(copy.badJson(path, text.slice(0, 160)));
		}
	}, [copy]);
	/** Every request carries the active locale: the panel is the authority on it
	* (DSH's setting may be unset), and the hub localizes its own strings from it. */
	const withLang = (0, react.useCallback)((path) => `${API}${path}${path.includes("?") ? "&" : "?"}lang=${locale === "zh" ? "zh" : "en"}`, [locale]);
	const get = (0, react.useCallback)(async (path, signal) => readJson(await fetch(withLang(path), {
		cache: "no-store",
		signal
	}), path), [readJson, withLang]);
	const post = (0, react.useCallback)(async (path, body) => readJson(await fetch(withLang(path), {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({
			...body,
			lang: locale === "zh" ? "zh" : "en"
		})
	}), path), [
		readJson,
		withLang,
		locale
	]);
	(0, react.useEffect)(() => {
		writeGhosts(ghosts);
	}, [ghosts]);
	(0, react.useEffect)(() => {
		const close = () => setHoverTask(null);
		window.addEventListener("scroll", close, true);
		window.addEventListener("resize", close);
		return () => {
			window.removeEventListener("scroll", close, true);
			window.removeEventListener("resize", close);
		};
	}, []);
	const mergeJobs = (0, react.useCallback)((incoming) => {
		const fresh = Array.isArray(incoming) ? incoming : [];
		const ids = new Set((fresh ?? []).map((j) => j?.id).filter(Boolean));
		const keep = (id) => ids.has(id) || id === expandedJobRef.current || !!ghostsRef.current[id];
		setJobEvents((prev) => {
			const next = {};
			for (const [id, value] of Object.entries(prev)) if (keep(id)) next[id] = value;
			return Object.keys(next).length === Object.keys(prev).length ? prev : next;
		});
		for (const id of Object.keys(jobCursor.current)) if (!keep(id)) delete jobCursor.current[id];
		for (const id of Object.keys(terminalFetched.current)) if (!keep(id)) delete terminalFetched.current[id];
		for (const id of Object.keys(procProbeAt.current)) if (!keep(id)) delete procProbeAt.current[id];
		setProcProbe((prev) => {
			const next = {};
			for (const [id, value] of Object.entries(prev)) if (keep(id)) next[id] = value;
			return Object.keys(next).length === Object.keys(prev).length ? prev : next;
		});
		setKilling((prev) => {
			const next = {};
			for (const [id, value] of Object.entries(prev)) if (keep(id)) next[id] = value;
			return Object.keys(next).length === Object.keys(prev).length ? prev : next;
		});
		setHoverTask((h) => h && h.source === "jobs" && !ids.has(h.id) && !ghostsRef.current[h.id] ? null : h);
		setJobs(fresh);
		setJobsLoaded(true);
		setGhosts((g) => reconcileGhosts(fresh, g, Date.now()));
	}, []);
	const dismissGhost = (0, react.useCallback)((id) => {
		setGhosts((g) => {
			const n = { ...g };
			delete n[id];
			return n;
		});
	}, []);
	const probeOne = (0, react.useCallback)(async (id, pid) => {
		let alive = null;
		try {
			const res = await fetch(withLang(`/proc-alive?pid=${pid}`), { cache: "no-store" });
			const body = await res.json().catch(() => null);
			alive = res.ok && body?.ok !== false && typeof body?.alive === "boolean" ? body.alive : null;
		} catch {
			alive = null;
		}
		setProcProbe((s) => ({
			...s,
			[id]: {
				at: Date.now(),
				alive
			}
		}));
	}, [withLang]);
	(0, react.useEffect)(() => {
		ghostsRef.current = ghosts;
	}, [ghosts]);
	(0, react.useEffect)(() => {
		expandedJobRef.current = expandedJob;
	}, [expandedJob]);
	(0, react.useEffect)(() => {
		const run = () => {
			const targets = dueProcProbes(ghostsRef.current, procProbeAt.current, Date.now());
			for (const t of targets) procProbeAt.current[t.id] = Date.now();
			if (targets.length > 0) Promise.all(targets.map((t) => probeOne(t.id, t.pid)));
		};
		run();
		const timer = setInterval(run, 5e3);
		return () => clearInterval(timer);
	}, [probeOne]);
	const killGhostProc = (0, react.useCallback)(async (id) => {
		const g = ghosts[id];
		const p = g?.job ? ghostPidOf(g.job) : null;
		if (!p) return;
		setKilling((s) => ({
			...s,
			[id]: true
		}));
		try {
			const res = await fetch(withLang("/proc-kill"), {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({
					job_id: id,
					pid: p.pid,
					...p.pgid === null ? {} : { pgid: p.pgid },
					lang: locale === "zh" ? "zh" : "en"
				})
			});
			const body = await res.json().catch(() => null);
			if (res.ok && body?.ok !== false && typeof body?.signal === "string") {
				setNotice(body.alreadyGone ? copy.procKillAlreadyGone : copy.procKillDone);
				setProcProbe((s) => ({
					...s,
					[id]: {
						at: Date.now(),
						alive: false
					}
				}));
				probeOne(id, p.pid);
			} else {
				setNotice(String(body?.error ?? `HTTP ${res.status}`));
				setProcProbe((s) => ({
					...s,
					[id]: {
						at: Date.now(),
						alive: true
					}
				}));
			}
		} catch (e) {
			setNotice(String(e?.message ?? e));
		} finally {
			setKilling((s) => ({
				...s,
				[id]: false
			}));
		}
	}, [
		ghosts,
		withLang,
		probeOne,
		copy,
		locale
	]);
	const jobsPoll = (0, react.useMemo)(() => createJobPoll(async (signal) => {
		const j = await get(JOB_SUMMARY, signal);
		if (!j.ok) throw new Error(j.error ?? copy.emptyResponse("/jobs", j.status ?? 0));
		return boardSnapshot(j.jobs ?? [], ghostsRef.current, async (id) => (await get(`/jobs/${encodeURIComponent(id)}`, signal)).job);
	}, (rows) => {
		setJobsError("");
		mergeJobs(rows);
	}, (e) => setJobsError(e?.name === "AbortError" ? `/jobs · ${copy.statusTimeout}` : String(e?.message ?? e))), [
		get,
		copy,
		mergeJobs
	]);
	const refreshAll = (0, react.useCallback)(async () => {
		jobsPoll.refresh(true);
		try {
			const epoch = configEpoch.current;
			const [s, c, pr] = await Promise.all([
				get("/install/status"),
				get("/config"),
				get("/presets")
			]);
			const failure = !s.ok ? s : !c.ok ? c : !pr.ok ? pr : null;
			if (failure) setLoadError(String(failure.error ?? copy.emptyResponse("/config", failure.status ?? 0)));
			else setLoadError("");
			if (s.ok && epoch === configEpoch.current) setStatus(s.status);
			if (c.ok && epoch === configEpoch.current) {
				setConfig(c.config);
				const origin = window.location.origin;
				const hubUrl = String(c.config?.hub_url ?? "");
				const isLocalOrEmpty = hubUrl === "" || /^https?:\/\/(127\.0\.0\.1|localhost|\[::1\]):\d+$/.test(hubUrl);
				if (/^https?:\/\//.test(origin) && isLocalOrEmpty && hubUrl !== origin) {
					configEpoch.current++;
					post("/config", { hub_url: origin }).then((r) => {
						if (r.ok) {
							configEpoch.current++;
							setConfig(r.config);
						}
					}).catch(() => {});
				}
			}
			if (pr.ok && epoch === configEpoch.current) setPresetRoster({
				defaultId: pr.defaultId,
				presets: pr.presets ?? []
			});
			get("/providers").then((r) => {
				if (r.ok) setProviders(Array.isArray(r.providers) ? r.providers : []);
			}).catch(() => {});
			get("/update-status").then(setUpdateInfo).catch(() => setUpdateInfo({ ok: false }));
		} catch (e) {
			setLoadError(String(e?.message ?? e));
		}
	}, [
		get,
		post,
		jobsPoll,
		copy
	]);
	(0, react.useEffect)(() => {
		refreshAll();
		const timer = setInterval(() => {
			jobsPoll.refresh();
		}, 3e3);
		return () => {
			clearInterval(timer);
			jobsPoll.cancel();
		};
	}, [refreshAll, jobsPoll]);
	(0, react.useEffect)(() => {
		const refresh = () => {
			if (document.visibilityState === "visible") refreshAll();
		};
		window.addEventListener("focus", refresh);
		document.addEventListener("visibilitychange", refresh);
		return () => {
			window.removeEventListener("focus", refresh);
			document.removeEventListener("visibilitychange", refresh);
		};
	}, [refreshAll]);
	const act = (0, react.useCallback)(async (target, confirmName, noteKey = target) => {
		if (confirmName && !window.confirm(copy.confirmRestore(confirmName))) return;
		setBusy(true);
		setNotice(copy.working);
		setRowNote((m) => ({
			...m,
			[noteKey]: {
				kind: "working",
				text: copy.working
			}
		}));
		try {
			const r = await post("/install", { target });
			if (r.ok === false) throw new Error(r.error);
			setNotice(r.notice ?? (r.actions ?? []).join("；"));
			setRowNote((m) => ({
				...m,
				[noteKey]: {
					kind: "ok",
					text: r.notice ?? copy.doneAt((/* @__PURE__ */ new Date()).toLocaleTimeString())
				}
			}));
			const s = await get("/install/status");
			if (s.ok) setStatus(s.status);
		} catch (e) {
			setNotice(String(e?.message ?? e));
			setRowNote((m) => ({
				...m,
				[noteKey]: {
					kind: "error",
					text: String(e?.message ?? e)
				}
			}));
		} finally {
			setBusy(false);
		}
	}, [
		post,
		get,
		copy
	]);
	const applyPatch = (0, react.useCallback)((patch) => {
		configEpoch.current++;
		const save = configSaveQueue.current.then(() => persistConfigPatch(patch, {
			post,
			get,
			onConfig: (next) => {
				configEpoch.current++;
				setConfig(next);
			},
			onNotice: (message) => {
				if (noticeTimer.current) clearTimeout(noticeTimer.current);
				setNotice(message);
				if (message === copy.saved) noticeTimer.current = setTimeout(() => setNotice(""), 1500);
			},
			copy
		}));
		configSaveQueue.current = save;
		return save;
	}, [
		post,
		get,
		copy
	]);
	const runUpdate = (0, react.useCallback)(async () => {
		if (updating) return;
		setUpdating(true);
		try {
			setUpdateNote("");
			const r = await post("/update", {});
			if (r.ok) {
				if (r.updated !== false) setUpdateNote(copy.updateDone);
				get("/update-status").then((x) => setUpdateInfo(x)).catch(() => {});
			} else setUpdateNote(String(r.error ?? copy.updateFailed));
		} catch (e) {
			setUpdateNote(String(e?.message ?? e));
			get("/update-status").then((x) => setUpdateInfo(x)).catch(() => {});
		} finally {
			setUpdating(false);
		}
	}, [
		updating,
		post,
		get,
		copy
	]);
	const loadJobEvents = (0, react.useCallback)(async (id) => {
		if (jobLoading.current.has(id)) return false;
		jobLoading.current.add(id);
		try {
			const r = await get(`/jobs/${encodeURIComponent(id)}/events?after=${jobCursor.current[id] ?? 0}&wait=0`);
			if (!r.ok) return false;
			jobCursor.current[id] = r.cursor ?? jobCursor.current[id] ?? 0;
			setJobEvents((m) => ({
				...m,
				[id]: {
					items: [...m[id]?.items ?? [], ...r.events ?? []].slice(-200),
					status: r.status,
					stale: r.staleSeconds
				}
			}));
			return true;
		} catch {
			return false;
		} finally {
			jobLoading.current.delete(id);
		}
	}, [get]);
	const toggleJob = (0, react.useCallback)((id) => {
		setExpandedJob((current) => current === id ? null : id);
	}, []);
	(0, react.useEffect)(() => {
		if (!expandedJob) return;
		jobCursor.current[expandedJob] = 0;
		terminalFetched.current[expandedJob] = "";
		setJobEvents((m) => ({
			...m,
			[expandedJob]: { items: [] }
		}));
		loadJobEvents(expandedJob);
	}, [expandedJob, loadJobEvents]);
	const expandedJobStatus = expandedJob ? jobs.find((j) => j?.id === expandedJob)?.status ?? "" : "";
	(0, react.useEffect)(() => {
		if (!expandedJob) return;
		const job = jobs.find((j) => j?.id === expandedJob);
		const live = job?.status === "running" || job?.status === "needs_input";
		if (job && !live) {
			const key = job.status ?? "unknown";
			if (terminalFetched.current[expandedJob] !== key) {
				terminalFetched.current[expandedJob] = key;
				loadJobEvents(expandedJob).then((ok) => {
					if (!ok) terminalFetched.current[expandedJob] = "";
				});
			}
			return;
		}
		if (!job) return;
		const timer = setInterval(() => {
			loadJobEvents(expandedJob);
		}, 2e3);
		return () => clearInterval(timer);
	}, [
		expandedJob,
		expandedJobStatus,
		loadJobEvents
	]);
	/** Selects & checkboxes: apply immediately. */
	const field = (key, value) => {
		configEpoch.current++;
		setConfig((c) => ({
			...c,
			[key]: value
		}));
		applyPatch({ [key]: value });
	};
	const customProviders = config?.custom_providers ?? [];
	const userProviders = customProviders.filter((p) => !p.auto);
	const extraModels = config?.extra_models ?? {};
	const RESERVED_IDS = [
		"claude-code",
		"codex",
		"grok",
		"agy",
		"off",
		"custom",
		"default"
	];
	const provType = (p) => p.type ?? (p.vision_command || p.imagegen_command ? "cli" : "api");
	const canSee = (p) => provType(p) === "cli" ? !!p.vision_command : !!p.base_url && (p.models?.length ?? 0) > 0;
	const canDraw = (p) => provType(p) === "cli" ? !!p.imagegen_command : !!p.base_url && !!String(p.imagegen_model ?? "").trim();
	const visionProviderOptions = [
		{ value: "claude-code" },
		{ value: "codex" },
		{ value: "grok" },
		{ value: "agy" },
		...customProviders.filter(canSee).map((p) => ({
			value: p.id,
			label: p.name || p.id
		})),
		{ value: "off" }
	];
	const imagegenProviderOptions = [
		{ value: "codex" },
		{
			value: "agy",
			label: "agy (nano banana)"
		},
		{
			value: "grok",
			label: "grok (imagine)"
		},
		...customProviders.filter(canDraw).map((p) => ({
			value: p.id,
			label: p.name || p.id
		})),
		{ value: "off" }
	];
	const visionModelOptions = (() => {
		if (!config) return [];
		const p = config.vision_provider;
		const custom = customProviders.find((c) => c.id === p);
		const base = custom ? [{ value: "default" }, ...(custom.models ?? []).map((m) => ({ value: m }))] : dynModels[p] ?? (VISION_MODELS[p] ?? ["default"]).map((m) => ({ value: m }));
		const extras = (extraModels[p] ?? []).filter((m) => !base.some((o) => o.value === m)).map((m) => ({ value: m }));
		return [...base, ...extras];
	})();
	const commitModelAdd = async () => {
		const m = (modelAdd ?? "").trim();
		setModelAdd(null);
		if (m === "" || !config) return;
		const p = config.vision_provider;
		const latest = await get("/config").catch(() => null);
		const baseExtra = latest?.ok ? latest.config?.extra_models ?? {} : extraModels;
		const cur = baseExtra[p] ?? [];
		const nextExtra = {
			...baseExtra,
			[p]: cur.includes(m) ? cur : [...cur, m]
		};
		setConfig((c) => ({
			...c,
			extra_models: nextExtra,
			vision_model: m
		}));
		applyPatch({
			extra_models: nextExtra,
			vision_model: m
		});
	};
	const removeCurrentModel = async () => {
		if (!config) return;
		const p = config.vision_provider;
		const m = config.vision_model;
		const latest = await get("/config").catch(() => null);
		const baseExtra = latest?.ok ? latest.config?.extra_models ?? {} : extraModels;
		const nextExtra = {
			...baseExtra,
			[p]: (baseExtra[p] ?? []).filter((x) => x !== m)
		};
		const fallback = visionModelOptions.find((o) => o.value !== m)?.value ?? "default";
		setConfig((c) => ({
			...c,
			extra_models: nextExtra,
			vision_model: fallback
		}));
		applyPatch({
			extra_models: nextExtra,
			vision_model: fallback
		});
	};
	const saveProviderForm = async () => {
		if (!provForm || !config || savingProvider) return;
		setSavingProvider(true);
		try {
			const name = provForm.name.trim();
			if (name === "") {
				setNotice(copy.needName);
				return;
			}
			const models = provForm.models.split(/[,，\n]+/).map((s) => s.trim()).filter(Boolean);
			const vision_command = provForm.vision_command.trim();
			const imagegen_command = provForm.imagegen_command.trim();
			if (provForm.type === "cli") {
				if (vision_command === "" && imagegen_command === "") {
					setNotice(copy.needCmd);
					return;
				}
			} else {
				if (provForm.base_url.trim() === "") {
					setNotice(copy.needBaseUrl);
					return;
				}
				if (models.length === 0) {
					setNotice(copy.needModels);
					return;
				}
			}
			let id = provForm.originalId;
			if (!id) {
				const base = name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "") || "provider";
				id = base;
				let n = 2;
				while (RESERVED_IDS.includes(id) || customProviders.some((p) => p.id === id)) id = `${base}-${n++}`;
			}
			const entry = provForm.type === "api" ? {
				id,
				name,
				type: "api",
				models,
				base_url: provForm.base_url.trim(),
				api_key: provForm.api_key,
				imagegen_model: provForm.imagegen_model.trim()
			} : {
				id,
				name,
				type: "cli",
				models,
				vision_command,
				imagegen_command
			};
			const latest = await get("/config").catch(() => null);
			const base = latest?.ok ? (latest.config?.custom_providers ?? []).filter((p) => !p.auto) : userProviders;
			if (!provForm.originalId) {
				let candidate = id;
				let n = 2;
				while (base.some((p) => p.id === candidate)) candidate = `${id}-${n++}`;
				entry.id = candidate;
			}
			const next = provForm.originalId ? base.map((p) => p.id === provForm.originalId ? entry : p) : [...base, entry];
			field("custom_providers", next);
			setProvForm(null);
		} finally {
			setSavingProvider(false);
		}
	};
	const runProviderTest = (key, entry) => {
		setTestResult({
			key,
			busy: true
		});
		post("/provider-test", entry).then((r) => setTestResult(r.ok ? {
			key,
			busy: false,
			ok: r.result.ok,
			steps: r.result.steps
		} : {
			key,
			busy: false,
			ok: false,
			error: r.error
		})).catch((e) => setTestResult({
			key,
			busy: false,
			ok: false,
			error: String(e?.message ?? e)
		}));
	};
	/** Shared renderer for a test outcome under the button that triggered it. */
	const testReport = (key) => {
		if (!testResult || testResult.key !== key) return null;
		if (testResult.busy) return /* @__PURE__ */ (0, react_jsx_runtime.jsx)("div", {
			style: {
				fontSize: 11.5,
				opacity: .6
			},
			children: copy.testing
		});
		return /* @__PURE__ */ (0, react_jsx_runtime.jsxs)("div", {
			style: {
				fontSize: 11.5,
				display: "flex",
				flexDirection: "column",
				gap: 2
			},
			children: [
				/* @__PURE__ */ (0, react_jsx_runtime.jsx)("span", {
					style: { color: testResult.ok ? "#3fb950" : "#f85149" },
					children: testResult.ok ? `✓ ${copy.testPass}` : `✗ ${copy.testFail}`
				}),
				testResult.error && /* @__PURE__ */ (0, react_jsx_runtime.jsx)("span", {
					style: {
						opacity: .7,
						wordBreak: "break-all"
					},
					children: testResult.error
				}),
				(testResult.steps ?? []).map((st, i) => /* @__PURE__ */ (0, react_jsx_runtime.jsxs)("span", {
					style: {
						opacity: .7,
						wordBreak: "break-all"
					},
					children: [
						/* @__PURE__ */ (0, react_jsx_runtime.jsx)("span", {
							style: { color: st.ok ? "#3fb950" : "#f85149" },
							children: st.ok ? "✓" : "✗"
						}),
						" ",
						st.name,
						": ",
						st.detail
					]
				}, i))
			]
		});
	};
	const deleteProvider = async (id) => {
		if (!config) return;
		const latest = await get("/config").catch(() => null);
		const patch = { custom_providers: (latest?.ok ? (latest.config?.custom_providers ?? []).filter((p) => !p.auto) : userProviders).filter((p) => p.id !== id) };
		if (config.vision_provider === id) {
			patch.vision_provider = "claude-code";
			patch.vision_model = "haiku";
		}
		if (config.imagegen_provider === id) patch.imagegen_provider = "codex";
		setConfig((c) => ({
			...c,
			...patch
		}));
		applyPatch(patch);
	};
	/** Card: title + one-line description header, then its fields. */
	const block = (text, fields, gridded = true) => /* @__PURE__ */ (0, react_jsx_runtime.jsxs)("div", {
		style: S.block,
		children: [/* @__PURE__ */ (0, react_jsx_runtime.jsxs)("div", { children: [/* @__PURE__ */ (0, react_jsx_runtime.jsx)("div", {
			style: S.settingTitle,
			children: text.t
		}), /* @__PURE__ */ (0, react_jsx_runtime.jsx)("div", {
			style: S.settingDesc,
			children: text.d
		})] }), gridded ? /* @__PURE__ */ (0, react_jsx_runtime.jsx)("div", {
			style: S.blockGrid,
			children: fields
		}) : fields]
	});
	const integrationRow = (name, installed, detected, extra, installTarget, uninstallTarget, tips) => {
		const unknown = installed === null || detected === null;
		const dotColor = unknown ? "rgba(128,128,128,0.45)" : installed ? "#3fb950" : detected ? "#d29922" : "rgba(128,128,128,0.45)";
		const chipStyle = installed ? S.chip(true) : detected ? {
			...S.chip(false),
			color: "#d29922",
			borderColor: "rgba(210,153,34,0.5)",
			opacity: 1
		} : S.chip(false);
		return /* @__PURE__ */ (0, react_jsx_runtime.jsxs)("div", {
			style: {
				...S.card,
				transition: "background 120ms ease",
				borderRadius: 8
			},
			onMouseEnter: (e) => {
				e.currentTarget.style.background = "rgba(128,128,128,0.06)";
			},
			onMouseLeave: (e) => {
				e.currentTarget.style.background = "transparent";
			},
			children: [
				/* @__PURE__ */ (0, react_jsx_runtime.jsxs)("span", {
					style: {
						display: "flex",
						alignItems: "center",
						gap: 7,
						fontWeight: 600,
						fontSize: 13,
						minWidth: 92
					},
					children: [/* @__PURE__ */ (0, react_jsx_runtime.jsx)("span", {
						"aria-hidden": "true",
						title: installed ? copy.installed : detected ? copy.hostDetected : copy.hostMissing,
						style: {
							width: 7,
							height: 7,
							borderRadius: "50%",
							flexShrink: 0,
							background: dotColor,
							boxShadow: installed ? "0 0 0 2px rgba(63,185,80,0.18)" : "none"
						}
					}), name]
				}),
				/* @__PURE__ */ (0, react_jsx_runtime.jsx)("span", {
					style: chipStyle,
					title: installed ? copy.installed : detected ? copy.hostDetected : copy.hostMissing,
					children: unknown ? `… ${copy.loading}` : installed ? `● ${copy.installed}` : detected ? `● ${copy.hostDetected}` : `○ ${copy.hostMissing}`
				}),
				!installed && detected && /* @__PURE__ */ (0, react_jsx_runtime.jsx)("span", {
					style: S.chip(false),
					children: copy.notIntegrated
				}),
				extra,
				/* @__PURE__ */ (0, react_jsx_runtime.jsx)("span", { style: { flex: 1 } }),
				!unknown && !installed && /* @__PURE__ */ (0, react_jsx_runtime.jsx)("button", {
					style: S.btn,
					title: tips.install,
					disabled: busy,
					onClick: () => {
						act(installTarget);
					},
					children: copy.install
				}),
				!unknown && installed && /* @__PURE__ */ (0, react_jsx_runtime.jsx)("button", {
					style: S.btn,
					title: tips.update,
					disabled: busy,
					onClick: () => {
						act(installTarget);
					},
					children: rowNote[installTarget]?.kind === "working" ? copy.working : copy.update
				}),
				installed && /* @__PURE__ */ (0, react_jsx_runtime.jsx)("button", {
					style: {
						...S.btn,
						opacity: .75
					},
					title: tips.restore,
					disabled: busy,
					onClick: () => {
						act(uninstallTarget, name, installTarget);
					},
					children: copy.restore
				}),
				rowNote[installTarget] && /* @__PURE__ */ (0, react_jsx_runtime.jsx)("span", {
					style: {
						fontSize: 11.5,
						maxWidth: 260,
						minWidth: 0,
						overflow: "hidden",
						textOverflow: "ellipsis",
						whiteSpace: "normal",
						overflowWrap: "anywhere",
						opacity: rowNote[installTarget].kind === "working" ? .6 : .85,
						color: rowNote[installTarget].kind === "error" ? "#e5484d" : void 0
					},
					title: rowNote[installTarget].text,
					children: rowNote[installTarget].text
				})
			]
		});
	};
	/** Clickable section header that toggles its section's collapsed state. */
	const rows = jobsLoaded ? displayJobs(jobs, ghosts) : [];
	const groups = groupJobs(rows);
	const locks = workspaceLocks(rows);
	/** One job row: status (with orphan/stall labeling), progress, tokens and a
	* single-line task cell (WPC13). */
	const renderJobRow = (job) => {
		const ghostRow = !!ghosts[job.id] && !jobs.some((l) => l?.id === job.id);
		const info = statusInfoOf(job, copy);
		const pb = procBadgeOf(job, procProbe[job.id]);
		const expanded = expandedJob === job.id;
		const ev = jobEvents[job.id];
		return /* @__PURE__ */ (0, react_jsx_runtime.jsxs)(react.Fragment, { children: [/* @__PURE__ */ (0, react_jsx_runtime.jsxs)("tr", {
			onClick: () => toggleJob(job.id),
			title: copy.eventsHint,
			role: "button",
			tabIndex: 0,
			"aria-expanded": expanded,
			onKeyDown: (e) => {
				if (e.key === "Enter" || e.key === " ") {
					e.preventDefault();
					toggleJob(job.id);
				}
			},
			style: {
				cursor: "pointer",
				...job.status === "orphaned" ? { background: "rgba(240,136,62,0.05)" } : {}
			},
			children: [
				/* @__PURE__ */ (0, react_jsx_runtime.jsx)("td", {
					title: job.task || void 0,
					style: {
						...S.cell,
						position: "relative"
					},
					onMouseEnter: (e) => {
						const rect = e.currentTarget.getBoundingClientRect();
						setHoverTask({
							id: job.id,
							text: job.task,
							source: ghostRow ? "ghost" : "jobs",
							right: Math.max(8, window.innerWidth - Math.max(428, rect.right)),
							top: rect.bottom + 4,
							bottom: window.innerHeight - rect.top + 4,
							flip: rect.top < 240
						});
					},
					onMouseLeave: () => setHoverTask(null),
					children: /* @__PURE__ */ (0, react_jsx_runtime.jsxs)("div", {
						style: {
							display: "flex",
							alignItems: "center",
							gap: 6,
							minWidth: 0
						},
						children: [/* @__PURE__ */ (0, react_jsx_runtime.jsxs)("div", {
							style: {
								flex: 1,
								minWidth: 0,
								whiteSpace: "nowrap",
								overflow: "hidden",
								textOverflow: "ellipsis",
								lineHeight: 1.45,
								fontSize: 12.5
							},
							children: [
								job.title || job.task,
								jobMetaChips(job, locale).map((c) => /* @__PURE__ */ (0, react_jsx_runtime.jsxs)("span", {
									style: {
										marginLeft: 6,
										fontSize: 10.5,
										opacity: .6
									},
									children: [" ", c]
								}, c)),
								isQueued(job) && /* @__PURE__ */ (0, react_jsx_runtime.jsx)("div", {
									style: {
										...S.muted,
										whiteSpace: "normal"
									},
									children: copy.queueWait(job.waiting_for)
								}),
								!ghostRow && job.project && /* @__PURE__ */ (0, react_jsx_runtime.jsx)("div", {
									style: S.truncate,
									children: /* @__PURE__ */ (0, react_jsx_runtime.jsx)(ProjectAttachment, {
										job,
										copy,
										post,
										onUpdated: (updated) => {
											setJobs((old) => old.map((j) => j.sessionId === job.sessionId ? {
												...j,
												project: updated.project
											} : j));
										}
									})
								}),
								job.status === "needs_input" && /* @__PURE__ */ (0, react_jsx_runtime.jsx)("div", {
									style: {
										whiteSpace: "normal",
										color: "#d29922",
										marginTop: 4
									},
									children: (job.questions ?? []).map((q) => q.question).join(" · ")
								})
							]
						}), pb && /* @__PURE__ */ (0, react_jsx_runtime.jsxs)(react_jsx_runtime.Fragment, { children: [/* @__PURE__ */ (0, react_jsx_runtime.jsx)("span", {
							title: copy.procAliveBadgeTip(pb.pid),
							style: {
								flexShrink: 0,
								fontSize: 11,
								color: "#f0883e",
								whiteSpace: "nowrap",
								padding: "0 7px",
								borderRadius: 99,
								border: "1px solid rgba(240,136,62,0.55)"
							},
							children: copy.procAliveBadge
						}), /* @__PURE__ */ (0, react_jsx_runtime.jsx)("button", {
							type: "button",
							disabled: !!killing[job.id],
							title: copy.procKillTip(pb.pid),
							style: {
								flexShrink: 0,
								fontSize: 11,
								padding: "0 8px",
								borderRadius: 99,
								border: "1px solid rgba(240,136,62,0.65)",
								background: "transparent",
								color: "#f0883e",
								cursor: "pointer",
								whiteSpace: "nowrap"
							},
							onClick: (e) => {
								e.stopPropagation();
								killGhostProc(job.id);
							},
							onKeyDown: (e) => e.stopPropagation(),
							children: killing[job.id] ? copy.procKilling : copy.procKill
						})] })]
					})
				}),
				/* @__PURE__ */ (0, react_jsx_runtime.jsx)("td", {
					style: {
						...S.tight,
						minWidth: 82
					},
					children: /* @__PURE__ */ (0, react_jsx_runtime.jsxs)("div", {
						style: {
							display: "flex",
							alignItems: "center",
							gap: 4
						},
						title: job.currentTool ? `${info.title} · ${job.currentTool}` : info.title,
						children: [
							/* @__PURE__ */ (0, react_jsx_runtime.jsx)("span", {
								style: {
									color: info.color,
									cursor: "default"
								},
								children: "●"
							}),
							/* @__PURE__ */ (0, react_jsx_runtime.jsx)("span", {
								style: {
									fontSize: 11,
									color: info.color,
									whiteSpace: "nowrap"
								},
								children: info.label
							}),
							isExecuting(job) && (job.staleSeconds ?? 0) >= 120 && /* @__PURE__ */ (0, react_jsx_runtime.jsx)("span", {
								title: copy.quietTip(job.currentTool ?? ""),
								style: {
									fontSize: 10.5,
									color: "#f0883e",
									whiteSpace: "nowrap"
								},
								children: copy.quiet(formatElapsed(job.staleSeconds))
							}),
							ghostRow && /* @__PURE__ */ (0, react_jsx_runtime.jsx)("button", {
								type: "button",
								title: copy.orphanDismiss,
								"aria-label": copy.orphanDismiss,
								style: {
									border: "none",
									background: "transparent",
									color: "inherit",
									cursor: "pointer",
									fontSize: 12,
									padding: 0,
									opacity: .55,
									lineHeight: 1
								},
								onClick: (e) => {
									e.stopPropagation();
									dismissGhost(job.id);
								},
								onKeyDown: (e) => e.stopPropagation(),
								children: "×"
							})
						]
					})
				}),
				(() => {
					const t = elapsedOf(job);
					if (isQueued(job)) return /* @__PURE__ */ (0, react_jsx_runtime.jsx)("td", {
						style: {
							...S.tight,
							...S.mono
						},
						title: copy.queueWait(job.waiting_for),
						children: t
					});
					return /* @__PURE__ */ (0, react_jsx_runtime.jsxs)("td", {
						style: {
							...S.tight,
							...S.mono
						},
						title: copy.progressTip(t, job.turn, job.step, job.toolCalls ?? "-"),
						children: [
							t,
							" ",
							job.turn,
							".",
							job.step,
							" ",
							job.toolCalls ?? "-",
							"t",
							job.status === "orphaned" && /* @__PURE__ */ (0, react_jsx_runtime.jsx)("span", {
								title: copy.elapsedFrozenTip,
								style: {
									opacity: .6,
									fontSize: 10.5
								},
								children: " ⏸"
							})
						]
					});
				})(),
				/* @__PURE__ */ (0, react_jsx_runtime.jsx)("td", {
					style: {
						...S.tight,
						...S.mono
					},
					children: job.tokens ? `${ktok(job.tokens.input)}/${ktok(job.tokens.output)}` : "-"
				}),
				/* @__PURE__ */ (0, react_jsx_runtime.jsx)("td", {
					style: {
						...S.tight,
						...S.mono
					},
					title: job.origin ? `${job.id} · ${job.origin}` : job.id,
					children: String(job.id).replace(/-[a-z0-9]+$/, "")
				}),
				/* @__PURE__ */ (0, react_jsx_runtime.jsx)("td", {
					style: S.tight,
					children: /* @__PURE__ */ (0, react_jsx_runtime.jsx)("span", {
						style: S.chip(job.source === "claude-code" || job.source === "codex"),
						children: sourceLabel(job.source)
					})
				}),
				/* @__PURE__ */ (0, react_jsx_runtime.jsxs)("td", {
					style: S.tight,
					title: job.profile ? `profile: ${job.profile} · backend: ${job.backend}` : void 0,
					children: [
						job.tier,
						"/",
						job.effort
					]
				})
			]
		}), expanded && /* @__PURE__ */ (0, react_jsx_runtime.jsx)("tr", { children: /* @__PURE__ */ (0, react_jsx_runtime.jsxs)("td", {
			colSpan: 7,
			style: {
				...S.tight,
				background: "rgba(128,128,128,0.045)",
				padding: "8px 10px"
			},
			children: [
				job.title && /* @__PURE__ */ (0, react_jsx_runtime.jsx)("div", {
					style: {
						whiteSpace: "pre-wrap",
						overflowWrap: "anywhere",
						marginBottom: 6
					},
					children: job.task
				}),
				job.error && /* @__PURE__ */ (0, react_jsx_runtime.jsx)("div", {
					style: {
						whiteSpace: "pre-wrap",
						overflowWrap: "anywhere",
						marginBottom: 6,
						color: "#e5484d"
					},
					children: job.error
				}),
				(job.role === "reviewer" || job.worktree || job.budget || job.changed_files || job.messages && (job.messages.delivered || job.messages.pending || job.messages.refused)) && /* @__PURE__ */ (0, react_jsx_runtime.jsxs)("div", {
					style: {
						display: "flex",
						flexWrap: "wrap",
						gap: 6,
						marginBottom: 6,
						fontSize: 11.5
					},
					children: [
						job.role === "reviewer" && /* @__PURE__ */ (0, react_jsx_runtime.jsxs)("span", {
							style: S.chip(true),
							children: [copy.metaRole, ": reviewer"]
						}),
						job.worktree?.branch && /* @__PURE__ */ (0, react_jsx_runtime.jsxs)("span", {
							style: S.chip(true),
							title: job.worktree.path,
							children: [
								copy.metaWorktree,
								": ",
								job.worktree.branch
							]
						}),
						job.budget && budgetSummary(job.budget) && /* @__PURE__ */ (0, react_jsx_runtime.jsxs)("span", {
							style: S.chip(false),
							children: [
								copy.metaBudget,
								": ",
								budgetSummary(job.budget)
							]
						}),
						job.changed_files?.files?.length ? /* @__PURE__ */ (0, react_jsx_runtime.jsxs)("span", {
							style: S.chip(false),
							children: [
								copy.metaChanged,
								": ",
								job.changed_files.files.length
							]
						}) : null,
						messageLedgerSummary(job) && /* @__PURE__ */ (0, react_jsx_runtime.jsxs)("span", {
							style: S.chip(false),
							children: [
								copy.metaMessages,
								": ",
								messageLedgerSummary(job)
							]
						})
					]
				}),
				/* @__PURE__ */ (0, react_jsx_runtime.jsx)("div", {
					style: {
						fontSize: 11.5,
						opacity: .75,
						marginBottom: 6
					},
					children: isQueued(job) ? copy.queueWait(job.waiting_for) : `${copy.eventsTitle} · ${copy.eventsMeta(job)}`
				}),
				!String(job.id).startsWith("hub-") ? /* @__PURE__ */ (0, react_jsx_runtime.jsx)("div", {
					style: {
						fontSize: 11.5,
						opacity: .6
					},
					children: copy.eventsOnlyHub
				}) : (ev?.items?.length ?? 0) === 0 ? /* @__PURE__ */ (0, react_jsx_runtime.jsx)("div", {
					style: {
						fontSize: 11.5,
						opacity: .6
					},
					children: copy.eventsEmpty
				}) : /* @__PURE__ */ (0, react_jsx_runtime.jsx)("div", {
					style: {
						display: "flex",
						flexDirection: "column",
						gap: 2,
						maxHeight: 260,
						overflowY: "auto"
					},
					children: ev.items.map((e) => {
						const label = e.kind === "tool" ? copy.eventTool : e.kind === "tool-result" ? copy.eventResult : e.kind === "text" ? copy.eventText : e.kind === "step" ? copy.eventStep : e.kind === "turn-end" ? copy.eventEnd : e.kind === "approval" ? copy.eventApproval : e.kind === "approval-result" ? copy.eventApproval : e.kind;
						const color = e.kind === "tool" ? "#4c8dff" : e.kind === "tool-result" ? e.ok === false ? "#e5484d" : "#3fb950" : e.kind === "approval" || e.kind === "approval-result" ? "#f0883e" : void 0;
						const body = e.kind === "step" ? `${e.turn ?? "?"}.${e.step ?? "?"}` : e.kind === "tool" ? `${e.tool}${e.detail ? " " + e.detail : ""}` : e.kind === "tool-result" ? `${e.tool ?? ""}${e.detail ? " " + e.detail : ""}` : e.kind === "text" ? e.text : e.kind === "turn-end" ? e.reason ?? "" : "";
						return /* @__PURE__ */ (0, react_jsx_runtime.jsxs)("div", {
							style: {
								display: "flex",
								gap: 8,
								fontSize: 11.5,
								lineHeight: 1.55
							},
							children: [
								/* @__PURE__ */ (0, react_jsx_runtime.jsx)("span", {
									style: {
										opacity: .5,
										flexShrink: 0,
										fontVariantNumeric: "tabular-nums"
									},
									children: e.at ? new Date(e.at).toLocaleTimeString() : ""
								}),
								/* @__PURE__ */ (0, react_jsx_runtime.jsx)("span", {
									style: {
										minWidth: 42,
										flexShrink: 0,
										color
									},
									children: label
								}),
								/* @__PURE__ */ (0, react_jsx_runtime.jsx)("span", {
									style: {
										flex: 1,
										minWidth: 0,
										whiteSpace: "pre-wrap",
										wordBreak: "break-word",
										opacity: .9
									},
									children: body
								})
							]
						}, e.seq);
					})
				})
			]
		}) })] }, job.id);
	};
	const runningJobs = jobs.filter(isExecuting).length;
	const queuedJobs = jobs.filter(isQueued).length;
	const versionState = updateState(updateInfo);
	const desktopAvailable = canNotifyDesktop() && config?.notify_jobs !== false;
	return /* @__PURE__ */ (0, react_jsx_runtime.jsxs)("div", {
		style: {
			display: "flex",
			flexDirection: "column",
			gap: 8,
			fontSize: 13,
			lineHeight: 1.55,
			width: "100%",
			minWidth: 0,
			maxWidth: 1e3,
			margin: "0 auto"
		},
		children: [
			/* @__PURE__ */ (0, react_jsx_runtime.jsx)("div", {
				style: {
					fontSize: 21,
					fontWeight: 600,
					marginBottom: -2
				},
				children: copy.title
			}),
			/* @__PURE__ */ (0, react_jsx_runtime.jsx)("div", {
				style: { opacity: .75 },
				children: copy.intro
			}),
			/* @__PURE__ */ (0, react_jsx_runtime.jsx)("div", {
				role: "tablist",
				"aria-label": copy.title,
				onKeyDown: (e) => {
					if (e.key !== "ArrowRight" && e.key !== "ArrowLeft") return;
					e.preventDefault();
					const index = TABS.indexOf(tab);
					const step = e.key === "ArrowRight" ? 1 : TABS.length - 1;
					setTab(TABS[(index + step) % TABS.length]);
				},
				style: {
					position: "sticky",
					top: 0,
					zIndex: 6,
					display: "flex",
					flexWrap: "wrap",
					gap: 4,
					marginTop: 4,
					marginBottom: 2,
					padding: 4,
					background: "Canvas",
					border: "1px solid rgba(128,128,128,0.18)",
					borderRadius: 10,
					boxShadow: "0 2px 8px rgba(0,0,0,0.04)"
				},
				children: [
					["workers", copy.workerStatus],
					["history", copy.history],
					["integrations", copy.integrations],
					["config", copy.globalConfig]
				].map(([key, label]) => {
					const active = tab === key;
					return /* @__PURE__ */ (0, react_jsx_runtime.jsxs)("button", {
						type: "button",
						role: "tab",
						"aria-selected": active,
						tabIndex: active ? 0 : -1,
						onClick: () => setTab(key),
						onMouseEnter: (e) => {
							if (!active) e.currentTarget.style.background = "rgba(128,128,128,0.10)";
						},
						onMouseLeave: (e) => {
							e.currentTarget.style.background = active ? "rgba(76,141,255,0.14)" : "transparent";
						},
						style: {
							display: "inline-flex",
							alignItems: "center",
							minWidth: 0,
							padding: "5px 12px",
							fontSize: 12.5,
							border: "none",
							background: active ? "rgba(76,141,255,0.14)" : "transparent",
							cursor: "pointer",
							borderRadius: 8,
							color: active ? "#4c8dff" : "inherit",
							fontWeight: active ? 600 : 500,
							opacity: active ? 1 : .7,
							boxShadow: active ? "inset 0 0 0 1px rgba(76,141,255,0.30)" : "none",
							transition: "color 120ms ease, background 120ms ease, opacity 120ms ease"
						},
						children: [label, key === "workers" && runningJobs > 0 && /* @__PURE__ */ (0, react_jsx_runtime.jsx)("span", {
							"aria-label": String(runningJobs),
							style: {
								marginLeft: 6,
								minWidth: 16,
								height: 16,
								padding: "0 4px",
								borderRadius: 99,
								background: "#4c8dff",
								color: "#fff",
								fontSize: 10.5,
								lineHeight: "16px",
								textAlign: "center",
								fontWeight: 600
							},
							children: runningJobs
						})]
					}, key);
				})
			}),
			/* @__PURE__ */ (0, react_jsx_runtime.jsx)(JobNotices, {
				jobs: jobsLoaded ? jobs : null,
				enabled: !!config && config.notify_jobs !== false,
				desktop: desktopNotices,
				copy
			}),
			(jobsError || loadError) && /* @__PURE__ */ (0, react_jsx_runtime.jsxs)("div", {
				style: {
					padding: 10,
					border: "1px solid rgba(248,81,73,0.35)",
					borderRadius: 8,
					fontSize: 12,
					color: "#f85149"
				},
				children: [jobsError || loadError, /* @__PURE__ */ (0, react_jsx_runtime.jsx)("button", {
					type: "button",
					style: {
						...S.btn,
						marginLeft: 8,
						padding: "2px 8px"
					},
					onClick: () => {
						setLoadError("");
						setJobsError("");
						refreshAll();
					},
					children: copy.historyRefresh
				})]
			}),
			tab === "integrations" && /* @__PURE__ */ (0, react_jsx_runtime.jsxs)("div", {
				style: {
					display: "flex",
					flexDirection: "column",
					gap: 8
				},
				children: [
					integrationRow("Claude Code", status ? !!status.claude?.installed : null, status ? !!status.claude?.detected : null, status?.claude?.installed ? /* @__PURE__ */ (0, react_jsx_runtime.jsx)("span", {
						style: S.chip(!!status?.claude?.hud),
						children: copy.hud
					}) : null, "claude", "claude-uninstall", copy.tips.claude),
					integrationRow("Codex", status ? !!status.codex?.installed : null, status ? !!status.codex?.detected : null, null, "codex", "codex-uninstall", copy.tips.codex),
					integrationRow("Antigravity", status ? !!status.agy?.installed : null, status ? !!status.agy?.detected : null, null, "agy", "agy-uninstall", copy.tips.agy),
					integrationRow("Grok", status ? !!status.grok?.installed : null, status ? !!status.grok?.detected : null, null, "grok", "grok-uninstall", copy.tips.grok),
					/* @__PURE__ */ (0, react_jsx_runtime.jsxs)("label", {
						style: {
							display: "flex",
							alignItems: "center",
							gap: 6,
							fontSize: 12,
							paddingLeft: 2,
							opacity: config ? 1 : .5
						},
						title: copy.globalMcpHint,
						children: [/* @__PURE__ */ (0, react_jsx_runtime.jsx)("input", {
							type: "checkbox",
							checked: config?.codex_global_mcp !== false,
							disabled: busy || !config,
							onChange: (e) => {
								const on = e.target.checked;
								setConfig((c) => ({
									...c,
									codex_global_mcp: on
								}));
								applyPatch({ codex_global_mcp: on }).then((saved) => {
									if (saved && status?.codex?.installed) act("codex");
								});
							}
						}), /* @__PURE__ */ (0, react_jsx_runtime.jsx)("span", { children: copy.globalMcp })]
					})
				]
			}),
			tab === "config" && /* @__PURE__ */ (0, react_jsx_runtime.jsxs)(react_jsx_runtime.Fragment, { children: [
				updateInfo && /* @__PURE__ */ (0, react_jsx_runtime.jsxs)("div", {
					style: {
						display: "flex",
						alignItems: "center",
						gap: 6,
						fontSize: 12.5,
						flexWrap: "wrap"
					},
					children: [
						/* @__PURE__ */ (0, react_jsx_runtime.jsxs)("span", {
							style: { opacity: .75 },
							children: [
								copy.updateCurrent,
								" · ",
								/* @__PURE__ */ (0, react_jsx_runtime.jsx)("code", { children: updateInfo.current || copy.unknown })
							]
						}),
						/* @__PURE__ */ (0, react_jsx_runtime.jsx)("span", {
							style: { opacity: .45 },
							children: "·"
						}),
						versionState === "failed" ? /* @__PURE__ */ (0, react_jsx_runtime.jsx)("span", {
							style: { opacity: .55 },
							children: copy.updateFailed
						}) : versionState === "available" ? /* @__PURE__ */ (0, react_jsx_runtime.jsx)("button", {
							type: "button",
							style: {
								...S.btn,
								padding: "2px 10px"
							},
							disabled: updating,
							onClick: () => {
								runUpdate();
							},
							children: updating ? copy.updateBusy : `${copy.update} · ${updateInfo.latest}`
						}) : /* @__PURE__ */ (0, react_jsx_runtime.jsx)("span", {
							style: { opacity: .65 },
							children: versionState === "current" ? copy.updateNone : versionState === "ahead" ? copy.updateAhead : copy.updateUnknown
						}),
						updateNote !== "" && /* @__PURE__ */ (0, react_jsx_runtime.jsx)("span", {
							style: {
								fontSize: 11.5,
								opacity: .7
							},
							children: updateNote
						})
					]
				}),
				/* @__PURE__ */ (0, react_jsx_runtime.jsx)(DoctorPanel, {
					get,
					copy,
					onVersions: setUpdateInfo
				}),
				config && /* @__PURE__ */ (0, react_jsx_runtime.jsxs)(react_jsx_runtime.Fragment, { children: [
					/* @__PURE__ */ (0, react_jsx_runtime.jsx)("div", {
						style: S.group,
						children: copy.groupDispatch
					}),
					block(copy.cardProject, /* @__PURE__ */ (0, react_jsx_runtime.jsxs)(react_jsx_runtime.Fragment, { children: [/* @__PURE__ */ (0, react_jsx_runtime.jsx)("div", {
						role: "radiogroup",
						"aria-label": copy.cardProject.t,
						style: {
							display: "flex",
							flexWrap: "wrap",
							gap: "8px 20px"
						},
						children: ["single", "per-cwd"].map((mode) => /* @__PURE__ */ (0, react_jsx_runtime.jsxs)("label", {
							style: {
								display: "flex",
								alignItems: "center",
								gap: 6,
								fontSize: 12.5
							},
							children: [/* @__PURE__ */ (0, react_jsx_runtime.jsx)("input", {
								type: "radio",
								name: "dsh-adapter-project-mode",
								checked: (config.project_mode ?? "single") === mode,
								onChange: () => field("project_mode", mode)
							}), mode === "single" ? copy.projectSingle : copy.projectPerCwd]
						}, mode))
					}), config.project_mode !== "per-cwd" && /* @__PURE__ */ (0, react_jsx_runtime.jsxs)(react_jsx_runtime.Fragment, { children: [/* @__PURE__ */ (0, react_jsx_runtime.jsx)("div", {
						style: S.blockGrid,
						children: ["project_name", "project_path"].map((key) => {
							const fallback = key === "project_name" ? "Codex Tasks" : "";
							const saved = config[key] ?? fallback;
							return /* @__PURE__ */ (0, react_jsx_runtime.jsxs)("label", {
								style: {
									...S.field,
									minWidth: 0
								},
								children: [/* @__PURE__ */ (0, react_jsx_runtime.jsx)("span", {
									style: S.fieldLabel,
									children: key === "project_name" ? copy.projectName : copy.projectPath
								}), /* @__PURE__ */ (0, react_jsx_runtime.jsx)("input", {
									style: {
										...S.input,
										minWidth: 0
									},
									value: projectDraft?.key === key ? projectDraft.value : saved,
									placeholder: fallback,
									spellCheck: false,
									onChange: (e) => setProjectDraft({
										key,
										value: e.target.value
									}),
									onBlur: (e) => {
										const value = e.currentTarget.value.trim() || fallback;
										setProjectDraft(null);
										if (value !== saved) field(key, value);
									},
									onKeyDown: (e) => {
										if (e.key === "Enter" && !e.nativeEvent.isComposing) e.currentTarget.blur();
									}
								})]
							}, key);
						})
					}), /* @__PURE__ */ (0, react_jsx_runtime.jsx)("div", {
						style: S.settingDesc,
						children: copy.projectPathHint
					})] })] }), false),
					block(copy.cardDispatch, /* @__PURE__ */ (0, react_jsx_runtime.jsxs)(react_jsx_runtime.Fragment, { children: [
						/* @__PURE__ */ (0, react_jsx_runtime.jsxs)("label", {
							style: S.field,
							children: [/* @__PURE__ */ (0, react_jsx_runtime.jsx)("span", {
								style: S.fieldLabel,
								children: copy.tier
							}), /* @__PURE__ */ (0, react_jsx_runtime.jsx)(CustomSelect, {
								value: config.default_tier,
								onChange: (v) => field("default_tier", v),
								options: [{
									value: "flash",
									label: copy.tierFlash
								}, {
									value: "pro",
									label: copy.tierPro
								}]
							})]
						}),
						/* @__PURE__ */ (0, react_jsx_runtime.jsxs)("label", {
							style: S.field,
							children: [/* @__PURE__ */ (0, react_jsx_runtime.jsx)("span", {
								style: S.fieldLabel,
								children: copy.effort
							}), /* @__PURE__ */ (0, react_jsx_runtime.jsx)(CustomSelect, {
								value: config.default_effort,
								onChange: (v) => field("default_effort", v),
								options: [
									"off",
									"minimal",
									"low",
									"medium",
									"high",
									"xhigh",
									"max"
								].map((v) => ({ value: v }))
							})]
						}),
						/* @__PURE__ */ (0, react_jsx_runtime.jsxs)("label", {
							style: S.field,
							children: [/* @__PURE__ */ (0, react_jsx_runtime.jsx)("span", {
								style: S.fieldLabel,
								children: copy.tierPolicy
							}), /* @__PURE__ */ (0, react_jsx_runtime.jsx)(CustomSelect, {
								value: config.tier_policy,
								onChange: (v) => field("tier_policy", v),
								options: [
									"auto",
									"flash-only",
									"pro-only"
								].map((p) => ({
									value: p,
									label: copy.tierPolicyDesc[p]
								}))
							})]
						}),
						/* @__PURE__ */ (0, react_jsx_runtime.jsxs)("label", {
							style: {
								...S.field,
								flexDirection: "row",
								alignItems: "center",
								gap: 6,
								paddingBottom: 5
							},
							title: copy.escalateHint,
							children: [/* @__PURE__ */ (0, react_jsx_runtime.jsx)("input", {
								type: "checkbox",
								checked: !!config.escalate_on_failure,
								onChange: (e) => field("escalate_on_failure", e.target.checked)
							}), /* @__PURE__ */ (0, react_jsx_runtime.jsx)("span", {
								style: { fontSize: 12 },
								children: copy.escalate
							})]
						}),
						/* @__PURE__ */ (0, react_jsx_runtime.jsxs)("label", {
							style: S.field,
							children: [/* @__PURE__ */ (0, react_jsx_runtime.jsxs)("span", {
								style: {
									...S.row,
									fontSize: 12,
									gap: 4
								},
								children: [/* @__PURE__ */ (0, react_jsx_runtime.jsx)("input", {
									type: "checkbox",
									checked: config.queue_if_busy !== false,
									onChange: (e) => field("queue_if_busy", e.target.checked)
								}), copy.queueOption]
							}), /* @__PURE__ */ (0, react_jsx_runtime.jsx)("span", {
								style: S.settingDesc,
								children: copy.queueHint
							})]
						}),
						/* @__PURE__ */ (0, react_jsx_runtime.jsxs)("label", {
							style: S.field,
							children: [/* @__PURE__ */ (0, react_jsx_runtime.jsx)("span", {
								style: S.fieldLabel,
								children: copy.presetFlash
							}), /* @__PURE__ */ (0, react_jsx_runtime.jsx)(CustomSelect, {
								value: config.preset_flash ?? "default",
								onChange: (v) => field("preset_flash", v),
								options: presetOptions
							})]
						}),
						/* @__PURE__ */ (0, react_jsx_runtime.jsxs)("label", {
							style: S.field,
							children: [/* @__PURE__ */ (0, react_jsx_runtime.jsx)("span", {
								style: S.fieldLabel,
								children: copy.presetPro
							}), /* @__PURE__ */ (0, react_jsx_runtime.jsx)(CustomSelect, {
								value: config.preset_pro ?? "default",
								onChange: (v) => field("preset_pro", v),
								options: presetOptions
							})]
						}),
						/* @__PURE__ */ (0, react_jsx_runtime.jsxs)("label", {
							style: S.field,
							title: copy.routeHint,
							children: [/* @__PURE__ */ (0, react_jsx_runtime.jsx)("span", {
								style: S.fieldLabel,
								children: copy.flashProvider
							}), /* @__PURE__ */ (0, react_jsx_runtime.jsx)(CustomSelect, {
								value: config.flash_provider ?? "",
								onChange: (v) => {
									field("flash_provider", v);
									field("flash_model", "");
								},
								options: providerOptions
							})]
						}),
						/* @__PURE__ */ (0, react_jsx_runtime.jsxs)("label", {
							style: S.field,
							children: [/* @__PURE__ */ (0, react_jsx_runtime.jsx)("span", {
								style: S.fieldLabel,
								children: copy.flashModel
							}), /* @__PURE__ */ (0, react_jsx_runtime.jsx)(CustomSelect, {
								value: config.flash_model ?? "",
								onChange: (v) => field("flash_model", v),
								options: modelOptions(config.flash_provider ?? "")
							})]
						}),
						/* @__PURE__ */ (0, react_jsx_runtime.jsxs)("label", {
							style: S.field,
							title: copy.routeHint,
							children: [/* @__PURE__ */ (0, react_jsx_runtime.jsx)("span", {
								style: S.fieldLabel,
								children: copy.proProvider
							}), /* @__PURE__ */ (0, react_jsx_runtime.jsx)(CustomSelect, {
								value: config.pro_provider ?? "",
								onChange: (v) => {
									field("pro_provider", v);
									field("pro_model", "");
								},
								options: providerOptions
							})]
						}),
						/* @__PURE__ */ (0, react_jsx_runtime.jsxs)("label", {
							style: S.field,
							children: [/* @__PURE__ */ (0, react_jsx_runtime.jsx)("span", {
								style: S.fieldLabel,
								children: copy.proModel
							}), /* @__PURE__ */ (0, react_jsx_runtime.jsx)(CustomSelect, {
								value: config.pro_model ?? "",
								onChange: (v) => field("pro_model", v),
								options: modelOptions(config.pro_provider ?? "")
							})]
						})
					] })),
					/* @__PURE__ */ (0, react_jsx_runtime.jsx)("div", {
						style: S.group,
						children: copy.groupRuntime
					}),
					block(copy.cardRuntime, /* @__PURE__ */ (0, react_jsx_runtime.jsxs)(react_jsx_runtime.Fragment, { children: [
						/* @__PURE__ */ (0, react_jsx_runtime.jsxs)("label", {
							style: S.field,
							children: [/* @__PURE__ */ (0, react_jsx_runtime.jsx)("span", {
								style: S.fieldLabel,
								children: copy.mode
							}), /* @__PURE__ */ (0, react_jsx_runtime.jsx)(CustomSelect, {
								value: config.mode,
								onChange: (v) => field("mode", v),
								options: [
									"hub",
									"auto",
									"standalone"
								].map((m) => ({
									value: m,
									label: copy.modeDesc[m]
								}))
							})]
						}),
						/* @__PURE__ */ (0, react_jsx_runtime.jsxs)("label", {
							style: S.field,
							children: [/* @__PURE__ */ (0, react_jsx_runtime.jsx)("span", {
								style: S.fieldLabel,
								children: copy.timeout
							}), /* @__PURE__ */ (0, react_jsx_runtime.jsx)("input", {
								style: {
									...S.input,
									width: "100%",
									boxSizing: "border-box"
								},
								type: "number",
								min: 60,
								max: 7200,
								value: timeoutDraft ?? config.default_timeout_seconds,
								onChange: (e) => setTimeoutDraft(e.target.value),
								onBlur: () => {
									const n = Number(timeoutDraft ?? config.default_timeout_seconds);
									const safe = !Number.isFinite(n) || n < 60 ? 1800 : Math.min(7200, Math.round(n));
									setTimeoutDraft(null);
									if (safe !== n) setConfig((c) => ({
										...c,
										default_timeout_seconds: safe
									}));
									applyPatch({ default_timeout_seconds: safe });
								}
							})]
						}),
						/* @__PURE__ */ (0, react_jsx_runtime.jsxs)("label", {
							style: S.field,
							children: [/* @__PURE__ */ (0, react_jsx_runtime.jsx)("span", {
								style: S.fieldLabel,
								children: copy.hubUrl
							}), /* @__PURE__ */ (0, react_jsx_runtime.jsx)("input", {
								style: {
									...S.input,
									width: "100%",
									boxSizing: "border-box"
								},
								value: hubDraft ?? config.hub_url,
								onChange: (e) => setHubDraft(e.target.value),
								onBlur: () => {
									const value = hubDraft ?? config.hub_url;
									setHubDraft(null);
									applyPatch({ hub_url: value });
								},
								onKeyDown: (e) => {
									if (e.key === "Enter") e.currentTarget.blur();
								}
							})]
						})
					] })),
					block({
						t: copy.taskNotices,
						d: copy.panelNoticesHint
					}, /* @__PURE__ */ (0, react_jsx_runtime.jsxs)(react_jsx_runtime.Fragment, { children: [/* @__PURE__ */ (0, react_jsx_runtime.jsxs)("label", {
						style: {
							...S.row,
							fontSize: 12,
							gap: 4
						},
						children: [/* @__PURE__ */ (0, react_jsx_runtime.jsx)("input", {
							type: "checkbox",
							checked: config.notify_jobs !== false,
							onChange: (e) => field("notify_jobs", e.target.checked)
						}), copy.panelNotices]
					}), /* @__PURE__ */ (0, react_jsx_runtime.jsxs)("label", {
						style: {
							...S.row,
							fontSize: 12,
							gap: 4,
							opacity: desktopAvailable ? 1 : .6
						},
						title: copy.desktopNoticesHint,
						children: [
							/* @__PURE__ */ (0, react_jsx_runtime.jsx)("input", {
								type: "checkbox",
								checked: desktopNotices && desktopAvailable,
								disabled: !desktopAvailable,
								onChange: (e) => {
									setDesktopNotices(e.target.checked);
									persistLocalFlag(DESKTOP_NOTICE_KEY, e.target.checked);
								}
							}),
							copy.desktopNotices,
							!canNotifyDesktop() && /* @__PURE__ */ (0, react_jsx_runtime.jsx)("span", {
								style: S.settingDesc,
								children: copy.desktopNoticesHint
							})
						]
					})] }), false),
					/* @__PURE__ */ (0, react_jsx_runtime.jsx)("div", {
						style: S.group,
						children: copy.groupMultimodal
					}),
					block(copy.cardMM, /* @__PURE__ */ (0, react_jsx_runtime.jsxs)(react_jsx_runtime.Fragment, { children: [
						/* @__PURE__ */ (0, react_jsx_runtime.jsxs)("label", {
							style: S.field,
							children: [/* @__PURE__ */ (0, react_jsx_runtime.jsx)("span", {
								style: S.fieldLabel,
								children: copy.visionProvider
							}), /* @__PURE__ */ (0, react_jsx_runtime.jsx)(CustomSelect, {
								value: config.vision_provider,
								onChange: (p) => {
									const custom = customProviders.find((c) => c.id === p);
									const m = custom ? custom.models?.[0] ?? "default" : (VISION_MODELS[p] ?? ["default"])[0];
									setModelAdd(null);
									setConfig((c) => ({
										...c,
										vision_provider: p,
										vision_model: m
									}));
									applyPatch({
										vision_provider: p,
										vision_model: m
									});
									if ((p === "grok" || p === "agy") && !dynModels[p]) get(`/vision-models?provider=${p}`).then((r) => {
										if (r.ok) setDynModels((d) => ({
											...d,
											[p]: r.models
										}));
									}).catch(() => {});
								},
								options: visionProviderOptions
							})]
						}),
						/* @__PURE__ */ (0, react_jsx_runtime.jsxs)("label", {
							style: S.field,
							children: [/* @__PURE__ */ (0, react_jsx_runtime.jsx)("span", {
								style: S.fieldLabel,
								children: copy.visionModel
							}), /* @__PURE__ */ (0, react_jsx_runtime.jsxs)("div", {
								style: {
									display: "flex",
									gap: 6,
									alignItems: "center"
								},
								children: [
									modelAdd === null ? /* @__PURE__ */ (0, react_jsx_runtime.jsx)(CustomSelect, {
										value: config.vision_model,
										onChange: (v) => field("vision_model", v),
										options: visionModelOptions
									}) : /* @__PURE__ */ (0, react_jsx_runtime.jsx)("input", {
										autoFocus: true,
										style: {
											...S.input,
											width: "100%",
											boxSizing: "border-box",
											...S.mono
										},
										value: modelAdd,
										placeholder: copy.modelPlaceholder,
										onChange: (e) => setModelAdd(e.target.value),
										onBlur: commitModelAdd,
										onKeyDown: (e) => {
											if (e.key === "Enter") e.currentTarget.blur();
											if (e.key === "Escape") setModelAdd(null);
										}
									}),
									modelAdd === null && (config.vision_provider === "grok" || config.vision_provider === "agy") && /* @__PURE__ */ (0, react_jsx_runtime.jsx)("button", {
										type: "button",
										title: copy.refreshModels,
										disabled: busy,
										style: {
											...S.btn,
											padding: "3px 8px",
											flexShrink: 0
										},
										onClick: () => {
											const p = config.vision_provider;
											setBusy(true);
											get(`/vision-models?provider=${p}&refresh=1`).then((r) => {
												if (r.ok) setDynModels((d) => ({
													...d,
													[p]: r.models
												}));
											}).catch(() => {}).finally(() => setBusy(false));
										},
										children: "↻"
									}),
									modelAdd === null && config.vision_provider !== "off" && /* @__PURE__ */ (0, react_jsx_runtime.jsx)("button", {
										type: "button",
										title: copy.addModelTip,
										style: {
											...S.btn,
											padding: "3px 8px",
											flexShrink: 0
										},
										onClick: () => setModelAdd(""),
										children: "＋"
									}),
									modelAdd === null && (extraModels[config.vision_provider] ?? []).includes(config.vision_model) && /* @__PURE__ */ (0, react_jsx_runtime.jsx)("button", {
										type: "button",
										title: copy.removeModelTip,
										style: {
											...S.btn,
											padding: "3px 8px",
											flexShrink: 0
										},
										onClick: removeCurrentModel,
										children: "−"
									})
								]
							})]
						}),
						/* @__PURE__ */ (0, react_jsx_runtime.jsxs)("label", {
							style: S.field,
							children: [/* @__PURE__ */ (0, react_jsx_runtime.jsx)("span", {
								style: S.fieldLabel,
								children: copy.imagegenProvider
							}), /* @__PURE__ */ (0, react_jsx_runtime.jsx)(CustomSelect, {
								value: config.imagegen_provider,
								onChange: (v) => field("imagegen_provider", v),
								options: imagegenProviderOptions
							})]
						})
					] })),
					block(copy.cardCustomProv, /* @__PURE__ */ (0, react_jsx_runtime.jsxs)(react_jsx_runtime.Fragment, { children: [
						customProviders.length === 0 && provForm === null && /* @__PURE__ */ (0, react_jsx_runtime.jsx)("div", {
							style: {
								fontSize: 12,
								opacity: .5
							},
							children: copy.noCustomProviders
						}),
						customProviders.map((p) => /* @__PURE__ */ (0, react_jsx_runtime.jsxs)("div", {
							style: {
								display: "flex",
								flexWrap: "wrap",
								alignItems: "center",
								gap: 8,
								fontSize: 12.5,
								minWidth: 0
							},
							children: [
								/* @__PURE__ */ (0, react_jsx_runtime.jsx)("span", {
									style: {
										fontWeight: 500,
										minWidth: 0,
										overflowWrap: "anywhere"
									},
									children: p.name || p.id
								}),
								/* @__PURE__ */ (0, react_jsx_runtime.jsx)("span", {
									style: {
										...S.chip(false),
										opacity: .7
									},
									children: provType(p) === "api" ? "API" : "CLI"
								}),
								canSee(p) && /* @__PURE__ */ (0, react_jsx_runtime.jsx)("span", {
									style: S.chip(true),
									children: copy.capVision
								}),
								canDraw(p) && /* @__PURE__ */ (0, react_jsx_runtime.jsx)("span", {
									style: S.chip(true),
									children: copy.capImagegen
								}),
								provType(p) === "api" && !!p.api_key && /* @__PURE__ */ (0, react_jsx_runtime.jsxs)("span", {
									style: {
										fontSize: 11.5,
										opacity: .5
									},
									children: ["key ", copy.keySet]
								}),
								p.auto && /* @__PURE__ */ (0, react_jsx_runtime.jsx)("span", {
									style: S.chip(false),
									children: "DSH"
								}),
								/* @__PURE__ */ (0, react_jsx_runtime.jsx)("span", { style: { flex: 1 } }),
								/* @__PURE__ */ (0, react_jsx_runtime.jsx)("button", {
									style: {
										...S.btn,
										padding: "2px 8px"
									},
									title: copy.testTip,
									disabled: !!testResult?.busy,
									onClick: () => runProviderTest(`row:${p.id}`, p),
									children: testResult?.key === `row:${p.id}` && testResult.busy ? copy.testing : copy.testProvider
								}),
								!p.auto && /* @__PURE__ */ (0, react_jsx_runtime.jsx)("button", {
									style: {
										...S.btn,
										padding: "2px 8px"
									},
									onClick: () => setProvForm({
										originalId: p.id,
										name: p.name ?? p.id,
										type: provType(p),
										models: (p.models ?? []).join(", "),
										base_url: p.base_url ?? "",
										api_key: p.api_key ?? "",
										imagegen_model: p.imagegen_model ?? "",
										vision_command: p.vision_command ?? "",
										imagegen_command: p.imagegen_command ?? ""
									}),
									children: copy.edit
								}),
								!p.auto && /* @__PURE__ */ (0, react_jsx_runtime.jsx)("button", {
									style: {
										...S.btn,
										padding: "2px 8px",
										opacity: .75
									},
									onClick: () => {
										if (confirm(copy.confirmDeleteProvider(p.name || p.id))) deleteProvider(p.id);
									},
									children: copy.del
								})
							]
						}, p.id)),
						customProviders.some((p) => testResult?.key === `row:${p.id}`) && testReport(testResult.key),
						provForm === null ? /* @__PURE__ */ (0, react_jsx_runtime.jsx)("div", { children: /* @__PURE__ */ (0, react_jsx_runtime.jsx)("button", {
							style: S.btn,
							onClick: () => setProvForm({
								name: "",
								type: "api",
								models: "",
								base_url: "",
								api_key: "",
								imagegen_model: "",
								vision_command: "",
								imagegen_command: ""
							}),
							children: copy.addProvider
						}) }) : /* @__PURE__ */ (0, react_jsx_runtime.jsxs)("div", {
							style: {
								borderTop: "1px solid rgba(128,128,128,0.16)",
								paddingTop: 10,
								display: "flex",
								flexDirection: "column",
								gap: 10
							},
							children: [
								/* @__PURE__ */ (0, react_jsx_runtime.jsxs)("div", {
									style: S.blockGrid,
									children: [/* @__PURE__ */ (0, react_jsx_runtime.jsxs)("label", {
										style: S.field,
										children: [/* @__PURE__ */ (0, react_jsx_runtime.jsx)("span", {
											style: S.fieldLabel,
											children: copy.providerName
										}), /* @__PURE__ */ (0, react_jsx_runtime.jsx)("input", {
											autoFocus: true,
											style: {
												...S.input,
												width: "100%",
												boxSizing: "border-box"
											},
											value: provForm.name,
											onChange: (e) => setProvForm({
												...provForm,
												name: e.target.value
											})
										})]
									}), /* @__PURE__ */ (0, react_jsx_runtime.jsxs)("label", {
										style: S.field,
										children: [/* @__PURE__ */ (0, react_jsx_runtime.jsx)("span", {
											style: S.fieldLabel,
											children: copy.providerType
										}), /* @__PURE__ */ (0, react_jsx_runtime.jsx)(CustomSelect, {
											value: provForm.type,
											onChange: (v) => setProvForm({
												...provForm,
												type: v
											}),
											options: [{
												value: "api",
												label: copy.typeApi
											}, {
												value: "cli",
												label: copy.typeCli
											}]
										})]
									})]
								}),
								provForm.type === "api" ? /* @__PURE__ */ (0, react_jsx_runtime.jsxs)(react_jsx_runtime.Fragment, { children: [/* @__PURE__ */ (0, react_jsx_runtime.jsxs)("div", {
									style: S.blockGrid,
									children: [
										/* @__PURE__ */ (0, react_jsx_runtime.jsxs)("label", {
											style: S.field,
											children: [/* @__PURE__ */ (0, react_jsx_runtime.jsx)("span", {
												style: S.fieldLabel,
												children: copy.baseUrl
											}), /* @__PURE__ */ (0, react_jsx_runtime.jsx)("input", {
												style: {
													...S.input,
													width: "100%",
													boxSizing: "border-box",
													...S.mono
												},
												value: provForm.base_url,
												placeholder: "https://api.example.com/v1",
												onChange: (e) => setProvForm({
													...provForm,
													base_url: e.target.value
												})
											})]
										}),
										/* @__PURE__ */ (0, react_jsx_runtime.jsxs)("label", {
											style: S.field,
											children: [/* @__PURE__ */ (0, react_jsx_runtime.jsx)("span", {
												style: S.fieldLabel,
												children: copy.apiKey
											}), /* @__PURE__ */ (0, react_jsx_runtime.jsx)("input", {
												type: "password",
												autoComplete: "off",
												style: {
													...S.input,
													width: "100%",
													boxSizing: "border-box",
													...S.mono
												},
												value: provForm.api_key,
												placeholder: copy.keyPlaceholder,
												onChange: (e) => setProvForm({
													...provForm,
													api_key: e.target.value
												})
											})]
										}),
										/* @__PURE__ */ (0, react_jsx_runtime.jsxs)("label", {
											style: S.field,
											children: [/* @__PURE__ */ (0, react_jsx_runtime.jsx)("span", {
												style: S.fieldLabel,
												children: copy.modelsField
											}), /* @__PURE__ */ (0, react_jsx_runtime.jsx)("input", {
												style: {
													...S.input,
													width: "100%",
													boxSizing: "border-box",
													...S.mono
												},
												value: provForm.models,
												placeholder: "gpt-4o-mini, qwen-vl-max",
												onChange: (e) => setProvForm({
													...provForm,
													models: e.target.value
												})
											})]
										}),
										/* @__PURE__ */ (0, react_jsx_runtime.jsxs)("label", {
											style: S.field,
											children: [/* @__PURE__ */ (0, react_jsx_runtime.jsx)("span", {
												style: S.fieldLabel,
												children: copy.imagegenModel
											}), /* @__PURE__ */ (0, react_jsx_runtime.jsx)("input", {
												style: {
													...S.input,
													width: "100%",
													boxSizing: "border-box",
													...S.mono
												},
												value: provForm.imagegen_model,
												placeholder: "dall-e-3",
												onChange: (e) => setProvForm({
													...provForm,
													imagegen_model: e.target.value
												})
											})]
										})
									]
								}), /* @__PURE__ */ (0, react_jsx_runtime.jsx)("div", {
									style: {
										fontSize: 11.5,
										opacity: .55
									},
									children: copy.apiFormHint
								})] }) : /* @__PURE__ */ (0, react_jsx_runtime.jsxs)(react_jsx_runtime.Fragment, { children: [
									/* @__PURE__ */ (0, react_jsx_runtime.jsxs)("label", {
										style: S.field,
										children: [/* @__PURE__ */ (0, react_jsx_runtime.jsx)("span", {
											style: S.fieldLabel,
											children: copy.visionCmd
										}), /* @__PURE__ */ (0, react_jsx_runtime.jsx)("input", {
											style: {
												...S.input,
												width: "100%",
												boxSizing: "border-box",
												...S.mono
											},
											value: provForm.vision_command,
											placeholder: "mycli see {image} --ask {question} --model {model}",
											onChange: (e) => setProvForm({
												...provForm,
												vision_command: e.target.value
											})
										})]
									}),
									/* @__PURE__ */ (0, react_jsx_runtime.jsxs)("label", {
										style: S.field,
										children: [/* @__PURE__ */ (0, react_jsx_runtime.jsx)("span", {
											style: S.fieldLabel,
											children: copy.imagegenCmd
										}), /* @__PURE__ */ (0, react_jsx_runtime.jsx)("input", {
											style: {
												...S.input,
												width: "100%",
												boxSizing: "border-box",
												...S.mono
											},
											value: provForm.imagegen_command,
											placeholder: "mycli gen {prompt} -o {output}",
											onChange: (e) => setProvForm({
												...provForm,
												imagegen_command: e.target.value
											})
										})]
									}),
									/* @__PURE__ */ (0, react_jsx_runtime.jsxs)("label", {
										style: S.field,
										children: [/* @__PURE__ */ (0, react_jsx_runtime.jsx)("span", {
											style: S.fieldLabel,
											children: copy.modelsField
										}), /* @__PURE__ */ (0, react_jsx_runtime.jsx)("input", {
											style: {
												...S.input,
												width: "100%",
												boxSizing: "border-box",
												...S.mono
											},
											value: provForm.models,
											placeholder: "model-a, model-b",
											onChange: (e) => setProvForm({
												...provForm,
												models: e.target.value
											})
										})]
									}),
									/* @__PURE__ */ (0, react_jsx_runtime.jsx)("div", {
										style: {
											fontSize: 11.5,
											opacity: .55
										},
										children: copy.cliFormHint
									})
								] }),
								/* @__PURE__ */ (0, react_jsx_runtime.jsxs)("div", {
									style: {
										display: "flex",
										gap: 8,
										alignItems: "center"
									},
									children: [
										/* @__PURE__ */ (0, react_jsx_runtime.jsx)("button", {
											style: S.btn,
											onClick: () => void saveProviderForm(),
											disabled: savingProvider,
											children: copy.saveProvider
										}),
										/* @__PURE__ */ (0, react_jsx_runtime.jsx)("button", {
											style: S.btn,
											title: copy.testTip,
											disabled: !!testResult?.busy,
											onClick: () => runProviderTest("form", {
												id: provForm.originalId ?? "draft",
												name: provForm.name || "draft",
												type: provForm.type,
												models: provForm.models.split(/[,，\n]+/).map((x) => x.trim()).filter(Boolean),
												base_url: provForm.base_url.trim(),
												api_key: provForm.api_key,
												imagegen_model: provForm.imagegen_model.trim(),
												vision_command: provForm.vision_command.trim(),
												imagegen_command: provForm.imagegen_command.trim()
											}),
											children: testResult?.key === "form" && testResult.busy ? copy.testing : copy.testProvider
										}),
										/* @__PURE__ */ (0, react_jsx_runtime.jsx)("button", {
											style: {
												...S.btn,
												opacity: .75
											},
											onClick: () => setProvForm(null),
											children: copy.cancel
										})
									]
								}),
								testReport("form")
							]
						})
					] }), false)
				] }),
				/* @__PURE__ */ (0, react_jsx_runtime.jsx)("div", {
					style: {
						fontSize: 11.5,
						opacity: .55,
						marginTop: 2
					},
					children: copy.globalHint
				})
			] }),
			notice !== "" && /* @__PURE__ */ (0, react_jsx_runtime.jsx)("div", {
				style: {
					fontSize: 12,
					opacity: .8,
					whiteSpace: "pre-wrap"
				},
				children: notice
			}),
			/* @__PURE__ */ (0, react_jsx_runtime.jsx)(HistoryPanel, {
				active: tab === "history",
				get,
				post,
				copy
			}),
			tab === "workers" && /* @__PURE__ */ (0, react_jsx_runtime.jsxs)("div", {
				style: {
					display: "flex",
					flexDirection: "column",
					gap: 8
				},
				children: [/* @__PURE__ */ (0, react_jsx_runtime.jsxs)("div", {
					style: {
						display: "flex",
						alignItems: "center",
						gap: 8,
						flexWrap: "wrap",
						marginTop: 2
					},
					children: [
						/* @__PURE__ */ (0, react_jsx_runtime.jsx)("div", {
							style: {
								...S.section,
								margin: 0
							},
							children: copy.jobs
						}),
						runningJobs > 0 && /* @__PURE__ */ (0, react_jsx_runtime.jsx)("span", {
							style: S.chip(true),
							children: copy.runningCount(runningJobs)
						}),
						queuedJobs > 0 && /* @__PURE__ */ (0, react_jsx_runtime.jsx)("span", {
							style: S.chip(false),
							children: copy.queuedCount(queuedJobs)
						}),
						/* @__PURE__ */ (0, react_jsx_runtime.jsx)("span", { style: { flex: 1 } }),
						/* @__PURE__ */ (0, react_jsx_runtime.jsx)("span", {
							style: {
								fontSize: 11,
								opacity: .5
							},
							children: copy.liveHint
						})
					]
				}), !jobsLoaded ? /* @__PURE__ */ (0, react_jsx_runtime.jsx)("div", {
					style: { opacity: .55 },
					children: copy.loading
				}) : groups.length === 0 ? /* @__PURE__ */ (0, react_jsx_runtime.jsxs)("div", {
					style: S.emptyBox,
					children: [/* @__PURE__ */ (0, react_jsx_runtime.jsx)("div", {
						style: S.emptyTitle,
						children: copy.empty
					}), /* @__PURE__ */ (0, react_jsx_runtime.jsx)("div", {
						style: S.emptyHint,
						children: copy.emptyHint
					})]
				}) : /* @__PURE__ */ (0, react_jsx_runtime.jsx)("div", {
					style: {
						overflowX: "auto",
						border: "1px solid rgba(128,128,128,0.16)",
						borderRadius: 10,
						padding: "0 10px"
					},
					children: /* @__PURE__ */ (0, react_jsx_runtime.jsxs)("table", {
						style: {
							borderCollapse: "collapse",
							width: "100%",
							tableLayout: "fixed",
							minWidth: 720
						},
						children: [
							/* @__PURE__ */ (0, react_jsx_runtime.jsxs)("colgroup", { children: [
								/* @__PURE__ */ (0, react_jsx_runtime.jsx)("col", {}),
								/* @__PURE__ */ (0, react_jsx_runtime.jsx)("col", { style: { width: 90 } }),
								/* @__PURE__ */ (0, react_jsx_runtime.jsx)("col", { style: { width: 102 } }),
								/* @__PURE__ */ (0, react_jsx_runtime.jsx)("col", { style: { width: 82 } }),
								/* @__PURE__ */ (0, react_jsx_runtime.jsx)("col", { style: { width: 76 } }),
								/* @__PURE__ */ (0, react_jsx_runtime.jsx)("col", { style: { width: 72 } }),
								/* @__PURE__ */ (0, react_jsx_runtime.jsx)("col", { style: { width: 84 } })
							] }),
							/* @__PURE__ */ (0, react_jsx_runtime.jsx)("thead", { children: /* @__PURE__ */ (0, react_jsx_runtime.jsx)("tr", { children: [
								copy.col.task,
								copy.col.status,
								copy.col.progress,
								copy.col.tokens,
								copy.col.id,
								copy.col.source,
								copy.col.tier
							].map((h) => /* @__PURE__ */ (0, react_jsx_runtime.jsx)("th", {
								style: {
									...S.tight,
									fontSize: 11,
									opacity: .55,
									fontWeight: 500
								},
								children: h
							}, h)) }) }),
							/* @__PURE__ */ (0, react_jsx_runtime.jsx)("tbody", { children: groups.map((group) => /* @__PURE__ */ (0, react_jsx_runtime.jsx)(WorkspaceGroup, {
								group,
								locks,
								copy,
								renderRow: renderJobRow
							}, workspaceKey(group.cwd))) })
						]
					})
				})]
			}),
			hoverTask && (0, react_dom.createPortal)(/* @__PURE__ */ (0, react_jsx_runtime.jsx)("div", {
				style: {
					position: "fixed",
					right: hoverTask.right,
					zIndex: 9999,
					...hoverTask.flip ? { top: hoverTask.top } : { bottom: hoverTask.bottom },
					minWidth: 260,
					maxWidth: "min(420px, 100vw - 16px)",
					boxSizing: "border-box",
					pointerEvents: "none",
					overflowWrap: "anywhere",
					padding: "8px 12px",
					borderRadius: 8,
					border: "1px solid rgba(128,128,128,0.35)",
					background: "Canvas",
					color: "CanvasText",
					boxShadow: "0 8px 28px rgba(0,0,0,0.22)",
					whiteSpace: "pre-wrap",
					fontSize: 12,
					lineHeight: 1.5
				},
				children: hoverTask.text
			}), document.body)
		]
	});
}
/**
* One workspace group on the jobs board (WPC13): a header row — directory
* basename (bold), abbreviated full path, job count and an optional lock
* badge (🔒 backend · 7m42s) whose tooltip carries the old held-workspaces
* explanation — followed by that workspace's rows, with settled jobs tucked
* behind a per-group "Finished (n)" fold. Group and fold collapse states are
* remembered per workspace in localStorage.
*/
function WorkspaceGroup({ group, locks, copy, renderRow }) {
	const wsKey = workspaceKey(group.cwd);
	const [collapsed, toggle] = useWorkspaceCollapse(wsKey);
	const [finishedCollapsed, toggleFinished] = useCollapseSection(`finished-jobs.${wsKey}`, true);
	const visible = (j) => j.status === "running" || j.status === "orphaned" || j.status === "needs_input" || j.project?.status === "failed";
	const active = group.jobs.filter(visible);
	const finished = group.jobs.filter((j) => !visible(j));
	const waiting = group.jobs.filter(isQueued).length;
	const badge = lockBadgeOf(locks, group.cwd, copy);
	return /* @__PURE__ */ (0, react_jsx_runtime.jsxs)(react_jsx_runtime.Fragment, { children: [/* @__PURE__ */ (0, react_jsx_runtime.jsx)("tr", { children: /* @__PURE__ */ (0, react_jsx_runtime.jsx)("td", {
		colSpan: 7,
		role: "button",
		tabIndex: 0,
		"aria-expanded": !collapsed,
		title: collapsed ? copy.expand : copy.collapse,
		onClick: toggle,
		onKeyDown: (e) => {
			if (e.key === "Enter" || e.key === " ") {
				e.preventDefault();
				toggle();
			}
		},
		style: {
			...S.tight,
			cursor: "pointer",
			userSelect: "none",
			padding: "7px 10px 7px 0"
		},
		children: /* @__PURE__ */ (0, react_jsx_runtime.jsxs)("div", {
			style: {
				display: "flex",
				alignItems: "center",
				gap: 8,
				minWidth: 0
			},
			children: [
				/* @__PURE__ */ (0, react_jsx_runtime.jsx)("span", {
					"aria-hidden": "true",
					style: {
						fontSize: 11,
						width: 12,
						flexShrink: 0,
						textAlign: "center",
						opacity: .85
					},
					children: collapsed ? "▸" : "▾"
				}),
				/* @__PURE__ */ (0, react_jsx_runtime.jsx)("span", {
					style: {
						fontWeight: 600,
						whiteSpace: "nowrap"
					},
					children: group.cwd === null ? copy.noCwdGroup : basenameOf(group.cwd)
				}),
				group.cwd !== null && /* @__PURE__ */ (0, react_jsx_runtime.jsx)("span", {
					title: group.cwd,
					style: {
						...S.mono,
						fontSize: 11,
						opacity: .6,
						whiteSpace: "nowrap",
						overflow: "hidden",
						textOverflow: "ellipsis",
						flexShrink: 1
					},
					children: abbrevPath(group.cwd)
				}),
				/* @__PURE__ */ (0, react_jsx_runtime.jsxs)("span", {
					style: {
						fontSize: 11,
						opacity: .65
					},
					children: [
						"（",
						group.jobs.length,
						"）"
					]
				}),
				group.jobs.some((j) => j.status === "needs_input") && /* @__PURE__ */ (0, react_jsx_runtime.jsx)("span", {
					style: {
						color: "#d29922",
						fontSize: 11
					},
					children: copy.statusNeedsInput
				}),
				waiting > 0 && /* @__PURE__ */ (0, react_jsx_runtime.jsx)("span", {
					style: S.muted,
					children: copy.queuedCount(waiting)
				}),
				collapsed && group.jobs.some((j) => j.project?.status === "failed") && /* @__PURE__ */ (0, react_jsx_runtime.jsx)("span", {
					style: { color: "#d97706" },
					children: copy.projectFailed
				}),
				/* @__PURE__ */ (0, react_jsx_runtime.jsx)("span", { style: { flex: 1 } }),
				badge && /* @__PURE__ */ (0, react_jsx_runtime.jsx)("span", {
					title: badge.title,
					onClick: (e) => e.stopPropagation(),
					style: {
						display: "inline-flex",
						alignItems: "center",
						gap: 4,
						fontSize: 11.5,
						padding: "1px 8px",
						borderRadius: 99,
						border: "1px solid rgba(210,153,34,0.5)",
						color: "#d29922",
						whiteSpace: "nowrap",
						cursor: "default"
					},
					children: badge.text
				})
			]
		})
	}) }), !collapsed && /* @__PURE__ */ (0, react_jsx_runtime.jsxs)(react_jsx_runtime.Fragment, { children: [
		active.map(renderRow),
		finished.length > 0 && /* @__PURE__ */ (0, react_jsx_runtime.jsx)("tr", { children: /* @__PURE__ */ (0, react_jsx_runtime.jsxs)("td", {
			colSpan: 7,
			role: "button",
			tabIndex: 0,
			"aria-expanded": !finishedCollapsed,
			title: finishedCollapsed ? copy.expand : copy.collapse,
			onClick: toggleFinished,
			onKeyDown: (e) => {
				if (e.key === "Enter" || e.key === " ") {
					e.preventDefault();
					toggleFinished();
				}
			},
			style: {
				...S.tight,
				fontSize: 11.5,
				opacity: .75,
				cursor: "pointer",
				padding: "7px 10px 7px 0",
				userSelect: "none"
			},
			children: [
				/* @__PURE__ */ (0, react_jsx_runtime.jsx)("span", {
					"aria-hidden": "true",
					style: {
						fontSize: 11,
						width: 12,
						display: "inline-block",
						textAlign: "center"
					},
					children: finishedCollapsed ? "▸" : "▾"
				}),
				copy.finishedJobs,
				"（",
				finished.length,
				"）"
			]
		}) }),
		finished.length > 0 && !finishedCollapsed && finished.map(renderRow)
	] })] });
}
function apply(ctx) {
	let runningCount = 0;
	ctx.slots.inject("settings.section", () => {
		let dispose = register();
		function register() {
			return ctx.slots.register({
				name: "settings.section",
				id: "dsh-adapter",
				order: 65,
				label: () => {
					const base = COPY[ctx.locale.getLocale().active === "zh" ? "zh" : "en"].label;
					if (runningCount <= 0) return base;
					return `${base} ${[
						"❶",
						"❷",
						"❸",
						"❹",
						"❺",
						"❻",
						"❼",
						"❽",
						"❾",
						"❿"
					][runningCount - 1] ?? `(${runningCount})`}`;
				}
			}, () => /* @__PURE__ */ (0, react_jsx_runtime.jsx)(PanelBoundary, { children: /* @__PURE__ */ (0, react_jsx_runtime.jsx)(WorkersPanel, { ctx }) }));
		}
		const poll = async () => {
			if (document.visibilityState !== "visible") return;
			try {
				const r = await (await fetch("/_dsh/dsh-adapter/jobs?summary=1", { cache: "no-store" })).json();
				const n = r.ok ? (r.jobs ?? []).filter(isExecuting).length : 0;
				if (n !== runningCount) runningCount = n;
			} catch {}
		};
		poll();
		const timer = setInterval(() => {
			poll();
		}, 1e4);
		return () => {
			clearInterval(timer);
			dispose();
		};
	});
}
//#endregion
exports.apply = apply;
exports.inject = inject;

return module.exports; } });
