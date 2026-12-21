// Integration test: production judge_run_start handler -> real supervisor ->
// stub judge -> sentinel -> exactly one templated notification.
// Run: node --experimental-strip-types test-integration.ts
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { createJudgeNotify } from "./index.ts";

let pass = 0, fail = 0;
function check(name: string, cond: boolean, detail = "") {
	if (cond) pass++;
	else { fail++; console.log(`  FAIL ${name}${detail ? `  [${detail}]` : ""}`); }
}
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function makeFakePi() {
	const handlers = new Map<string, Array<(e: unknown, ctx: unknown) => Promise<void>>>();
	const tools = new Map<string, any>();
	const messages: string[] = [];
	const pi: any = {
		on: (ev: string, fn: any) => { handlers.set(ev, [...(handlers.get(ev) ?? []), fn]); },
		registerTool: (def: any) => { tools.set(def.name, def); },
		sendMessage: async (msg: { content: string }) => { messages.push(msg.content); },
	};
	return { pi, handlers, tools, messages };
}

const tmp = await fs.promises.mkdtemp(path.join(os.tmpdir(), "jn-int-"));
const stub = path.join(tmp, "stub-judge.sh");
await fs.promises.writeFile(stub, "#!/bin/sh\necho FINAL: APPROVED - stub verdict\nexit 0\n");
await fs.promises.chmod(stub, 0o755);
const promptFile = path.join(tmp, "prompt.txt");
await fs.promises.writeFile(promptFile, "review this please");

const beforeTmp = new Set(fs.readdirSync(os.tmpdir()).filter((n) => n.startsWith("pi-no-poll-")));
const fake = makeFakePi();
createJudgeNotify(fake.pi, {
	supervisorArgv: ["node", "--experimental-strip-types", path.join(path.dirname(fileURLToPath(import.meta.url)), "scripts", "pi-no-poll-supervise.ts")],
	buildJudgeArgv: () => [stub],
});
for (const fn of fake.handlers.get("session_start") ?? []) await fn({}, {});

const tool = fake.tools.get("judge_run_start");
const res = await tool.execute("call-1", { judge: "codex", promptFile, timeoutMs: 20000 }, undefined, undefined, {});
check("judge_run_start returns started", res.details?.ok === true && typeof res.details?.runId === "string", JSON.stringify(res.details));
const runId = res.details.runId as string;

// Wait for the watcher-driven notification (bounded; this is the harness
// under test, not a polling agent).
let waited = 0;
while (fake.messages.length === 0 && waited < 10000) { await sleep(100); waited += 100; }
check("exactly one notification arrives", fake.messages.length === 1, `got ${fake.messages.length} after ${waited}ms`);
check("notification is templated with run_id", fake.messages[0]?.includes(runId) ?? false);
check("notification does not echo sentinel content", !fake.messages[0]?.includes("nonce") && !fake.messages[0]?.includes("FINAL:"));
check("output path in notification exists", fake.messages.length === 1 && fs.existsSync((fake.messages[0].match(/Inspect and validate (\S+)/)?.[1] ?? "").replace(/\.$/, "")), fake.messages[0] ?? "<none>");

const statusTool = fake.tools.get("run_status");
const statusRes = await statusTool.execute("call-2", {}, undefined, undefined, {});
const runs = JSON.parse(statusRes.content[0].text);
check("run_status retains outcome for terminal run", runs[runId]?.state === "consumed" && runs[runId]?.outcome?.reason === "completed", JSON.stringify(runs));

// prompt-file validation: symlink rejected, no launch
const link = path.join(tmp, "prompt-link.txt");
await fs.promises.symlink(promptFile, link);
const badRes = await tool.execute("call-3", { judge: "codex", promptFile: link, timeoutMs: 20000 }, undefined, undefined, {});
check("symlink promptFile rejected", badRes.details?.ok === false, JSON.stringify(badRes.details));
check("no extra notification after rejected launch", fake.messages.length === 1);

// generic run_start: raw argv through the supervisor, no prompt file
{
	const fake = makeFakePi();
	createJudgeNotify(fake.pi, { supervisorArgv: ["node", "--experimental-strip-types", path.join(path.dirname(fileURLToPath(import.meta.url)), "scripts", "pi-no-poll-supervise.ts")] });
	for (const fn of fake.handlers.get("session_start") ?? []) await fn({}, {});
	const res = await fake.tools.get("run_start").execute("g-1", { argv: [stub], timeoutMs: 30000 }, undefined, undefined, {});
	check("generic run_start starts", res.details?.ok === true, JSON.stringify(res.details));
	let gw = 0; while (fake.messages.length === 0 && gw < 10000) { await sleep(100); gw += 100; }
	check("generic run_start notifies exactly once", fake.messages.length === 1, `got ${fake.messages.length} after ${gw}ms`);
	const bad = await fake.tools.get("run_start").execute("g-2", { argv: [], timeoutMs: 1000 }, undefined, undefined, {});
	check("generic run_start rejects empty argv", bad.details?.ok === false, JSON.stringify(bad.details));
	const bad2 = await fake.tools.get("run_start").execute("g-3", { argv: ["", "x"], timeoutMs: 1000 }, undefined, undefined, {});
	check("generic run_start rejects empty executable", bad2.details?.ok === false, JSON.stringify(bad2.details));
	const statusRes = await fake.tools.get("run_status").execute("g-4", {}, undefined, undefined, {});
	check("run_status lists runs", statusRes.details?.runs != null && Object.keys(statusRes.details.runs).length >= 1, JSON.stringify(statusRes.details));
	for (const fn of fake.handlers.get("session_shutdown") ?? []) await fn({}, {});
}

