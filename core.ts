// pi-no-poll core: pure logic, no I/O, no pi imports.

export interface ParsedSentinel {
	run_id: string;
	nonce: string;
	exit_code: number;
	reason: "completed" | "timeout";
}

const MAX_SENTINEL_BYTES = 512;
const FIELDS = new Set(["v", "run_id", "nonce", "exit_code", "reason"]);

// Small strict lexer: walks top-level object keys, decoding string escapes,
// rejecting duplicate keys. Returns the set of keys, or null if the text is
// not a single JSON object at the top level.
function topLevelKeys(text: string): Set<string> | null {
	let i = 0;
	const skipWs = () => {
		while (i < text.length && (text[i] === " " || text[i] === "\t" || text[i] === "\n" || text[i] === "\r")) i++;
	};
	skipWs();
	if (text[i] !== "{") return null;
	i++;
	const keys = new Set<string>();
	skipWs();
	if (text[i] === "}") {
		i++;
		skipWs();
		return i === text.length ? keys : null;
	}
	for (;;) {
		skipWs();
		if (text[i] !== '"') return null;
		let key = "";
		i++;
		for (;;) {
			if (i >= text.length) return null;
			const c = text[i];
			if (c === '"') {
				i++;
				break;
			}
			if (c === "\\") {
				const e = text[i + 1];
				if (e === "u") {
					const hex = text.slice(i + 2, i + 6);
					if (!/^[0-9a-fA-F]{4}$/.test(hex)) return null;
					key += String.fromCharCode(parseInt(hex, 16));
					i += 6;
				} else if ("\"\\/bfnrt".includes(e ?? "")) {
					key += e === "n" ? "\n" : e === "t" ? "\t" : e === "r" ? "\r" : e === "b" ? "\b" : e === "f" ? "\f" : e;
					i += 2;
				} else {
					return null;
				}
			} else {
				key += c;
				i++;
			}
		}
		if (keys.has(key)) return null; // duplicate key
		keys.add(key);
		skipWs();
		if (text[i] !== ":") return null;
		i++;
		// Skip the value (string / number / literal / nested structure).
		skipWs();
		const v = text[i];
		if (v === '"') {
			i++;
			while (i < text.length && text[i] !== '"') {
				if (text[i] === "\\") i++;
				i++;
			}
			if (text[i] !== '"') return null;
			i++;
		} else if (v === "{" || v === "[") {
			let depth = 0;
			while (i < text.length) {
				const ch = text[i];
				if (ch === '"') {
					i++;
					while (i < text.length && text[i] !== '"') {
						if (text[i] === "\\") i++;
						i++;
					}
				} else if (ch === "{" || ch === "[") depth++;
				else if (ch === "}" || ch === "]") {
					depth--;
					if (depth === 0) {
						i++;
						break;
					}
				}
				i++;
			}
			if (depth !== 0) return null;
		} else {
			while (i < text.length && !",} \t\n\r".includes(text[i])) i++;
		}
		skipWs();
		if (text[i] === ",") {
			i++;
			continue;
		}
		if (text[i] === "}") {
			i++;
			break;
		}
		return null;
	}
	skipWs();
	return i === text.length ? keys : null;
}

export interface NotificationRun {
	runId: string;
	outputPath: string;
	reason: "completed" | "timeout";
	exitCode: number;
}

// Fixed template only. runId and outputPath are extension-generated (never
// caller- or sentinel-supplied), so no untrusted text can reach a prompt.
export function buildNotification(run: NotificationRun): string {
	return `Run ${run.runId} ${run.reason} (exit ${run.exitCode}). Inspect and validate ${run.outputPath}.`;
}

export const MAX_TIMEOUT_MS = 24 * 3600 * 1000; // Node clamps setTimeout > 2^31-1 ms to ~1ms
export const RECOVERY_DELAY_MS = 30_000; // gap between bounded redelivery attempts

export function isValidTimeoutMs(timeoutMs: number): boolean {
	return Number.isFinite(timeoutMs) && timeoutMs > 0 && timeoutMs <= MAX_TIMEOUT_MS;
}

export function watchdogDeadline(startMs: number, timeoutMs: number, graceMs: number): number {
	return startMs + timeoutMs + graceMs;
}

