# VERIFIED — judge-notify

Date: 2026-12-20. Model: llamacpp/basalt-glimmer (session driver).

## Automated gates

- `cd ~/.pi/agent/extensions/judge-notify && node --experimental-strip-types test.ts` — 69 passed, 0 failed (parseSentinel hostile inputs, buildNotification, Registry, Coordinator fakes).
- `node --experimental-strip-types test-integration.ts` — 9 passed, 0 failed, 3 consecutive runs (production judge_run_start -> real supervisor -> stub judge -> exactly one templated notification; symlink promptFile rejected; shutdown removes root).
- `python3 ~/.pi/agent/scripts/judge-supervise.selftest.py` — all passed, 5 consecutive runs (exit 0/3/natural 124, timeout group-kill, descendant + setsid snapshot stability, hyphen-leading prompt as single argv, prompt-file validation moved to extension).
- `./node_modules/.bin/tsc --noEmit` (TypeScript 7.1.2) — clean.

## Live acceptance (RPC mode, persistent session)

- agy: `pi-bolt --mode rpc`, prompt to use judge_run_start on live-brief.txt (timeoutMs 240000). Observed `custom` message `judge-notify`: "Judge run run-95af474d completed (exit 0). Inspect and validate .../outputs/run-95af474d.final.out", followed by the model reporting the verdict. notified=True reported=True.
- codex: same driver. Observed notification for run-dd1704e9 completed (exit 0); model reported verdict. notified=True reported=True.

## Known limits (documented in plan v4)

- Sentinel promises direct-child completion only; a descendant that writes after the freeze is excluded by pipe capture, but a setsid descendant that writes before the freeze may be included (snapshot is best-effort at the exit-observation boundary).
- `pi.sendMessage` enqueue semantics unverified: at most one send attempt per claim by default (no retry on ambiguous errors).
