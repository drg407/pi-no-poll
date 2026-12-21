// pi-no-poll-supervise.ts — run an external command, freeze its output,
// publish a sentinel. TypeScript port of pi-no-poll-supervise.py.
//
// The sentinel promises DIRECT-CHILD completion only, not output stability:
// output is captured through pipes whose writable ends are never inherited
// by the command. The snapshot boundary is the supervisor's observation of
// direct-child exit plus a short bounded drain of already-buffered pipe
// data; a descendant that writes after the freeze cannot alter the snapshot.
//
// Exit 0 from this supervisor means only "sentinel published", never
// "verdict valid" — the parent validates the envelope itself. Any failure
// before atomic publication exits non-zero and writes no sentinel.
import { spawn, type ChildProcess } from "node:child_process";
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";

const DRAIN_MS = 50; // bounded post-exit drain of already-buffered pipe data

function fail(msg: string): number {
	console.error(`pi-no-poll-supervise: ${msg}`);
	return 2;
}

interface Options {
	runId: string;
	nonce: string;
	sentinelDir: string;
	timeoutSec: number;
	output: string;
	err: string;
	command: string[];
}

function parseArgs(argv: string[]): Options | null {
	const sep = argv.indexOf("--");
	if (sep === -1) return null;
	const head = argv.slice(0, sep);
	const command = argv.slice(sep + 1);
	if (command.length === 0) return null;
	const get = (flag: string): string | undefined => {
		const i = head.indexOf(flag);
		return i === -1 ? undefined : head[i + 1];
	};
	const runId = get("--run-id"), nonce = get("--nonce"), sentinelDir = get("--sentinel-dir");
	const timeoutRaw = get("--timeout"), output = get("--output"), err = get("--err");
	if (!runId || !nonce || !sentinelDir || !output || !err) return null;
	const timeoutSec = Number(timeoutRaw);
	if (!Number.isFinite(timeoutSec) || timeoutSec <= 0) return null;
	return { runId, nonce, sentinelDir, timeoutSec, output, err, command };
}

function publishAtomic(finalPath: string, data: Buffer): boolean {
	const tmp = `${finalPath}.tmp.${crypto.randomBytes(4).toString("hex")}`;
	let fd: number | null = null;
	try {
		fd = fs.openSync(tmp, "wx", 0o600);
		let written = 0;
		while (written < data.length) written += fs.writeSync(fd, data, written, data.length - written);
		fs.closeSync(fd);
		fd = null;
		fs.renameSync(tmp, finalPath);
		return true;
	} catch (e) {
		if (fd !== null) { try { fs.closeSync(fd); } catch { /* ignore */ } }
		try { fs.unlinkSync(tmp); } catch { /* ignore */ }
		console.error(`pi-no-poll-supervise: publish failed: ${e instanceof Error ? e.message : String(e)}`);
		return false;
	}
}

async function main(): Promise<number> {
	const opts = parseArgs(process.argv.slice(2));
	if (!opts) return fail("expected `--run-id … --timeout … --output … --err … -- <command argv…>`");
	if (!fs.existsSync(opts.sentinelDir) || !fs.statSync(opts.sentinelDir).isDirectory()) {
		return fail(`sentinel dir does not exist: ${opts.sentinelDir}`);
	}

	let child: ChildProcess;
	try {
		child = spawn(opts.command[0], opts.command.slice(1), {
			stdio: ["ignore", "pipe", "pipe"],
			detached: true, // new process group: child is the group leader
		});
	} catch (e) {
		return fail(`command launch failed: ${e instanceof Error ? e.message : String(e)}`);
	}

	const outChunks: Buffer[] = [];
	const errChunks: Buffer[] = [];
	child.stdout?.on("data", (c: Buffer) => outChunks.push(c));
	child.stderr?.on("data", (c: Buffer) => errChunks.push(c));

	let timedOut = false;
	const launchState: { error: Error | null } = { error: null };
	let timer: NodeJS.Timeout | null = null;
	const exited = new Promise<number | null>((resolve) => {
		child.on("error", (e: Error) => { launchState.error = e; resolve(null); });
		child.on("exit", (code) => resolve(code));
	});
	timer = setTimeout(() => {
		timedOut = true;
		if (typeof child.pid === "number") {
			try { process.kill(-child.pid, "SIGKILL"); } catch { /* already gone */ }
		}
	}, opts.timeoutSec * 1000);

	const exitCode = await exited;
	if (timer) clearTimeout(timer);
	if (launchState.error) return fail(`command launch failed: ${launchState.error.message}`);
	// Bounded drain of pipe data that was already buffered at exit
	// observation (descendants still holding the pipe open are excluded).
	await new Promise((r) => setTimeout(r, DRAIN_MS));

	if (timedOut && typeof child.pid === "number") {
		// Group kill already issued; wait briefly for the leader to die.
		try { process.kill(-child.pid, 0); } catch { /* group gone */ }
	}

	const finalOut = path.join(path.dirname(opts.output), `${opts.runId}.final.out`);
	if (!publishAtomic(finalOut, Buffer.concat(outChunks))) return 3;
	const errBytes = Buffer.concat(errChunks);
	if (errBytes.length > 0) {
		try { fs.writeFileSync(opts.err, errBytes); } catch { /* best-effort */ }
	}

	const sentinel = {
		v: 1,
		run_id: opts.runId,
		nonce: opts.nonce,
		exit_code: timedOut ? 124 : exitCode ?? 1,
		reason: timedOut ? "timeout" : "completed",
	};
	return publishAtomic(path.join(opts.sentinelDir, `${opts.runId}.done.json`), Buffer.from(JSON.stringify(sentinel))) ? 0 : 3;
}

process.exit(await main());
