import importlib.util
import json
import os
import subprocess
import sys
from pathlib import Path

import pytest

HERE = Path(__file__).resolve().parent
SOURCE = Path(os.environ.get("LEASE_MODULE", HERE.parent / "lease.py"))
spec = importlib.util.spec_from_file_location("lease_under_test", SOURCE)
lease = importlib.util.module_from_spec(spec)
spec.loader.exec_module(lease)


class Clock:
    def __init__(self, t=1_000_000.0):
        self.t = t

    def __call__(self):
        return self.t

    def sleep(self, seconds):
        self.t += seconds


@pytest.fixture
def lock(tmp_path):
    return lease.lock_dir(tmp_path, "dev-db")


def take(lock, who, clock, ttl=60, wait=0):
    return lease.acquire(lock, who, ttl, wait, poll=1, now=clock, sleep=clock.sleep)


def test_second_holder_waits_then_fails_at_the_wait_limit(lock):
    clock = Clock()
    first, _, _ = take(lock, "a", clock)
    assert first
    got, _, waited = take(lock, "b", clock, ttl=60, wait=10)
    assert got is None
    assert 10 <= waited < 12
    assert lease.read_lease(lock)["holder"] == "a"


def test_wait_is_bounded_even_with_a_huge_wait_request(lock):
    with pytest.raises(lease.LeaseError):
        lease.acquire(lock, "a", 60, lease.MAX_WAIT_S + 1)


def test_ttl_must_be_positive_and_bounded(lock):
    for bad in (0, -1, lease.MAX_TTL_S + 1):
        with pytest.raises(lease.LeaseError):
            lease.acquire(lock, "a", bad, 0)


def test_expired_lease_is_reclaimed_and_names_the_previous_holder(lock):
    clock = Clock()
    take(lock, "a", clock, ttl=60)
    clock.t += 61
    got, reclaimed, _ = take(lock, "b", clock)
    assert got and reclaimed["holder"] == "a"
    assert lease.read_lease(lock)["holder"] == "b"


def test_unexpired_lease_is_never_reclaimed(lock):
    clock = Clock()
    take(lock, "a", clock, ttl=60)
    clock.t += 59
    got, reclaimed, _ = take(lock, "b", clock)
    assert got is None and reclaimed is None


def test_lock_without_a_readable_lease_is_never_reclaimed(lock):
    lock.mkdir(parents=True)
    (lock / "owner").write_text("someone")
    got, _, _ = take(lock, "b", Clock(), wait=0)
    assert got is None and lock.exists()
    (lock / lease.LEASE_FILE).write_text("{not json")
    got, _, _ = take(lock, "b", Clock(), wait=0)
    assert got is None and lock.exists()


def test_lease_with_unreadable_expiry_counts_as_expired(lock):
    lock.mkdir(parents=True)
    (lock / lease.LEASE_FILE).write_text(json.dumps({"lease_id": "x", "holder": "old"}))
    got, reclaimed, _ = take(lock, "b", Clock())
    assert got and reclaimed["holder"] == "old"


def test_release_removes_only_our_lease(lock):
    clock = Clock()
    mine, _, _ = take(lock, "a", clock, ttl=60)
    assert lease.release(lock, "wrong-id") is False and lock.exists()
    assert lease.release(lock, None) is False and lock.exists()
    assert lease.release(lock, mine["lease_id"]) is True and not lock.exists()


def test_release_after_reclaim_does_not_remove_the_new_holders_lock(lock):
    clock = Clock()
    old, _, _ = take(lock, "a", clock, ttl=60)
    clock.t += 61
    new, _, _ = take(lock, "b", clock)
    assert lease.release(lock, old["lease_id"]) is False
    assert lease.read_lease(lock)["lease_id"] == new["lease_id"]


def test_release_refuses_when_the_directory_was_swapped(lock):
    clock = Clock()
    mine, _, _ = take(lock, "a", clock)
    # Same lease id but recorded for another directory. Inode numbers are reused by some
    # filesystems after rmdir+mkdir, so the swap is written in directly instead of recreated.
    swapped = dict(mine, lock_ino=mine["lock_ino"] + 1)
    (lock / lease.LEASE_FILE).write_text(json.dumps(swapped))
    assert lease.release(lock, mine["lease_id"]) is False
    assert lock.exists()


def test_release_refuses_a_lease_with_no_recorded_inode(lock):
    clock = Clock()
    mine, _, _ = take(lock, "a", clock)
    bare = {k: v for k, v in mine.items() if k != "lock_ino"}
    (lock / lease.LEASE_FILE).write_text(json.dumps(bare))
    assert lease.release(lock, mine["lease_id"]) is False
    assert lock.exists()


def test_there_is_no_renew_command():
    assert not hasattr(lease, "renew")
    refused = subprocess.run([sys.executable, str(SOURCE), "renew", "--resource", "x"], capture_output=True, text=True)
    assert refused.returncode == 2


