// Self-test for pi-no-poll-supervise.ts. Run:
//   node --experimental-strip-types scripts/pi-no-poll-supervise.selftest.ts
// Exits non-zero on any failure. Stub commands are written to a temp dir.
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

const SUP = path.join(path.dirname(fileURLToPath(import.meta.url)), "pi-no-poll-supervise.ts");
const failures: string[] = [];

function check(name: string, cond: boolean, detail = ""): void {
	if (cond) console.log(`  ok   ${name}`);
	else { failures.push(name); console.log(`  FAIL ${name}  ${detail}`); }
}

function runSup(args: string[], timeoutMs = 20000) {
	return spawnSync("node", ["--experimental-strip-types", SUP, ...args], { encoding: "utf8", timeout: timeoutMs });
}

function makeStub(d: string, name: string, body: string): string {
	const p = path.join(d, name);
	fs.writeFileSync(p, "#!/bin/sh\n" + body);
	fs.chmodSync(p, 0o755);
	return p;
}

function baseArgs(d: string, runId: string, timeout = 10): [string[], string] {
	const sentinelDir = path.join(d, "sentinels");
	fs.mkdirSync(sentinelDir, { recursive: true });
	return [["--run-id", runId, "--nonce", "nonce-1", "--sentinel-dir", sentinelDir,
		"--timeout", String(timeout), "--output", path.join(d, `${runId}.final.out`), "--err", path.join(d, `${runId}.err`)], sentinelDir];
}

