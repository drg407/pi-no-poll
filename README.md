# pi-no-poll

A pi extension that eliminates polling for long-running external processes.

The pattern it replaces: launch a CLI in the background, then burn turns
(or `sleep` loops) checking whether it finished. Instead, pi-no-poll spawns
the process under a supervisor that publishes a completion sentinel, and the
extension watches for that sentinel and wakes the agent exactly once — with
the output file to inspect. No polling, no `wait`, no turn burn.

Judges are the first use case, not the only one. The primitive is:

1. **Start** an external CLI through the supervisor — returns immediately.
2. **Supervise** — the supervisor captures output through a pipe, freezes a
   snapshot at direct-child exit, and publishes an atomic sentinel.
3. **Wake** — the extension's file watcher validates the sentinel (nonce,
   strict schema, bounded read) and delivers one fixed-template
   notification naming the output file. The sentinel is a signal only; it is
   never injected as a prompt.
4. **Inspect** — the agent reads the frozen output file and validates it.

## Tools

| Tool | Purpose |
|---|---|
| `run_start` | Run any external command (`argv` passed as data, no shell). Returns immediately; notifies on completion. |
| `shell_start` | Run a shell command string (`sh -c`, raw argv handoff) through the same supervisor. For long shell one-liners (pipes, `&&`, redirects) so the turn is not blocked. |
| `judge_run_start` | Preset launcher: an `agy` or `codex` judge on a prompt file. Built on `run_start`. |
| `run_status` | List retained outcomes for runs this session (including undelivered ones). |

## How it works

- `index.ts` — pi wiring: session-scoped `0700` sentinel root, one
  `fs.watch`, descriptor-based sentinel reads (`O_NOFOLLOW | O_NONBLOCK`,
  regular-file check, bounded), claim-gated delivery (exactly one wakeup;
  an in-flight validation always beats a deadline claim), at-most-once send.
- `core.ts` — pure logic, no I/O: strict sentinel parser, fixed-template
  notification builders, `Registry` state machine, `Coordinator` with
  injected dependencies.
- `scripts/pi-no-poll-supervise.ts` — process-group supervisor: pipe capture
  frozen at exit observation, group-kill on timeout, atomic `.final.out`
  snapshot, then atomic sentinel. Supervisor exit 0 means only "sentinel
  published", never "verdict valid".

## Use cases

Anything you'd otherwise poll for:

- **External judges / reviewers** — `agy`, `codex exec` (built-in launchers).
- **Long CLIs** — linters, formatters, test runners, build tools, `gh` /
  `git` operations, downloads, ffmpeg encodes, container jobs.
- **Watchers that signal completion** — anything that can exit and leave a
  result file; the sentinel pattern generalizes to any completion signal.

The built-in launchers cover judges today. Adding a launcher is a small
argv builder in `defaultBuildJudgeArgv` (the judge name is the dispatch
key); the supervisor, sentinel, and notification machinery are
launcher-agnostic. For anything else, `run_start` takes raw argv directly.

## Development

```sh
npm install
npm test              # unit tests (node --experimental-strip-types)
npm run test:integration
npm run test:supervisor
npm run typecheck     # TypeScript 7.1.2
```

Live acceptance evidence is in `VERIFIED.md`.

## License

MITNC-1.0 — see `LICENSE`.

## Permissions

`run_start`, `shell_start`, and `judge_run_start` execute arbitrary commands
with the host's permissions, exactly like `bash`. They carry
`destructiveHint` / `openWorldHint` annotations, but permission gates that
key on the tool name `bash` will not see them — a gate that needs to cover
non-blocking execution must match these tool names too.
