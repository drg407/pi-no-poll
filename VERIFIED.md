# VERIFIED — pi-no-poll

Date: 2026-12-21 (updated 2026-12-21: recovery redelivery). Model: llamacpp/basalt-glimmer (session driver).
Repo: https://github.com/drg407/pi-no-poll. All commands run from
`~/Developer/pi/pi-no-poll` against this tree.

## Automated gates

- `node --experimental-strip-types test.ts` — 86 passed, 0 failed (parseSentinel
  hostile inputs, buildNotification, Registry, Coordinator fakes, delivery
  recovery: first send failure → undelivered → bounded redelivery of the same
  message, capped at 3 total attempts; recovery is a no-op on active/consumed/
  unknown runs).
- `node --experimental-strip-types test-integration.ts` — 24 passed, 0 failed
  (production judge_run_start / run_start / shell_start handlers → real TS
  supervisor → stub judge → exactly one templated notification; symlink
  promptFile rejected; shutdown kills active supervisors).
- `npm run test:supervisor` (TS supervisor selftest) — all passed, 5 consecutive
  runs (exit 0/3/natural 124/signal -15, timeout group-kill with descendant
  marker, descendant + setsid snapshot stability, delayed write, hyphen-leading
  prompt as single argv, 200 KB capture).
- `./node_modules/.bin/tsc --noEmit` (TypeScript 7.1.2) — clean.

## Live acceptance (RPC mode, persistent session)

- agy via `judge_run_start` (timeoutMs 240000): observed `custom` message
  `pi-no-poll`: "Run run-<id> completed (exit 0). Inspect and validate
  .../outputs/run-<id>.final.out", followed by the model reporting the verdict.
  notified=True reported=True.

## Delivery semantics

- One send attempt per claim; a lost notification (send failure → undelivered,
  outcome retained in `run_status`) is recovered by a bounded redelivery of the
  same message (max 3 total attempts, 30 s apart, armed at deadline + 30 s).
  `pi.sendMessage` enqueue semantics are unverified, so a rejection may follow
  an already-enqueued message; the parent dedups by runId, making a duplicate
  wake harmless. Launch results carry `ok=true runId=… outputPath=…` in the
  model-visible content text, not only in `details`.
- Supervisor exit 0 means only "sentinel published", never "verdict valid".

## Known limits (documented in PLAN-judge-notify.md v4)

- Sentinel promises direct-child completion only; a descendant that writes
  after the freeze is excluded (freeze at exit observation), but the boundary
  is the supervisor's observation instant, not a proof no descendant ever writes.
- `run_start` / `shell_start` / `judge_run_start` execute arbitrary commands
  with host permissions, like `bash`; name-based permission gates must match
  these tool names too (see README "Permissions").