function readSentinel(sdir: string, runId: string): Record<string, unknown> | null {
	const p = path.join(sdir, `${runId}.done.json`);
	return fs.existsSync(p) ? JSON.parse(fs.readFileSync(p, "utf8")) : null;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const d = fs.mkdtempSync(path.join(os.tmpdir(), "pi-no-poll-selftest-"));
try {
	// exit 0
	const stub = makeStub(d, "stub-ok.sh", "echo hello-world; exit 0\n");
	const [args, sdir] = baseArgs(d, "r-ok");
	const r = runSup([...args, "--", stub]);
	const s = readSentinel(sdir, "r-ok");
	check("exit 0 -> supervisor exit 0", r.status === 0, r.stderr?.slice(-200) ?? "");
	check("exit 0 -> sentinel completed/0", JSON.stringify(s) === JSON.stringify({ v: 1, run_id: "r-ok", nonce: "nonce-1", exit_code: 0, reason: "completed" }), JSON.stringify(s));
	check("exit 0 -> final.out has output", fs.readFileSync(path.join(d, "r-ok.final.out"), "utf8") === "hello-world\n");
	check("no .tmp left", fs.readdirSync(sdir).every((n) => !n.includes(".tmp.")));
	// exit 3
	const stub3 = makeStub(d, "stub-3.sh", "echo bad; exit 3\n");
	const [args3, sdir3] = baseArgs(d, "r-3");
	runSup([...args3, "--", stub3]);
	const s3 = readSentinel(sdir3, "r-3");
	check("exit 3 -> completed/3", s3?.exit_code === 3 && s3?.reason === "completed", JSON.stringify(s3));
	// natural 124
	const stub124 = makeStub(d, "stub-124.sh", "exit 124\n");
	const [args124, sdir124] = baseArgs(d, "r-124");
	runSup([...args124, "--", stub124]);
	const s124 = readSentinel(sdir124, "r-124");
	check("natural 124 -> completed/124 (not timeout)", s124?.exit_code === 124 && s124?.reason === "completed", JSON.stringify(s124));
	// timeout: group kill
	const stubSlow = makeStub(d, "stub-slow.sh", "sleep 30; exit 0\n");
	const [argsTo, sdirTo] = baseArgs(d, "r-to", 2);
	const t0 = Date.now();
	const rTo = runSup([...argsTo, "--", stubSlow], 15000);
	const dt = Date.now() - t0;
	const sTo = readSentinel(sdirTo, "r-to");
	check("timeout -> sentinel timeout/124", sTo?.reason === "timeout" && sTo?.exit_code === 124, JSON.stringify(sTo));
	check("timeout returns promptly (<10s)", dt < 10000, `${dt}ms`);
	check("timeout supervisor exit 0 (published)", rTo.status === 0, rTo.stderr?.slice(-200) ?? "");
	// descendant holding output open: exits 0, background writer must not be captured
	const stubDesc = makeStub(d, "stub-desc.sh", "(sleep 5; echo DESC-LATE) &\nexit 0\n");
	const [argsDesc, sdirDesc] = baseArgs(d, "r-desc");
	runSup([...argsDesc, "--", stubDesc]);
	const finalDesc = fs.existsSync(path.join(d, "r-desc.final.out")) ? fs.readFileSync(path.join(d, "r-desc.final.out"), "utf8") : "<missing>";
	check("descendant output not in snapshot", !finalDesc.includes("DESC-LATE"), JSON.stringify(finalDesc));
	// setsid descendant appends after direct-child exit
	const stubSS = makeStub(d, "stub-setsid.sh", "setsid sh -c 'sleep 0.3; echo SETSID-LATE' &\nexit 0\n");
	const [argsSS, sdirSS] = baseArgs(d, "r-ss");
	runSup([...argsSS, "--", stubSS]);
	await sleep(600);
	const finalSS = fs.existsSync(path.join(d, "r-ss.final.out")) ? fs.readFileSync(path.join(d, "r-ss.final.out"), "utf8") : "<missing>";
	check("setsid append after freeze not in snapshot", !finalSS.includes("SETSID-LATE"), JSON.stringify(finalSS));
	// hyphen-leading argv element arrives as single argv element
	const stubArgv = makeStub(d, "stub-argv.sh", 'printf "<%s>" "$@"\n');
	const [argsDash, sdirDash] = baseArgs(d, "r-dash");
	runSup([...argsDash, "--", stubArgv, "--", "-not-a-flag brief"]);
	const outDash = fs.existsSync(path.join(d, "r-dash.final.out")) ? fs.readFileSync(path.join(d, "r-dash.final.out"), "utf8") : "<missing>";
	check("prompt starting with '-' arrives as single argv element", outDash.includes("<--><-not-a-flag brief>"), JSON.stringify(outDash));
	// large output (200KB > pipe buffer): capture must not lose bytes
	const stubBig = makeStub(d, "stub-big.sh", "head -c 200000 /dev/zero | tr '\\0' 'x'; echo; exit 0\n");
	const [argsBig, sdirBig] = baseArgs(d, "r-big");
	runSup([...argsBig, "--", stubBig]);
	const finalBig = fs.existsSync(path.join(d, "r-big.final.out")) ? fs.readFileSync(path.join(d, "r-big.final.out")) : Buffer.alloc(0);
	check("large output captured completely", finalBig.length === 200001, `got ${finalBig.length} bytes`);
	// timeout group-kill: descendant in the same group must be killed
	const marker = path.join(d, "descendant-ran.marker");
	const stubGroup = makeStub(d, "stub-group.sh", `(sleep 1; echo ran > ${marker}) &\nsleep 30\nexit 0\n`);
	const [argsGroup, sdirGroup] = baseArgs(d, "r-group", 1);
	runSup([...argsGroup, "--", stubGroup], 15000);
	await sleep(1500);
	check("timeout kills descendant in group", !fs.existsSync(marker), "descendant wrote marker after timeout");
	// delayed write before direct-child exit must be captured
	const stubDelay = makeStub(d, "stub-delay.sh", "echo first; sleep 0.3; echo second; exit 0\n");
	const [argsDelay, sdirDelay] = baseArgs(d, "r-delay");
	runSup([...argsDelay, "--", stubDelay]);
	const finalDelay = fs.readFileSync(path.join(d, "r-delay.final.out"), "utf8");
	check("delayed write before exit captured", finalDelay === "first\nsecond\n", JSON.stringify(finalDelay));
	// signal-killed child preserves negative signal code
	const stubSig = makeStub(d, "stub-sig.sh", "kill -TERM $$\n");
	const [argsSig, sdirSig] = baseArgs(d, "r-sig");
	runSup([...argsSig, "--", stubSig]);
	const sSig = readSentinel(sdirSig, "r-sig");
	check("signal kill -> completed/-15", sSig?.exit_code === -15 && sSig?.reason === "completed", JSON.stringify(sSig));
	// setsid descendant via python3 (macOS has no setsid binary): must have run, yet not contaminate
	const ssMarker = path.join(d, "setsid-ran.marker");
	const stubSS2 = makeStub(d, "stub-ss2.sh", `python3 -c "import os,time; os.setsid(); open('${ssMarker}','w').write('ran'); time.sleep(0.3); print('SETSID-LATE', flush=True)" &\nexit 0\n`);
	const [argsSS2, sdirSS2] = baseArgs(d, "r-ss2");
	runSup([...argsSS2, "--", stubSS2]);
	await sleep(700);
	check("setsid descendant actually ran (marker)", fs.existsSync(ssMarker), "marker missing - test would be vacuous");
	const finalSS2 = fs.existsSync(path.join(d, "r-ss2.final.out")) ? fs.readFileSync(path.join(d, "r-ss2.final.out"), "utf8") : "<missing>";
	check("setsid descendant output not in snapshot", !finalSS2.includes("SETSID-LATE"), JSON.stringify(finalSS2));
	// missing binary -> no sentinel, nonzero
	const [argsMiss, sdirMiss] = baseArgs(d, "r-missing");
	const rMiss = runSup([...argsMiss, "--", "/nonexistent/judge-binary"]);
	check("missing binary -> nonzero, no sentinel", rMiss.status !== 0 && readSentinel(sdirMiss, "r-missing") === null, rMiss.stderr?.slice(-200) ?? "");
} finally {
	fs.rmSync(d, { recursive: true, force: true });
}
console.log(failures.length ? `\n${failures.length} failures` : "\nall supervisor self-tests passed");
process.exit(failures.length ? 1 : 0);
