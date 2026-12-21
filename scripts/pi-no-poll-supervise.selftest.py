#!/usr/bin/env python3
"""Self-test for pi-no-poll-supervise.py. Run: python3 pi-no-poll-supervise.selftest.py
Exits non-zero on any failure. Stub judges are written to a temp dir."""
import json, os, signal, subprocess, sys, tempfile, time
from pathlib import Path

SUP = str(Path(__file__).with_name("pi-no-poll-supervise.py"))
FAILURES = []

def check(name, cond, detail=""):
    if cond:
        print(f"  ok   {name}")
    else:
        FAILURES.append(name)
        print(f"  FAIL {name}  {detail}")

def run_sup(args, timeout=20):
    return subprocess.run([sys.executable, SUP, *args], capture_output=True, text=True, timeout=timeout)

def make_stub(d, name, body):
    p = d / name
    p.write_text("#!/bin/sh\n" + body)
    p.chmod(0o755)
    return str(p)

def base_args(d, run_id, timeout=10):
    sentinel_dir = d / "sentinels"; sentinel_dir.mkdir(exist_ok=True)
    return ["--run-id", run_id, "--nonce", "nonce-1", "--sentinel-dir", str(sentinel_dir),
            "--timeout", str(timeout), "--output", str(d / f"{run_id}.out"), "--err", str(d / f"{run_id}.err")], sentinel_dir

def read_sentinel(sdir, run_id):
    p = sdir / f"{run_id}.done.json"
    return json.loads(p.read_text()) if p.exists() else None

with tempfile.TemporaryDirectory() as td:
    d = Path(td)
    # exit 0
    stub = make_stub(d, "stub-ok.sh", "echo hello-world; exit 0\n")
    args, sdir = base_args(d, "r-ok")
    r = run_sup(args + ["--", stub])
    s = read_sentinel(sdir, "r-ok")
    check("exit 0 -> supervisor exit 0", r.returncode == 0, r.stderr[-200:])
    check("exit 0 -> sentinel completed/0", s == {"v": 1, "run_id": "r-ok", "nonce": "nonce-1", "exit_code": 0, "reason": "completed"}, str(s))
    check("exit 0 -> final.out has output", (d / "r-ok.final.out").read_text() == "hello-world\n")
    check("no .tmp left", not list(sdir.glob("*.tmp.*")))
    # exit 3
    stub = make_stub(d, "stub-3.sh", "echo bad; exit 3\n")
    args, sdir = base_args(d, "r-3")
    run_sup(args + ["--", stub])
    s = read_sentinel(sdir, "r-3")
    check("exit 3 -> completed/3", s and s["exit_code"] == 3 and s["reason"] == "completed", str(s))
    # natural 124
    stub = make_stub(d, "stub-124.sh", "exit 124\n")
    args, sdir = base_args(d, "r-124")
    run_sup(args + ["--", stub])
    s = read_sentinel(sdir, "r-124")
    check("natural 124 -> completed/124 (not timeout)", s and s["exit_code"] == 124 and s["reason"] == "completed", str(s))
    # timeout: stub sleeps, supervisor kills group
    stub = make_stub(d, "stub-slow.sh", "sleep 30; exit 0\n")
    args, sdir = base_args(d, "r-to", timeout=2)
    t0 = time.time(); r = run_sup(args + ["--", stub], timeout=15); dt = time.time() - t0
    s = read_sentinel(sdir, "r-to")
    check("timeout -> sentinel timeout/124", s and s["reason"] == "timeout" and s["exit_code"] == 124, str(s))
    check("timeout returns promptly (<10s)", dt < 10, f"{dt:.1f}s")
    check("timeout supervisor exit 0 (published)", r.returncode == 0, r.stderr[-200:])
    # descendant holding output open: stub spawns background sleep holding stdout, exits 0
    stub = make_stub(d, "stub-desc.sh", "(sleep 5; echo DESC-LATE) &\nexit 0\n")
    args, sdir = base_args(d, "r-desc")
    r = run_sup(args + ["--", stub])
    final = (d / "r-desc.final.out").read_text() if (d / "r-desc.final.out").exists() else "<missing>"
    check("descendant output not in snapshot", "DESC-LATE" not in final, repr(final))
    # setsid descendant appends after direct-child exit
    stub = make_stub(d, "stub-setsid.sh", "setsid sh -c 'sleep 0.3; echo SETSID-LATE' &\nexit 0\n")
    args, sdir = base_args(d, "r-ss")
    run_sup(args + ["--", stub])
    time.sleep(0.6)
    final = (d / "r-ss.final.out").read_text() if (d / "r-ss.final.out").exists() else "<missing>"
    check("setsid append after freeze not in snapshot", "SETSID-LATE" not in final, repr(final))
    # prompt passed as single argv element starting with '-'
    stub = make_stub(d, "stub-echo.sh", 'printf "%s\\n" "$1" > echo-argv.txt\n')
    args, sdir = base_args(d, "r-dash")
    stub2 = make_stub(d, "stub-argv.sh", 'printf "<%s>" "$@"\n')
    r = run_sup(args + ["--", stub2, "--", "-not-a-flag brief"])
    out = (d / "r-dash.final.out").read_text() if (d / "r-dash.final.out").exists() else "<missing>"
    check("prompt starting with '-' arrives as single argv element", "<--><-not-a-flag brief>" in out, repr(out))
    # large output (200KB > pipe buffer): capture must not lose bytes
    stub = make_stub(d, "stub-big.sh", "head -c 200000 /dev/zero | tr '\\0' 'x'; echo; exit 0\n")
    args, sdir = base_args(d, "r-big")
    run_sup(args + ["--", stub])
    final = (d / "r-big.final.out").read_bytes() if (d / "r-big.final.out").exists() else b""
    check("large output captured completely", len(final) == 200001, f"got {len(final)} bytes")
    # missing judge binary -> no sentinel, nonzero
    args, sdir = base_args(d, "r-missing")
    r = run_sup(args + ["--", "/nonexistent/judge-binary"])
    check("missing judge -> nonzero, no sentinel", r.returncode != 0 and read_sentinel(sdir, "r-missing") is None, r.stderr[-200:])

print(f"\n{len(FAILURES)} failures" if FAILURES else "\nall supervisor self-tests passed")
sys.exit(1 if FAILURES else 0)
