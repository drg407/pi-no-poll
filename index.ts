// pi-no-poll — event-driven completion for external CLI judges (agy, codex).
// A watcher on a private sentinel directory injects a fixed-template message
// when a supervised judge run publishes its sentinel. Sentinel content is
// never injected as a prompt; judge output is read (and validated) by the
// parent agent as untrusted data.
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as crypto from "node:crypto";
import { spawn, type ChildProcess } from "node:child_process";
import { fileURLToPath } from "node:url";
import { Type } from "typebox";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Registry, Coordinator, isValidTimeoutMs, watchdogDeadline, RECOVERY_DELAY_MS, type FailureClassification } from "./core.ts";

const GRACE_MS = 30_000;
const SUPERVISOR_DEFAULT = ["node", "--experimental-strip-types", path.join(path.dirname(fileURLToPath(import.meta.url)), "scripts", "pi-no-poll-supervise.ts")];

export interface LaunchDeps {
	supervisorArgv: string[];
	// Build the judge argv from the (already read) prompt. Real judges only;
	// tests inject a stub builder.
	buildJudgeArgv: (judge: "agy" | "codex", prompt: string, timeoutMs: number) => string[];
}

export function defaultBuildJudgeArgv(judge: "agy" | "codex", prompt: string, timeoutMs: number): string[] {
	// `--` binds the prompt as a positional, so option-looking prompt text
	// cannot reach the CLI's option parser.
	if (judge === "agy") {
		return ["agy", "-p", prompt, "--output-format", "json", "--model", "gemini-4-neon-medium", "--print-timeout", `${Math.ceil(timeoutMs / 1000)}m`]; // prompt is the -p value (agy has no -- terminator)
	}
	return ["codex", "exec", "--sandbox", "read-only", "--skip-git-repo-check", "-C", process.cwd(), "--", prompt];
}

