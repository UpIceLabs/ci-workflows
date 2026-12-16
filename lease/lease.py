#!/usr/bin/env python3
"""Named resource lease for jobs on self-hosted runners (BEN-17832).

Semantics follow the BenchSight DEV lock (BEN-17831, scripts/ci/dev_lock.py): the lock is a
directory made by mkdir, holding lease.json with a holder id, an expiry and a lease id.

  acquire  wait up to --wait seconds. A held lock is taken over only when its expiry has
           passed, and the takeover is logged with the previous holder. Never on age alone
           and never by guessing: a lock without a readable lease.json is never reclaimed.
  release  remove the lock only if it is still our lease (same lease id, same recorded inode;
           a lease with no recorded inode is not ours). Nothing acquired, not ours, or a bad
           resource name: warn, exit 0, change nothing. A release step never fails the job.
  status   print the holder.

Every call appends one JSON line to the receipt file. Acquire needs a bounded ttl and a
bounded wait, so a job can never hold a resource or wait for it without limit.
Standard library only; the lock directory and the guard file live on the runner.
"""
from __future__ import annotations

import argparse
import contextlib
import fcntl
import json
import os
import re
import secrets
import sys
import time
from datetime import datetime, timezone
from pathlib import Path

NAME = re.compile(r"[A-Za-z0-9][A-Za-z0-9._-]{0,63}")
MAX_TTL_S = 6 * 3600
MAX_WAIT_S = 6 * 3600
LEASE_FILE = "lease.json"


class LeaseError(Exception):
    """A usage error that must fail the step."""