// generic run_start: multi-element argv forwarded verbatim, nonzero exit retained
{
	const fake = makeFakePi();
	createJudgeNotify(fake.pi, { supervisorArgv: ["node", "--experimental-strip-types", path.join(path.dirname(fileURLToPath(import.meta.url)), "scripts", "pi-no-poll-supervise.ts")] });
	for (const fn of fake.handlers.get("session_start") ?? []) await fn({}, {});
	const echoStub = path.join(tmp, "echo-argv.sh");
	await fs.promises.writeFile(echoStub, '#!/bin/sh\nprintf "<%s>" "$@"\nexit 3\n');
	await fs.promises.chmod(echoStub, 0o755);
	const res = await fake.tools.get("run_start").execute("m-1", { argv: [echoStub, "--flag", "sp ace", "-x"], timeoutMs: 30000 }, undefined, undefined, {});
	check("multi-arg run_start starts", res.details?.ok === true, JSON.stringify(res.details));
	let mw = 0; while (fake.messages.length === 0 && mw < 10000) { await sleep(100); mw += 100; }
	check("multi-arg run_start notifies once", fake.messages.length === 1, `got ${fake.messages.length}`);
	const statusRes = await fake.tools.get("run_status").execute("m-2", {}, undefined, undefined, {});
	const runs = statusRes.details?.runs ?? {};
	const rec = runs[res.details.runId as string] as any;
	check("multi-arg output forwarded verbatim", rec?.outputPath && fs.readFileSync(rec.outputPath, "utf8") === "<--flag><sp ace><-x>", rec?.outputPath ? fs.readFileSync(rec.outputPath, "utf8") : "<no outputPath>");
	check("nonzero exit retained in run_status", rec?.outcome?.exitCode === 3 && rec?.outcome?.reason === "completed", JSON.stringify(rec?.outcome));
	for (const fn of fake.handlers.get("session_shutdown") ?? []) await fn({}, {});
}

// shell_start: sh -c command string through the supervisor, non-blocking
{
	const fake = makeFakePi();
	createJudgeNotify(fake.pi, { supervisorArgv: ["node", "--experimental-strip-types", path.join(path.dirname(fileURLToPath(import.meta.url)), "scripts", "pi-no-poll-supervise.ts")] });
	for (const fn of fake.handlers.get("session_start") ?? []) await fn({}, {});
	const t0 = Date.now();
	const res = await fake.tools.get("shell_start").execute("s-1", { command: "echo alpha | tr a z && echo done", timeoutMs: 30000 }, undefined, undefined, {});
	const elapsed = Date.now() - t0;
	check("shell_start returns immediately", elapsed < 2000 && res.details?.ok === true, `${elapsed}ms ${JSON.stringify(res.details)}`);
	let sw = 0; while (fake.messages.length === 0 && sw < 10000) { await sleep(100); sw += 100; }
	check("shell_start notifies exactly once", fake.messages.length === 1, `got ${fake.messages.length}`);
	const statusRes = await fake.tools.get("run_status").execute("s-2", {}, undefined, undefined, {});
	const rec = (statusRes.details?.runs ?? {})[res.details.runId as string] as any;
	check("shell_start pipeline output captured", rec?.outputPath && fs.readFileSync(rec.outputPath, "utf8") === "zlphz\ndone\n", rec?.outputPath ? JSON.stringify(fs.readFileSync(rec.outputPath, "utf8")) : "<no outputPath>");
	const bad = await fake.tools.get("shell_start").execute("s-3", { command: "   ", timeoutMs: 1000 }, undefined, undefined, {});
	check("shell_start rejects blank command", bad.details?.ok === false, JSON.stringify(bad.details));
	for (const fn of fake.handlers.get("session_shutdown") ?? []) await fn({}, {});
}

// shutdown terminates active supervisors (slow stub still running)
const slowStub = path.join(tmp, "slow-judge.sh");
await fs.promises.writeFile(slowStub, "#!/bin/sh\nsleep 30\nexit 0\n");
await fs.promises.chmod(slowStub, 0o755);
const slowFake = makeFakePi();
createJudgeNotify(slowFake.pi, {
	supervisorArgv: ["node", "--experimental-strip-types", path.join(path.dirname(fileURLToPath(import.meta.url)), "scripts", "pi-no-poll-supervise.ts")],
	buildJudgeArgv: () => [slowStub],
});
for (const fn of slowFake.handlers.get("session_start") ?? []) await fn({}, {});
const slowRes = await slowFake.tools.get("judge_run_start").execute("slow-1", { judge: "codex", promptFile, timeoutMs: 60000 }, undefined, undefined, {});
check("slow run starts", slowRes.details?.ok === true, JSON.stringify(slowRes.details));
const slowId = slowRes.details.runId as string;
for (const fn of slowFake.handlers.get("session_shutdown") ?? []) await fn({}, {});
await sleep(300);
const { execSync } = await import("node:child_process");
const stillAlive = (() => { try { execSync(`pgrep -f "pi-no-poll-supervise.ts.*--run-id ${slowId}"`); return true; } catch { return false; } })();
check("shutdown kills active supervisor", !stillAlive, `supervisor for ${slowId} still running`);

for (const fn of fake.handlers.get("session_shutdown") ?? []) await fn({}, {});
check("shutdown removes its sentinel root", fs.readdirSync(os.tmpdir()).filter((n) => n.startsWith("pi-no-poll-")).every((n) => beforeTmp.has(n)));

await fs.promises.rm(tmp, { recursive: true, force: true });
console.log(`\n${pass} passed, ${fail} failed`);
if (fail > 0) process.exit(1);