async function readPromptFile(promptFile: string): Promise<string> {
	if (!path.isAbsolute(promptFile)) throw new Error("promptFile must be an absolute path");
	const handle = await fs.promises.open(promptFile, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
	try {
		const st = await handle.stat();
		if (!st.isFile()) throw new Error("promptFile is not a regular file");
		const chunks: Buffer[] = [];
		let total = 0;
		for (;;) {
			const buf = Buffer.alloc(65536);
			const { bytesRead } = await handle.read(buf, 0, 65536, null);
			if (bytesRead === 0) break;
			total += bytesRead;
			if (total > 1024 * 1024) throw new Error("promptFile exceeds 1 MiB cap");
			chunks.push(buf.subarray(0, bytesRead));
		}
		return Buffer.concat(chunks).toString("utf8");
	} finally {
		await handle.close().catch(() => {});
	}
}

export function createJudgeNotify(pi: ExtensionAPI, deps: Partial<LaunchDeps> = {}): void {
	const supervisorArgv = deps.supervisorArgv ?? SUPERVISOR_DEFAULT;
	const buildJudgeArgv = deps.buildJudgeArgv ?? defaultBuildJudgeArgv;

	let registry = new Registry();
	let coordinator: Coordinator | null = null;
	let rootDir = "";
	let sentinelDir = "";
	let outputsDir = "";
	let watcher: fs.FSWatcher | null = null;
	const children = new Map<string, ChildProcess>();
	const timers = new Map<string, NodeJS.Timeout>();

	const openSentinel = async (runId: string): Promise<{ raw: string } | null> => {
		const filePath = path.join(sentinelDir, `${runId}.done.json`);
		let handle: Awaited<ReturnType<typeof fs.promises.open>> | null = null;
		try {
			handle = await fs.promises.open(filePath, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
			const st = await handle.stat();
			if (!st.isFile()) return null;
			const buf = Buffer.alloc(513);
			const { bytesRead } = await handle.read(buf, 0, 513, 0);
			if (bytesRead > 512) return null;
			return { raw: buf.subarray(0, bytesRead).toString("utf8") };
		} catch {
			return null;
		} finally {
			if (handle) await handle.close().catch(() => {});
		}
	};

	const armWatchdog = (runId: string, startedAtMs: number, timeoutMs: number) => {
		const deadline = watchdogDeadline(startedAtMs, timeoutMs, GRACE_MS);
		const timer = setTimeout(() => {
			timers.delete(runId);
			void coordinator?.onDeadline(runId);
		}, Math.max(0, deadline - Date.now()));
		timer.unref?.();
		timers.set(runId, timer);
		// Recovery check after the deadline: if delivery failed (undelivered),
		// onRecovery redelivers with a bounded attempt cap. If the run is
		// active/consumed this is a no-op.
		const recovery = setTimeout(() => {
			void coordinator?.onRecovery(runId);
		}, Math.max(0, deadline + RECOVERY_DELAY_MS - Date.now()));
		recovery.unref?.();
		timers.set(`recovery:${runId}`, recovery);
	};

	// Shared launch core: register the run, spawn the supervisor with the
	// given argv as data (execve, no shell), arm the watchdog. Returns the
	// tool result; callers resolve the argv (judge preset or raw command).
	const startRun = (argv: string[], timeoutMs: number): { content: [{ type: "text"; text: string }]; details: Record<string, unknown> } => {
		if (!coordinator) {
			return { content: [{ type: "text", text: "pi-no-poll not started (no session_start)" }], details: { ok: false } };
		}
		const runId = `run-${crypto.randomBytes(4).toString("hex")}`;
		const nonce = crypto.randomBytes(12).toString("hex");
		const outputPath = path.join(outputsDir, `${runId}.final.out`); // supervisor publishes the snapshot here
		const startedAtMs = Date.now();
		if (!registry.register({ runId, nonce, outputPath, timeoutMs, startedAtMs })) {
			return { content: [{ type: "text", text: `run registration failed for ${runId}` }], details: { ok: false } };
		}
		let child: ChildProcess;
		try {
			child = spawn(supervisorArgv[0], [
				...supervisorArgv.slice(1),
				"--run-id", runId,
				"--nonce", nonce,
				"--sentinel-dir", sentinelDir,
				"--timeout", String(timeoutMs / 1000),
				"--output", outputPath,
				"--err", `${outputPath}.err`,
				"--", ...argv,
			], { stdio: ["ignore", "pipe", "pipe"] });
		} catch (err) {
			registry.abortLaunch(runId);
			return { content: [{ type: "text", text: `run launch failed (sync spawn): ${err instanceof Error ? err.message : String(err)}` }], details: { ok: false } };
		}
		child.stdout?.resume();
		child.stderr?.resume();
		children.set(runId, child);
		const onTermination = (classification: FailureClassification) => {
			timers.get(runId) && (clearTimeout(timers.get(runId)!), timers.delete(runId));
			void coordinator?.onChildExit(runId, classification);
		};
		child.on("error", () => onTermination("launch_error"));
		child.on("exit", (code, signal) => {
			children.delete(runId);
			const rec = timers.get(`recovery:${runId}`);
			if (rec) { clearTimeout(rec); timers.delete(`recovery:${runId}`); }
			onTermination(signal !== null ? "supervisor_killed" : code !== 0 ? "supervisor_exit_error" : "supervisor_exit_no_sentinel");
		});
		armWatchdog(runId, startedAtMs, timeoutMs);
		return {
			// ok/runId/outputPath in the text too: the model-visible tool
			// result may drop `details`, and the parent needs them to
			// match the wakeup without a details channel.
			content: [{ type: "text", text: `ok=true runId=${runId} outputPath=${outputPath}; run started (${argv[0]}); notification will arrive when it finishes. Do not poll.` }],
			details: { ok: true, runId, outputPath },
		};
	};

	pi.on("session_start", async () => {
		if (watcher) { try { watcher.close(); } catch { /* already closed */ } watcher = null; }
		if (rootDir) await fs.promises.rm(rootDir, { recursive: true, force: true }).catch(() => {});
		registry = new Registry();
		children.clear();
		rootDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "pi-no-poll-"));
		sentinelDir = path.join(rootDir, "sentinels");
		outputsDir = path.join(rootDir, "outputs");
		await fs.promises.mkdir(sentinelDir, { recursive: true, mode: 0o700 });
		await fs.promises.mkdir(outputsDir, { recursive: true, mode: 0o700 });
		coordinator = new Coordinator({
			registry,
			openSentinel,
			send: async (msg) => {
				await pi.sendMessage({ customType: "pi-no-poll", content: msg, display: true }, { triggerTurn: true });
			},
			unlink: async (runId) => {
				await fs.promises.unlink(path.join(sentinelDir, `${runId}.done.json`)).catch(() => {});
			},
			now: () => Date.now(),
			setTimer: (fn, ms) => setTimeout(fn, ms),
		});
		watcher = fs.watch(sentinelDir, () => {
			// Scan, don't trust the event payload: find any .done.json and let
			// the coordinator decide (claim gate keeps this single-flight).
			void fs.promises.readdir(sentinelDir).then((names) => {
				for (const name of names) {
					if (name.endsWith(".done.json")) void coordinator?.onWatchEvent(name.slice(0, -".done.json".length));
				}
			}).catch(() => {});
		});
	});

	pi.on("session_shutdown", async () => {
		try { watcher?.close(); } catch { /* already closed */ }
		watcher = null;
		for (const t of timers.values()) clearTimeout(t);
		timers.clear();
		// Terminate active supervisors so judges do not outlive the session
		// (judge process groups may still be orphaned — documented limit).
		for (const child of children.values()) {
			try { child.kill("SIGKILL"); } catch { /* already exited */ }
		}
		children.clear();
		await coordinator?.shutdown();
		// Remove owned files recursively (not only-if-empty): late supervisor
		// publication lands in a removed dir and fails loudly there instead.
		await fs.promises.rm(rootDir, { recursive: true, force: true }).catch(() => {});
	});

	pi.registerTool({
		name: "judge_run_start",
		annotations: { destructiveHint: true, readOnlyHint: false, openWorldHint: true },
		label: "Start supervised judge run",
		description: "Preset launcher: run an agy or codex judge on a prompt file through pi-no-poll-supervise.ts. Returns immediately; notifies via sentinel when it finishes. Do not poll. For non-judge commands use run_start.",
		parameters: Type.Object({
			judge: Type.Union([Type.Literal("agy"), Type.Literal("codex")]),
			promptFile: Type.String({ description: "Absolute path to a regular file containing the judge prompt" }),
			timeoutMs: Type.Number({ description: "Judge timeout in milliseconds (> 0)" }),
		}),
		async execute(_toolCallId, params, _signal, _onUpdate, _ctx) {
			const { judge, promptFile, timeoutMs } = params as { judge: "agy" | "codex"; promptFile: string; timeoutMs: number };
			if (!isValidTimeoutMs(timeoutMs)) {
				return { content: [{ type: "text", text: `invalid timeoutMs: ${timeoutMs} (must be 1..86400000 ms)` }], details: { ok: false } };
			}
			let prompt: string;
			try {
				prompt = await readPromptFile(promptFile);
			} catch (err) {
				return { content: [{ type: "text", text: `promptFile unreadable: ${err instanceof Error ? err.message : String(err)}` }], details: { ok: false } };
			}
			return startRun(buildJudgeArgv(judge, prompt, timeoutMs), timeoutMs);
		},
	});

	pi.registerTool({
		name: "run_start",
		annotations: { destructiveHint: true, readOnlyHint: false, openWorldHint: true },
		label: "Start supervised run",
		description: "Run any external command through pi-no-poll-supervise.ts. argv is passed as data (execve, no shell); the run notifies via sentinel when it finishes. Do not poll.",
		parameters: Type.Object({
			argv: Type.Array(Type.String(), { description: "Full argv, argv[0] is the executable (e.g. ['npm', 'test'] or ['/path/to/script.sh'])" }),
			timeoutMs: Type.Number({ description: "Timeout in milliseconds (1..86400000)" }),
		}),
		async execute(_toolCallId, params, _signal, _onUpdate, _ctx) {
			const { argv, timeoutMs } = params as { argv: unknown; timeoutMs: number };
			if (!Array.isArray(argv) || argv.length === 0 || argv.some((a) => typeof a !== "string") || (argv[0] as string).length === 0) {
				return { content: [{ type: "text", text: "invalid argv: must be a non-empty array of strings with a non-empty argv[0]" }], details: { ok: false } };
			}
			if (!isValidTimeoutMs(timeoutMs)) {
				return { content: [{ type: "text", text: `invalid timeoutMs: ${timeoutMs} (must be 1..86400000 ms)` }], details: { ok: false } };
			}
			return startRun(argv as string[], timeoutMs);
		},
	});

	pi.registerTool({
		name: "shell_start",
		label: "Start supervised shell command",
		description: "Run a shell command string through pi-no-poll-supervise.ts (sh -c, raw argv handoff). Returns immediately; notifies via sentinel when it finishes. Do not poll. For argv-style commands use run_start.",
		promptGuidelines: ["Use shell_start for long-running shell commands (pipes, redirects, && chains) instead of bash, so the turn is not blocked; it notifies when done. Use run_start for argv-style commands."],
		annotations: { destructiveHint: true, readOnlyHint: false, openWorldHint: true },
		parameters: Type.Object({
			command: Type.String({ description: "Shell command string, executed as sh -c <command>" }),
			timeoutMs: Type.Number({ description: "Timeout in milliseconds (1..86400000)" }),
		}),
		async execute(_toolCallId, params, _signal, _onUpdate, _ctx) {
			const { command, timeoutMs } = params as { command: string; timeoutMs: number };
			if (typeof command !== "string" || command.trim().length === 0) {
				return { content: [{ type: "text", text: "invalid command: must be a non-empty string" }], details: { ok: false } };
			}
			if (!isValidTimeoutMs(timeoutMs)) {
				return { content: [{ type: "text", text: `invalid timeoutMs: ${timeoutMs} (must be 1..86400000 ms)` }], details: { ok: false } };
			}
			return startRun(["sh", "-c", command], timeoutMs);
		},
	});

	pi.registerTool({
		name: "run_status",
		label: "Run status",
		description: "List retained outcomes for supervised runs this session (including undelivered ones).",
		parameters: Type.Object({}),
		async execute() {
			const runs: Record<string, unknown> = {};
			for (const rec of registry.all()) runs[rec.runId] = { state: rec.state, outcome: rec.outcome ?? null, processStatus: rec.processStatus ?? null, outputPath: rec.outputPath };
			return { content: [{ type: "text", text: JSON.stringify(runs) }], details: { runs } };
		},
	});
}

export default function (pi: ExtensionAPI): void {
	createJudgeNotify(pi);
}