export interface RunRecord {
	runId: string;
	nonce: string;
	outputPath: string;
	timeoutMs: number;
	startedAtMs: number;
	state: "active" | "delivering" | "consumed" | "undelivered";
	outcome?: { reason: "completed" | "timeout" | "failed"; exitCode: number; classification?: FailureClassification; error?: string; at?: number };
	processStatus?: string;
	deliveryAttempts?: number;
	// Exact message of the last failed delivery, retained for bounded
	// redelivery (recovery) so a lost notification wakes the parent.
	pendingMessage?: string;
}

// Total delivery attempts per run (initial + recovery redeliveries).
// A lost notification must wake the parent eventually, not wait forever.
export const MAX_DELIVERY_ATTEMPTS = 3;

export class Registry {
	#runs = new Map<string, RunRecord>();
	#everUsed = new Set<string>();

	register(run: { runId: string; nonce: string; outputPath: string; timeoutMs: number; startedAtMs: number }): boolean {
		if (this.#everUsed.has(run.runId)) return false;
		if (!isValidTimeoutMs(run.timeoutMs)) return false;
		if (typeof run.runId !== "string" || run.runId.length === 0) return false;
		if (typeof run.nonce !== "string" || run.nonce.length === 0) return false;
		this.#everUsed.add(run.runId);
		this.#runs.set(run.runId, { ...run, state: "active" });
		return true;
	}

	isActive(runId: string): boolean {
		return this.#runs.get(runId)?.state === "active";
	}

	// Single terminal-outcome gate: first caller wins, synchronously.
	claimForDelivery(runId: string): boolean {
		const r = this.#runs.get(runId);
		if (!r || r.state !== "active") return false;
		r.state = "delivering";
		return true;
	}

	markConsumed(runId: string, outcome: { reason: "completed" | "timeout" | "failed"; exitCode: number; classification?: FailureClassification }): boolean {
		const r = this.#runs.get(runId);
		if (!r || r.state !== "delivering") return false;
		r.state = "consumed";
		r.outcome = outcome;
		return true;
	}

	markUndelivered(runId: string, outcome: { error: string; reason: "completed" | "timeout" | "failed"; exitCode: number; classification?: FailureClassification; at: number }): boolean {
		const r = this.#runs.get(runId);
		if (!r || r.state !== "delivering") return false;
		r.state = "undelivered";
		r.outcome = outcome;
		return true;
	}

	// Recovery only: undelivered -> delivering for one bounded redelivery.
	reclaimForRecovery(runId: string): boolean {
		const r = this.#runs.get(runId);
		if (!r || r.state !== "undelivered") return false;
		r.state = "delivering";
		return true;
	}

	abortLaunch(runId: string): boolean {
		const r = this.#runs.get(runId);
		if (!r || r.state !== "active") return false;
		this.#runs.delete(runId);
		return true;
	}

	all(): RunRecord[] {
		return [...this.#runs.values()];
	}

	outcome(runId: string): RunRecord["outcome"] | undefined {
		return this.#runs.get(runId)?.outcome;
	}

	get(runId: string): RunRecord | undefined {
		return this.#runs.get(runId);
	}

	// Later child events may update process status but never start a delivery.
	noteProcessStatus(runId: string, status: string): boolean {
		const r = this.#runs.get(runId);
		if (!r) return false;
		r.processStatus = status;
		return true;
	}
}

export function buildDeadlineNotification(runId: string, outputPath: string): string {
	return `Run ${runId} deadline passed without confirmed publication. Inspect ${outputPath} only after verifying it is complete.`;
}

export type FailureClassification = "launch_error" | "supervisor_killed" | "supervisor_exit_error" | "supervisor_exit_no_sentinel";

export function buildFailureNotification(runId: string, outputPath: string, classification: FailureClassification): string {
	return `Run ${runId} failed (${classification}). The process group may still be running; inspect ${outputPath} only after verifying it is complete.`;
}

export interface CoordinatorDeps {
	registry: Registry;
	openSentinel: (runId: string) => Promise<{ raw: string } | null>;
	send: (msg: string) => Promise<void>;
	unlink: (runId: string) => Promise<void>;
	now: () => number;
	setTimer: (fn: () => void, ms: number) => unknown;
}

export class Coordinator {
	#deps: CoordinatorDeps;
	#validations = new Map<string, Promise<ParsedSentinel | null>>();
	#shutdown = false;
	#inFlight = new Set<Promise<unknown>>();
	#recoveryTimers = new Set<unknown>();

	constructor(deps: CoordinatorDeps) {
		this.#deps = deps;
	}

	#track<T>(p: Promise<T>): Promise<T> {
		this.#inFlight.add(p);
		p.then(() => this.#inFlight.delete(p), () => this.#inFlight.delete(p));
		return p;
	}

	async #readSentinel(runId: string): Promise<ParsedSentinel | null> {
		const rec = this.#deps.registry.get(runId);
		if (!rec) return null;
		const got = await this.#deps.openSentinel(runId);
		if (!got) return null;
		return parseSentinel(got.raw, { runId: rec.runId, nonce: rec.nonce });
	}

	// Deliver a terminal message for a run already claimed (state === delivering).
	// Exactly ONE attempt per claim: pi.sendMessage enqueue semantics are
	// unverified, so a rejection may follow an already-enqueued message and a
	// retry would wake the agent twice. On failure the run is marked
	// undelivered (outcome retained, discoverable via run_status).
	async #deliver(runId: string, msg: string, outcome: { reason: "completed" | "timeout" | "failed"; exitCode: number; classification?: FailureClassification }): Promise<void> {
		const rec = this.#deps.registry.get(runId);
		if (!rec) return;
		rec.deliveryAttempts = (rec.deliveryAttempts ?? 0) + 1;
		rec.pendingMessage = msg;
		if (this.#shutdown) {
			this.#deps.registry.markUndelivered(runId, { error: "shutdown before delivery", reason: outcome.reason, exitCode: outcome.exitCode, classification: outcome.classification, at: this.#deps.now() });
			return;
		}
		try {
			await this.#deps.send(msg);
			rec.pendingMessage = undefined;
			this.#deps.registry.markConsumed(runId, outcome);
			try { await this.#deps.unlink(runId); } catch { /* orphaned file cleaned at shutdown */ }
		} catch (err) {
			this.#deps.registry.markUndelivered(runId, { error: err instanceof Error ? err.message : String(err), reason: outcome.reason, exitCode: outcome.exitCode, classification: outcome.classification, at: this.#deps.now() });
			try { await this.#deps.unlink(runId); } catch { /* best effort */ }
		}
	}

	// Bounded redelivery for a run whose notification was lost: if the
	// first send failed (state undelivered) and attempts remain, re-send
	// the SAME message. The parent dedups by runId, so a duplicate wake
	// is harmless; an undelivered run must not wait forever.
	async onRecovery(runId: string): Promise<void> {
		if (this.#shutdown) return;
		const rec = this.#deps.registry.get(runId);
		if (!rec || rec.state !== "undelivered" || !rec.outcome || !rec.pendingMessage) return;
		if ((rec.deliveryAttempts ?? 0) >= MAX_DELIVERY_ATTEMPTS) return;
		if (!this.#deps.registry.reclaimForRecovery(runId)) return;
		await this.#track(this.#deliver(runId, rec.pendingMessage, { reason: rec.outcome.reason, exitCode: rec.outcome.exitCode, classification: rec.outcome.classification }));
		const after = this.#deps.registry.get(runId);
		if (after?.state === "undelivered" && (after.deliveryAttempts ?? 0) < MAX_DELIVERY_ATTEMPTS && !this.#shutdown) {
			const h = this.#deps.setTimer(() => { this.#recoveryTimers.delete(h); void this.onRecovery(runId); }, RECOVERY_DELAY_MS);
			this.#recoveryTimers.add(h);
		}
	}

	async onWatchEvent(runId: string): Promise<void> {
		if (this.#shutdown || !this.#deps.registry.isActive(runId) || this.#validations.has(runId)) return;
		const validation = this.#track(this.#readSentinel(runId));
		this.#validations.set(runId, validation);
		try {
			const parsed = await validation;
			if (!parsed) return; // leave active; watchdog/child-exit will decide
			if (!this.#deps.registry.claimForDelivery(runId)) return;
			const rec = this.#deps.registry.get(runId)!;
			await this.#track(this.#deliver(runId, buildNotification({ runId, outputPath: rec.outputPath, reason: parsed.reason, exitCode: parsed.exit_code }), { reason: parsed.reason, exitCode: parsed.exit_code }));
		} finally {
			this.#validations.delete(runId);
		}
	}

	// Negative paths wait for an in-flight watch validation first, so a
	// publication already observed by the watcher is never beaten by a
	// deadline/child-exit claim.
	async #awaitValidation(runId: string): Promise<void> {
		const v = this.#validations.get(runId);
		if (v) await v.catch(() => {});
	}

	// Negative path: claim FIRST, then synchronous-style point read. The failed
	// read is the cutoff; a sentinel renamed after it is ignored.
	async #claimThenRead(runId: string): Promise<{ claimed: boolean; parsed: ParsedSentinel | null }> {
		if (!this.#deps.registry.claimForDelivery(runId)) return { claimed: false, parsed: null };
		return { claimed: true, parsed: await this.#readSentinel(runId) };
	}

	async onDeadline(runId: string): Promise<void> {
		if (this.#shutdown) return;
		const rec = this.#deps.registry.get(runId);
		if (!rec || !this.#deps.registry.isActive(runId)) return;
		await this.#awaitValidation(runId);
		if (!this.#deps.registry.isActive(runId)) return; // watcher claimed+delivered
		const { claimed, parsed } = await this.#claimThenRead(runId);
		if (!claimed) return; // another handler owns the terminal outcome
		if (parsed) {
			await this.#track(this.#deliver(runId, buildNotification({ runId, outputPath: rec.outputPath, reason: parsed.reason, exitCode: parsed.exit_code }), { reason: parsed.reason, exitCode: parsed.exit_code }));
		} else {
			// The failed point-read is the cutoff.
			await this.#track(this.#deliver(runId, buildDeadlineNotification(runId, rec.outputPath), { reason: "timeout", exitCode: 124 }));
		}
	}

	async onChildExit(runId: string, classification: FailureClassification): Promise<void> {
		if (this.#shutdown) return;
		const rec = this.#deps.registry.get(runId);
		if (!rec || !this.#deps.registry.isActive(runId)) {
			this.#deps.registry.noteProcessStatus(runId, classification);
			return;
		}
		await this.#awaitValidation(runId);
		if (!this.#deps.registry.isActive(runId)) return; // watcher claimed+delivered
		const { claimed, parsed } = await this.#claimThenRead(runId);
		if (!claimed) return;
		if (parsed) {
			await this.#track(this.#deliver(runId, buildNotification({ runId, outputPath: rec.outputPath, reason: parsed.reason, exitCode: parsed.exit_code }), { reason: parsed.reason, exitCode: parsed.exit_code }));
		} else {
			await this.#track(this.#deliver(runId, buildFailureNotification(runId, rec.outputPath, classification), { reason: "failed", exitCode: 1, classification }));
		}
	}

	async shutdown(): Promise<void> {
		this.#shutdown = true;
		await Promise.allSettled([...this.#inFlight]);
	}
}

export function parseSentinel(raw: string, expected: { runId: string; nonce: string }): ParsedSentinel | null {
	if (typeof raw !== "string" || raw.length === 0) return null;
	if (Buffer.byteLength(raw, "utf8") > MAX_SENTINEL_BYTES) return null;
	const keys = topLevelKeys(raw);
	if (!keys || keys.size !== FIELDS.size) return null;
	for (const k of FIELDS) if (!keys.has(k)) return null;
	let obj: unknown;
	try {
		obj = JSON.parse(raw);
	} catch {
		return null;
	}
	if (typeof obj !== "object" || obj === null || Array.isArray(obj)) return null;
	const o = obj as Record<string, unknown>;
	if (o.v !== 1) return null;
	if (typeof o.run_id !== "string" || o.run_id !== expected.runId) return null;
	if (typeof o.nonce !== "string" || o.nonce !== expected.nonce) return null;
	if (typeof o.exit_code !== "number" || !Number.isInteger(o.exit_code) || o.exit_code < -128 || o.exit_code > 255) return null;
	if (o.reason !== "completed" && o.reason !== "timeout") return null;
	// One-way implication: timeout => 124. Completed may carry any in-range code, incl. 124.
	if (o.reason === "timeout" && o.exit_code !== 124) return null;
	return { run_id: o.run_id, nonce: o.nonce, exit_code: o.exit_code, reason: o.reason };
}
