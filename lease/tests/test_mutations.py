"""Each guard in lease.py is removed in turn; test_lease.py must then fail."""
import os
import subprocess
import sys
from pathlib import Path

import pytest

HERE = Path(__file__).resolve().parent
SOURCE = HERE.parent / "lease.py"

MUTATIONS = {
    "expiry ignored": ("if prior is None or not expired(prior, now()):", "if prior is None:"),
    "everything reclaimable": ("if prior is None or not expired(prior, now()):", "if prior is None and False:"),
    "unreadable expiry never ends": ("        return True  # a lease with unreadable expiry would never end",
                                     "        return False"),
    "release ignores lease id": ('if cur is None or cur.get("lease_id") != lease_id:\n        return False',
                                 'if cur is None:\n        return False'),
    "release ignores inode": ('return cur.get("lock_ino") == st.st_ino', "return True"),
    "missing inode accepted": ('return cur.get("lock_ino") == st.st_ino', 'return cur.get("lock_ino") in (None, st.st_ino)'),
    "release fails on bad name": ('        if args.cmd == "release":\n            print("::warning::lease release skipped', '        if False:\n            print("::warning::lease release skipped'),
    "release not-ours is silent": ('    if not ok:\n        print("::warning::lease %s not released', '    if False:\n        print("::warning::lease %s not released'),
    "release lets OS errors through": ("    except (OSError, ValueError) as exc:  # ValueError", "    except KeyError as exc:  # ValueError"),
    "release ignores id-file read errors": ("    except (OSError, ValueError) as exc:  # ValueError", "    except OSError as exc:  # ValueError"),
    "renew command back": ('choices=["acquire", "release", "status"]', 'choices=["acquire", "renew", "release", "status"]'),
    "unbounded ttl": ("if not 0 < ttl <= MAX_TTL_S:", "if False:"),
    "unbounded wait": ("if not 0 <= wait <= MAX_WAIT_S:", "if False:"),
    "no name check": ('if not NAME.fullmatch(resource or ""):', "if False:"),
    "wait never ends": ("if now() - start >= wait:", "if False:"),
    "release can fail the job": ("    return 0  # an always() release must never fail the job", "    return 0 if ok else 1"),
    "acquire without timeout receipt": ('receipt(args.receipt, "timeout"', 'receipt(None, "timeout"'),
}


def test_mutation_table_matches_the_source():
    text = SOURCE.read_text()
    for name, (old, _new) in MUTATIONS.items():
        assert text.count(old) >= 1, name


@pytest.mark.parametrize("name", sorted(MUTATIONS))
def test_removing_a_guard_fails_the_suite(name, tmp_path):
    old, new = MUTATIONS[name]
    mutated = tmp_path / "lease.py"
    mutated.write_text(SOURCE.read_text().replace(old, new))
    assert mutated.read_text() != SOURCE.read_text()
    try:
        run = subprocess.run([sys.executable, "-m", "pytest", "-q", "-x", str(HERE / "test_lease.py")],
                             capture_output=True, text=True, timeout=30,
                             env={**os.environ, "LEASE_MODULE": str(mutated)})
    except subprocess.TimeoutExpired:
        return  # a hang is a detected failure: the suite did not pass
    assert run.returncode != 0, "mutation survived: " + name
