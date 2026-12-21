#!/usr/bin/env python3
"""pi-no-poll-supervise.py — run a judge CLI, freeze its output, publish a sentinel.

The sentinel promises DIRECT-CHILD completion only, not output stability: output
is captured through a pipe into a private spool whose writable descriptor is
never inherited by the judge. The snapshot boundary is the supervisor's
observation of direct-child exit; bytes captured up to that point (plus one
nonblocking drain of what is already in the pipe) are frozen into
<run-id>.final.out, then the sentinel is published atomically. A descendant
that writes after the freeze cannot alter the snapshot.

Exit 0 from this supervisor means only "sentinel published", never
"verdict valid" — the parent validates the envelope / FINAL: line itself.
Any failure before atomic publication exits non-zero and writes no sentinel.
"""
import argparse
import json
import os
import secrets
import selectors
import signal
import stat
import subprocess
import sys


def fail(msg):
    print(f"pi-no-poll-supervise: {msg}", file=sys.stderr)
    return 2


def exclusive_create(path):
    fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    return fd


def publish_atomic(final_path, write_fn):
    """Write via exclusive tmp in the same directory, then rename. Returns False on failure."""
    tmp = f"{final_path}.tmp.{secrets.token_hex(4)}"
    try:
        fd = exclusive_create(tmp)
        try:
            write_fn(fd)  # write_fn must loop until all bytes are written
        finally:
            os.close(fd)
        os.rename(tmp, final_path)
        return True
    except OSError as e:
        try:
            os.unlink(tmp)
        except OSError:
            pass
        print(f"pi-no-poll-supervise: publish failed: {e}", file=sys.stderr)
        return False


class PipeCapture:
    """Single-threaded pipe capture via selectors: no reader threads, so the
    freeze point is exact. The supervisor reads until the direct child exits,
    then drains what is already buffered (until EAGAIN) and freezes. Bytes a
    descendant writes after the freeze never enter the snapshot."""

    def __init__(self, proc):
        self._bufs = {"out": [], "err": []}
        self._sel = selectors.DefaultSelector()
        self._fds = {}
        for stream, name in ((proc.stdout, "out"), (proc.stderr, "err")):
            os.set_blocking(stream.fileno(), False)
            self._fds[stream.fileno()] = name
            self._sel.register(stream, selectors.EVENT_READ, name)

    def pump_until_child_exit(self, proc, timeout):
        """Read pipes while the child runs; return True if it exited in time."""
        import time
        deadline = time.monotonic() + timeout
        while proc.poll() is None and time.monotonic() < deadline:
            events = self._sel.select(timeout=0.05)
            for key, _ in events:
                self._read_fd(key.fileobj.fileno(), key.data)
        return proc.poll() is not None

    def _read_fd(self, fd, name):
        while True:
            try:
                chunk = os.read(fd, 65536)
            except BlockingIOError:
                return
            except OSError:
                return
            if not chunk:
                return
            self._bufs[name].append(chunk)

    def freeze(self):
        """Drain already-buffered pipe data (until EAGAIN), then return a
        stable copy. Bytes written after this point never enter the snapshot."""
        for fd, name in list(self._fds.items()):
            self._read_fd(fd, name)
        self._sel.close()
        return b"".join(self._bufs["out"]), b"".join(self._bufs["err"])


def main(argv=None):
    ap = argparse.ArgumentParser()
    ap.add_argument("--run-id", required=True)
    ap.add_argument("--nonce", required=True)
    ap.add_argument("--sentinel-dir", required=True)
    ap.add_argument("--timeout", required=True, type=float)
    ap.add_argument("--output", required=True)
    ap.add_argument("--err", required=True)
    ap.add_argument("judge_argv", nargs=argparse.REMAINDER)
    args = ap.parse_args(argv)

    if not args.judge_argv or args.judge_argv[0] != "--":
        return fail("expected `-- <judge argv...>`")
    judge_argv = args.judge_argv[1:]
    if not judge_argv:
        return fail("no judge argv after --")
    if not os.path.isdir(args.sentinel_dir):
        return fail(f"sentinel dir does not exist: {args.sentinel_dir}")

    # The prompt is bound as data by the caller (judge_run_start): it reads the
    # prompt file (descriptor-validated) and splices the contents as a single
    # argv element after `--`. Here we just forward judge_argv.
    try:
        proc = subprocess.Popen(
            judge_argv,
            stdin=subprocess.DEVNULL,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            start_new_session=True,
            close_fds=True,
        )
    except OSError as e:
        return fail(f"judge launch failed: {e}")

    capture = PipeCapture(proc)
    timed_out = not capture.pump_until_child_exit(proc, args.timeout)
    if timed_out:
        try:
            os.killpg(proc.pid, signal.SIGKILL)
        except ProcessLookupError:
            pass
        try:
            proc.wait(timeout=10)
        except subprocess.TimeoutExpired:
            try:
                proc.kill()
            except ProcessLookupError:
                pass
            proc.wait()
    else:
        proc.wait()

    # Snapshot boundary: direct-child exit observed. Freeze captured bytes.
    snapshot, err_bytes = capture.freeze()
    final_out = os.path.join(os.path.dirname(args.output), f"{args.run_id}.final.out")
    def _write_all(fd, data):
        view = memoryview(data)
        while view:
            n = os.write(fd, view)
            view = view[n:]

    if not publish_atomic(final_out, lambda fd: _write_all(fd, snapshot)):
        return 3
    if err_bytes:
        try:
            with open(args.err, "wb") as fh:
                fh.write(err_bytes)
        except OSError:
            pass

    exit_code = 124 if timed_out else proc.returncode
    reason = "timeout" if timed_out else "completed"
    sentinel = {
        "v": 1,
        "run_id": args.run_id,
        "nonce": args.nonce,
        "exit_code": exit_code,
        "reason": reason,
    }
    final_sentinel = os.path.join(args.sentinel_dir, f"{args.run_id}.done.json")
    ok = publish_atomic(final_sentinel, lambda fd: _write_all(fd, json.dumps(sentinel).encode()))
    return 0 if ok else 3


if __name__ == "__main__":
    sys.exit(main())
