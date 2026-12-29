#!/usr/bin/env python3
"""Fail a browser run that proved nothing.

Playwright exits 0 when every test was skipped. This reads the run's JSON report
(`--reporter=json`) and exits non-zero, with one line saying why, unless enough tests ran and
passed. A report that is missing, is from an earlier run or cannot be understood fails too.

Exit 0 enough tests passed and none failed · 1 the run is not evidence · 2 bad arguments.
"""
from __future__ import annotations

import argparse
import json
import sys
from datetime import datetime
from pathlib import Path


STATUSES = ("expected", "skipped", "unexpected", "flaky")
RESULTS = {"passed", "failed", "timedOut", "skipped", "interrupted"}


class NotEvidence(Exception):
    """The run cannot be accepted, with the reason."""


def tests_in(suite: dict):
    for spec in suite.get("specs", []):
        yield from spec["tests"]
    for child in suite.get("suites", []):
        yield from tests_in(child)


def outcome(test: dict) -> str:
    """The status Playwright gives these results, by its own rule (computeTestCaseOutcome)."""
    expected, results = test["expectedStatus"], [result["status"] for result in test["results"]]
    if unknown := {expected, *results} - RESULTS:
        raise ValueError(f"unknown result status {sorted(map(str, unknown))}")
    ran = [status for status in results if status not in ("skipped", "interrupted")]
    as_expected = ran.count(expected)
    if not ran:
        return "skipped"
    if as_expected == len(ran):
        return "expected"
    return "flaky" if as_expected or (expected == "skipped" and "skipped" in results) else "unexpected"


def verdict(test: dict) -> str:
    """`passed`, `failed` or `skipped`; a test.fail() that failed as declared is `expected-failure`."""
    status = test["status"]
    if status not in STATUSES or status != outcome(test):
        raise ValueError(f"test status {status!r} does not follow from its results")
    if status in ("unexpected", "skipped"):
        return "failed" if status == "unexpected" else "skipped"
    ran = any(result["status"] == "passed" for result in test["results"])
    return "passed" if ran and test["expectedStatus"] != "failed" else "expected-failure"


def epoch(value: str) -> float:
    """The report's ISO start time as seconds since 1970. Python before 3.11 does not read a final `Z`."""
    moment = datetime.fromisoformat(value.replace("Z", "+00:00"))
    if moment.tzinfo is None:
        raise ValueError("stats.startTime has no zone")
    return moment.timestamp()


def judge(data: dict, started_after: int, minimum: int, ignored: set[str]) -> str:
    """The success line, or NotEvidence."""
    try:
        if not isinstance(data["suites"], list) or not isinstance(data["errors"], list):
            raise TypeError("suites and errors must be lists")
        tests = [test for suite in data["suites"] for test in tests_in(suite)]
        verdicts = [(test["projectName"], verdict(test)) for test in tests]
        for status in STATUSES:
            total, found = data["stats"][status], sum(test["status"] == status for test in tests)
            if type(total) is not int or total != found:
                raise ValueError(f"stats.{status} is {total!r}, the report holds {found}")
        start = epoch(data["stats"]["startTime"])
        config = data["config"]
        known = {project["name"] for project in config["projects"]} | {project for project, _ in verdicts}
        flaky = data["stats"]["flaky"] if config.get("failOnFlakyTests") else 0
        errors = [e.get("message") or "no message" for e in data["errors"]]
    except (AttributeError, IndexError, KeyError, RecursionError, TypeError, ValueError) as exc:
        raise NotEvidence(f"not a Playwright JSON report ({type(exc).__name__}: {exc})") from exc

    if start < started_after:
        raise NotEvidence(f"the report is from an earlier run: it started {data['stats']['startTime']}, "
                          f"before started-after {started_after}")
    if errors:
        raise NotEvidence(f"{len(errors)} error(s) outside the tests, first: {errors[0]}")
    if unknown := sorted(ignored - known):
        raise NotEvidence(f"ignored project(s) not in the report: {', '.join(unknown)}")
    if failed := sum(v == "failed" for _, v in verdicts):
        raise NotEvidence(f"{failed} failed")
    if flaky:
        raise NotEvidence(f"{flaky} flaky, and the run sets failOnFlakyTests")
    counted = [v for project, v in verdicts if project not in ignored]
    executed, skipped = counted.count("passed"), counted.count("skipped")
    summary = f"{executed} executed, {skipped} skipped"
    if executed < minimum:
        raise NotEvidence(f"{summary}; at least {minimum} must run and pass")
    ran = {project for project, v in verdicts if v == "passed"}
    if idle := sorted({project for project, _ in verdicts} - ran - ignored):
        raise NotEvidence(f"{summary}; nothing ran and passed in project(s) {', '.join(idle)}")
    return summary


def load(path: Path) -> dict:
    try:
        return json.loads(path.read_text(encoding="utf-8"))
    except OSError as exc:
        raise NotEvidence(f"cannot read the report {path}: {exc.strerror}") from exc
    except (ValueError, RecursionError) as exc:
        raise NotEvidence(f"not a Playwright JSON report ({exc})") from exc


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--report", required=True, type=Path, help="Playwright JSON report")
    parser.add_argument("--started-after", required=True, help="seconds since 1970, noted just before the tests")
    parser.add_argument("--min-executed", default="1", help="tests that must run and pass")
    parser.add_argument("--ignore-projects", default="", help="project names, one per line, that do not count")
    args = parser.parse_args(argv)
    if not args.min_executed.isdecimal() or int(args.min_executed) < 1:
        print(f"::error::browser-evidence: min-executed must be a whole number, 1 or more, not {args.min_executed!r}")
        return 2
    if not args.started_after.isdecimal():
        print("::error::browser-evidence: started-after must be the seconds since 1970 noted before the tests, "
              f"not {args.started_after!r}")
        return 2
    ignored = {line.strip() for line in args.ignore_projects.splitlines() if line.strip()}
    try:
        print(f"browser-evidence: {judge(load(args.report), int(args.started_after), int(args.min_executed), ignored)}")
    except NotEvidence as exc:
        print(f"::error::browser-evidence: {' '.join(str(exc).split())[:500]}")
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