def iso(ts):
    return datetime.fromtimestamp(ts, timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def lock_dir(root, resource):
    if not NAME.fullmatch(resource or ""):
        raise LeaseError("resource must match [A-Za-z0-9][A-Za-z0-9._-]{0,63}")
    return Path(root) / (resource + ".lock")


def holder_id():
    env = os.environ.get
    return "%s/%s#%s.%s/%s" % (env("GITHUB_REPOSITORY", "local"), env("GITHUB_WORKFLOW", "-"),
                               env("GITHUB_RUN_ID", "0"), env("GITHUB_RUN_ATTEMPT", "0"),
                               env("GITHUB_JOB", "-"))


def atomic_write(path, text):
    tmp = path.with_name(path.name + ".tmp." + secrets.token_hex(4))
    tmp.write_text(text, encoding="utf-8")
    os.replace(tmp, path)


def read_lease(lock):
    try:
        data = json.loads((lock / LEASE_FILE).read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return None
    return data if isinstance(data, dict) and "lease_id" in data else None


def expired(lease, now):
    try:
        return now >= float(lease["expires_at_epoch"])
    except (KeyError, TypeError, ValueError):
        return True  # a lease with unreadable expiry would never end


def still_ours(lock, lease_id):
    cur = read_lease(lock)
    if cur is None or cur.get("lease_id") != lease_id:
        return False
    try:
        st = os.stat(lock)
    except OSError:
        return False
    return cur.get("lock_ino") == st.st_ino


@contextlib.contextmanager
def guard(lock):
    lock.parent.mkdir(parents=True, exist_ok=True)
    fd = os.open(str(lock.with_name(lock.name + ".guard")), os.O_CREAT | os.O_RDWR, 0o644)
    try:
        fcntl.flock(fd, fcntl.LOCK_EX)
        yield
    finally:
        with contextlib.suppress(OSError):
            fcntl.flock(fd, fcntl.LOCK_UN)
        os.close(fd)


def remove_dir(path):
    for child in path.iterdir():
        with contextlib.suppress(OSError):
            child.unlink()
    with contextlib.suppress(OSError):
        path.rmdir()


def receipt(path, event, **fields):
    row = {"at": iso(time.time()), "event": event, **fields}
    if path:
        Path(path).parent.mkdir(parents=True, exist_ok=True)
        with open(path, "a", encoding="utf-8") as handle:
            handle.write(json.dumps(row, sort_keys=True) + "\n")
    return row


def try_acquire(lock, who, ttl, now):
    """One attempt. Returns (lease, reclaimed_from) or (None, None)."""
    with guard(lock):
        reclaimed = None
        try:
            os.mkdir(lock)
        except FileExistsError:
            prior = read_lease(lock)
            if prior is None or not expired(prior, now()):
                return None, None
            aside = lock.with_name("%s.reclaim.%s" % (lock.name, secrets.token_hex(3)))
            try:
                os.rename(lock, aside)
            except OSError:
                return None, None
            remove_dir(aside)
            reclaimed = prior
            try:
                os.mkdir(lock)
            except FileExistsError:
                return None, None
        t = now()
        lease = {"lease_id": secrets.token_hex(8), "holder": who, "acquired_at": iso(t),
                 "expires_at": iso(t + ttl), "expires_at_epoch": t + ttl, "ttl_s": ttl,
                 "lock_ino": os.stat(lock).st_ino}
        atomic_write(lock / LEASE_FILE, json.dumps(lease, sort_keys=True) + "\n")
        return lease, reclaimed


def acquire(lock, who, ttl, wait, poll=2.0, *, now=time.time, sleep=time.sleep):
    if not 0 < ttl <= MAX_TTL_S:
        raise LeaseError("ttl must be above 0 and at most %d seconds" % MAX_TTL_S)
    if not 0 <= wait <= MAX_WAIT_S:
        raise LeaseError("wait must be between 0 and %d seconds" % MAX_WAIT_S)
    start = now()
    while True:
        lease, reclaimed = try_acquire(lock, who, ttl, now)
        if lease:
            return lease, reclaimed, now() - start
        if now() - start >= wait:
            return None, None, now() - start
        sleep(min(poll, max(0.0, wait - (now() - start))))


def release(lock, lease_id):
    with guard(lock):
        if not lease_id or not still_ours(lock, lease_id):
            return False
        remove_dir(lock)
        return not lock.exists()


def release_step(lock, idfile, args):
    """The always() step. Any OS error becomes a warning: it must never fail the job."""
    stage = "reading the lease id"
    try:
        lease_id = None
        if idfile and idfile.exists():
            lease_id = idfile.read_text(encoding="utf-8").strip() or None
        stage = "releasing the lock"
        ok = bool(lease_id) and release(lock, lease_id)
        reason = "released" if ok else ("nothing_acquired" if not lease_id else "not_ours_or_gone")
        stage = "writing the receipt"
        receipt(args.receipt, "released" if ok else "not_released", resource=args.resource,
                lease_id=lease_id, reason=reason)
        stage = "removing the lease id file"
        if idfile and idfile.exists():
            idfile.unlink()
    except (OSError, ValueError) as exc:  # ValueError covers an id file that is not text
        print("::warning::lease %s release problem while %s: %s; job continues" % (args.resource, stage, exc),
              file=sys.stderr)
        return 0
    if not ok:
        print("::warning::lease %s not released (%s); left in place" % (args.resource, reason), file=sys.stderr)
    print("lease: %s (%s)" % (args.resource, reason))
    return 0  # an always() release must never fail the job


def main(argv):
    ap = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    ap.add_argument("cmd", choices=["acquire", "release", "status"])
    ap.add_argument("--resource", required=True)
    ap.add_argument("--root", default=os.path.expanduser("~/.ci-leases"))
    ap.add_argument("--ttl", type=float, default=3600.0)
    ap.add_argument("--wait", type=float, default=900.0)
    ap.add_argument("--id-file", required=False)
    ap.add_argument("--receipt", default=None)
    args = ap.parse_args(argv)
    try:
        lock = lock_dir(args.root, args.resource)
    except LeaseError as exc:
        if args.cmd == "release":
            print("::warning::lease release skipped: %s" % exc, file=sys.stderr)
            return 0  # a release step must never fail the job
        print("lease: %s" % exc, file=sys.stderr)
        return 2
    idfile = Path(args.id_file) if args.id_file else None
    if args.cmd == "release":
        return release_step(lock, idfile, args)
    lease_id = None
    if idfile and idfile.exists():
        lease_id = idfile.read_text(encoding="utf-8").strip() or None
    if args.cmd == "status":
        cur = read_lease(lock)
        print(json.dumps({"held": lock.exists(), "lease": cur}, sort_keys=True))
        return 0 if lock.exists() else 1
    if args.cmd == "acquire":
        try:
            lease, reclaimed, waited = acquire(lock, holder_id(), args.ttl, args.wait)
        except LeaseError as exc:
            print("lease: %s" % exc, file=sys.stderr)
            return 2
        if lease is None:
            prior = read_lease(lock)
            receipt(args.receipt, "timeout", resource=args.resource, waited_s=round(waited, 1),
                    holder=(prior or {}).get("holder"), expires_at=(prior or {}).get("expires_at"))
            print("lease: %s still held by %s after %.0fs; failing instead of waiting longer"
                  % (args.resource, (prior or {}).get("holder", "unknown"), waited), file=sys.stderr)
            return 1
        if idfile:
            atomic_write(idfile, lease["lease_id"] + "\n")
        row = receipt(args.receipt, "acquired", resource=args.resource, lease_id=lease["lease_id"],
                      holder=lease["holder"], waited_s=round(waited, 1), expires_at=lease["expires_at"],
                      reclaimed_from=(reclaimed or {}).get("holder"))
        if reclaimed:
            print("lease: reclaimed expired lease of %s (expired %s)"
                  % (reclaimed.get("holder"), reclaimed.get("expires_at")), file=sys.stderr)
        print(json.dumps(row, sort_keys=True))
        return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