@pytest.mark.parametrize("name", ["", "../x", "a/b", "-a", "a b", "x" * 65])
def test_resource_name_is_validated(tmp_path, name):
    with pytest.raises(lease.LeaseError):
        lease.lock_dir(tmp_path, name)


def run_cli(tmp_path, *args):
    return subprocess.run([sys.executable, str(SOURCE), *args, "--root", str(tmp_path / "root"),
                           "--resource", "disk", "--id-file", str(tmp_path / "id"),
                           "--receipt", str(tmp_path / "r.jsonl")],
                          capture_output=True, text=True, env={**os.environ, "GITHUB_RUN_ID": "7"})


def test_cli_acquire_release_writes_a_receipt(tmp_path):
    assert run_cli(tmp_path, "acquire", "--ttl", "60", "--wait", "0").returncode == 0
    assert run_cli(tmp_path, "release").returncode == 0
    events = [json.loads(line)["event"] for line in (tmp_path / "r.jsonl").read_text().splitlines()]
    assert events == ["acquired", "released"]
    assert not (tmp_path / "root" / "disk.lock").exists()


def test_cli_acquire_fails_when_held_and_release_of_nothing_passes(tmp_path):
    assert run_cli(tmp_path, "acquire", "--ttl", "600", "--wait", "0").returncode == 0
    (tmp_path / "id").unlink()  # a second job has no id of its own
    held = run_cli(tmp_path, "acquire", "--ttl", "600", "--wait", "0")
    assert held.returncode == 1 and "still held" in held.stderr
    assert json.loads((tmp_path / "r.jsonl").read_text().splitlines()[-1])["event"] == "timeout"
    assert run_cli(tmp_path, "release").returncode == 0  # nothing acquired: always() step stays green
    assert (tmp_path / "root" / "disk.lock").exists()  # and it did not remove the other holder's lock


def test_cli_release_with_a_bad_resource_name_warns_and_passes(tmp_path):
    done = subprocess.run([sys.executable, str(SOURCE), "release", "--resource", "../x",
                           "--root", str(tmp_path)], capture_output=True, text=True)
    assert done.returncode == 0
    assert "::warning::" in done.stderr


def test_cli_release_of_a_lease_that_is_not_ours_warns_and_passes(tmp_path):
    assert run_cli(tmp_path, "acquire", "--ttl", "600", "--wait", "0").returncode == 0
    (tmp_path / "id").write_text("not-our-lease\n")
    done = run_cli(tmp_path, "release")
    assert done.returncode == 0 and "::warning::" in done.stderr
    assert (tmp_path / "root" / "disk.lock").exists()


def test_cli_rejects_a_bad_resource_name(tmp_path):
    bad = subprocess.run([sys.executable, str(SOURCE), "acquire", "--resource", "../x",
                          "--root", str(tmp_path)], capture_output=True, text=True)
    assert bad.returncode == 2


def release_cli(tmp_path, *, root=None, idfile=None, receipt=None):
    return subprocess.run([sys.executable, str(SOURCE), "release", "--resource", "disk",
                           "--root", str(root or tmp_path / "root"), "--id-file", str(idfile or tmp_path / "id"),
                           "--receipt", str(receipt or tmp_path / "r.jsonl")], capture_output=True, text=True)


def test_release_with_an_unusable_lease_root_warns_and_passes(tmp_path):
    (tmp_path / "id").write_text("abc\n")
    blocker = tmp_path / "not-a-directory"
    blocker.write_text("x")
    done = release_cli(tmp_path, root=blocker / "sub")
    assert done.returncode == 0 and "::warning::" in done.stderr and "Traceback" not in done.stderr


def test_release_with_an_unreadable_id_file_warns_and_passes(tmp_path):
    (tmp_path / "id").mkdir()  # reading a directory raises
    done = release_cli(tmp_path)
    assert done.returncode == 0 and "::warning::" in done.stderr and "Traceback" not in done.stderr


def test_release_with_an_id_file_that_is_not_text_warns_and_passes(tmp_path):
    (tmp_path / "id").write_bytes(b"\xff\xfe\x00bad")
    done = release_cli(tmp_path)
    assert done.returncode == 0 and "Traceback" not in done.stderr


def test_release_with_a_receipt_that_cannot_be_written_warns_and_passes(tmp_path):
    assert run_cli(tmp_path, "acquire", "--ttl", "600", "--wait", "0").returncode == 0
    blocker = tmp_path / "blocker"
    blocker.write_text("x")
    done = release_cli(tmp_path, receipt=blocker / "r.jsonl")
    assert done.returncode == 0 and "::warning::" in done.stderr and "Traceback" not in done.stderr
    assert not (tmp_path / "root" / "disk.lock").exists()  # the lease itself was still released
