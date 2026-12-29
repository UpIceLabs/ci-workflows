import json
import os
import re
import subprocess
import sys
from pathlib import Path

import pytest

HERE = Path(__file__).resolve().parent
SCRIPT = HERE / "browser_evidence.py"


def case(status, *results, project="web", expected="passed"):
    return {
        "projectName": project, "expectedStatus": expected, "status": status,
        "results": [{"status": r} for r in results],
    }


PASS = case("expected", "passed")
SKIP = case("skipped", "skipped")


def report(*tests, errors=(), unexpected=0):
    """The JSON reporter's shape: a file suite, a describe block, one spec per test."""
    specs = [{"title": f"t{i}", "file": "a.spec.ts", "tests": [t]} for i, t in enumerate(tests)]
    return {
        "config": {"projects": [{"name": "web"}, {"name": "setup"}]},
        "suites": [{"title": "a.spec.ts", "specs": [], "suites": [{"title": "group", "specs": specs}]}],
        "errors": list(errors),
        "stats": {"expected": 0, "skipped": 0, "unexpected": unexpected, "flaky": 0},
    }


@pytest.fixture
def check(tmp_path):
    def run(content, *args):
        path = tmp_path / "report.json"
        if content is not None:
            path.write_text(content if isinstance(content, str) else json.dumps(content))
        return subprocess.run(
            [sys.executable, str(SCRIPT), "--report", str(path), *args], capture_output=True, text=True
        )

    return run


def refused(result, reason):
    assert result.returncode == 1, result.stdout + result.stderr
    assert result.stdout.startswith("::error::browser-evidence: ")
    assert len(result.stdout.splitlines()) == 1 and result.stderr == ""
    assert reason in result.stdout


def test_every_test_skipped_fails(check):
    refused(check(report(SKIP, SKIP)), "2 skipped")


def test_one_real_pass_succeeds(check):
    result = check(report(PASS, SKIP))
    assert result.returncode == 0, result.stdout + result.stderr
    assert "1 executed, 1 skipped" in result.stdout


def test_missing_report_fails(check):
    refused(check(None), "cannot read")


@pytest.mark.parametrize(
    "content",
    ["", "{not json", "[]", "null", "{}", '{"suites": [], "stats": []}', '{"suites": {}, "stats": {}}',
     '{"suites": [1], "stats": {}}', '{"suites": [{"specs": [{"tests": [{"results": 3}]}]}], "stats": {}}'],
)
def test_malformed_report_fails(check, content):
    refused(check(content), "not a Playwright JSON report")


@pytest.mark.parametrize("path", [("errors",), ("stats",), ("stats", "unexpected")])
def test_report_without_its_failure_fields_is_malformed(check, path):
    data = report(PASS)
    node = data
    for key in path[:-1]:
        node = node[key]
    del node[path[-1]]
    refused(check(data), "not a Playwright JSON report")


@pytest.mark.parametrize(
    "field,value", [("errors", {}), ("errors", ""), ("stats", {"unexpected": 0.5}),
                    ("stats", {"unexpected": -1}), ("stats", {"unexpected": False})],
)
def test_failure_field_of_the_wrong_type_is_malformed(check, field, value):
    refused(check({**report(PASS), field: value}), "not a Playwright JSON report")


def test_unknown_status_is_malformed(check):
    refused(check(report(PASS, case("bogus", "failed"))), "bogus")


def test_no_tests_collected_fails(check):
    refused(check(report()), "0 executed")


def test_tests_that_never_started_do_not_count(check):
    refused(check(report(case("skipped"), case("skipped", "interrupted"))), "0 executed")


def test_expected_failure_alone_is_not_a_pass(check):
    refused(check(report(case("expected", "failed", expected="failed"))), "0 executed")


def test_failure_blocks_even_with_a_pass(check):
    refused(check(report(PASS, case("unexpected", "failed"))), "1 failed")
    refused(check(report(PASS, unexpected=1)), "1 failed")


def test_top_level_error_blocks_on_one_line(check):
    refused(check(report(PASS, errors=[{"message": "server\ndied"}])), "server died")


def test_a_retry_that_passed_counts(check):
    assert check(report(case("flaky", "failed", "passed"))).returncode == 0
    assert check(report(case("flaky", "passed", "skipped"))).returncode == 0
    refused(check(report(case("flaky", "passed", "failed", expected="failed"))), "0 executed")


def test_minimum_is_a_parameter(check):
    assert check(report(PASS, PASS), "--min-executed", "2").returncode == 0
    refused(check(report(PASS, SKIP), "--min-executed", "2"), "at least 2")


@pytest.mark.parametrize("value", ["0", "-1", "", "many"])
def test_minimum_below_one_is_refused(check, value):
    result = check(report(PASS), f"--min-executed={value}")
    assert result.returncode == 2 and result.stderr == ""
    assert len(result.stdout.splitlines()) == 1 and "min-executed must be" in result.stdout


def test_ignored_project_does_not_count(check):
    setup = case("expected", "passed", project="setup")
    assert check(report(setup, SKIP)).returncode == 0
    refused(check(report(setup, SKIP), "--ignore-projects", "setup\n"), "0 executed")
    assert check(report(setup, PASS), "--ignore-projects", "setup").returncode == 0


def test_unknown_ignored_project_is_refused(check):
    refused(check(report(PASS), "--ignore-projects", "set-up"), "set-up")


@pytest.mark.parametrize("tests,code", [((SKIP,), 1), ((PASS,), 0)])
def test_action_step_passes_the_verdict_on(tmp_path, tests, code):
    action = (HERE / "action.yml").read_text()
    names = re.findall(r"^        (\w+): \$\{\{ inputs\.([\w-]+) \}\}$", action, re.M)
    values = {"report": str(tmp_path / "my report.json"), "min-executed": "1", "ignore-projects": ""}
    assert {name for _, name in names} == set(values)
    Path(values["report"]).write_text(json.dumps(report(*tests)))
    command = re.search(r"^      run: (.+)$", action, re.M).group(1)
    env = {**os.environ, "GITHUB_ACTION_PATH": str(HERE), **{var: values[name] for var, name in names}}
    assert subprocess.run(["bash", "-c", command], env=env, cwd=tmp_path).returncode == code
