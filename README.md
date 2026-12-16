# CI workflows

Portable GitHub Actions checks for public and private repositories. No tracker,
organization membership, deployment provider, or private service is required.

## Use a reviewed revision

Replace `REVIEWED_COMMIT_SHA` with a full 40-character commit from this repository.
Never use a moving branch for security-sensitive consumers. Update revisions
through reviewed dependency-update PRs, beginning with one pilot repository.

```yaml
name: Checks
on: [pull_request, push]
permissions:
  contents: read
jobs:
  secrets:
    uses: UpIceLabs/ci-workflows/.github/workflows/secret-scan.yml@REVIEWED_COMMIT_SHA
  python:
    uses: UpIceLabs/ci-workflows/.github/workflows/python-gates.yml@REVIEWED_COMMIT_SHA
```

Reusable workflows:

- `secret-scan.yml`: checksum-pinned Gitleaks CLI, full fetched history, redacted
  output. No organization license or caller secret needed. Failure blocks the job.
  Inputs: `runs-on`, `timeout-minutes` (default 10).
- `python-gates.yml`: uv with dependency-hash cache (lockfiles, requirements, project metadata),
  fresh activated environment, Ruff, pytest. If uv.lock exists, run locked sync;
  declare Ruff and pytest in the default dev dependencies. Otherwise install
  existing requirements and project dev extra plus pinned tools. Enabled tests
  fail when no tests are collected. Inputs: `python-version`, `working-directory`,
  `run-lint`, `run-tests`, `test-scope`, `runs-on`, `timeout-minutes` (default 15). See [Test scope action](#test-scope-action).
- `rust-gates.yml` runs `cargo test --workspace --locked` with the runner's
  Rust toolchain. Choose a runner with Cargo, rustc, rustdoc and required
  system libraries. Set `working-directory` to the workspace root containing
  Cargo.lock. A missing lock, a failed command or no passing standard Rust
  harness tests fails the job. Custom harnesses without standard summaries
  need a separate check. Only registry archives are cached by OS, architecture
  and lockfile hash. The optional boolean `unoptimized-test-dependencies`
  defaults to false. When enabled, Cargo receives
  `--config 'profile.test.package."*".opt-level=0'` for this test invocation.
  This overrides the wildcard dependency optimization level for tests.
  Workspace members retain their own settings. More specific package overrides
  can take precedence. Measure both build and test time before opting in,
  especially for CPU-intensive tests. Leave it off for optimization-sensitive
  checks. Inputs also include `runs-on` and `timeout-minutes`
  (default 15). For media tests on Linux x64, set `require-ffmpeg: true`.
  The pinned [FFmpeg action](#verified-ffmpeg) checks the archive digest,
  ffmpeg, ffprobe and real H.264/AAC output before tests. Other platforms fail when
  this option is enabled. By default no media tools are downloaded.
- `node-gates.yml`: Node 24, pnpm frozen-lockfile install, lint, typecheck, test, build.
  Defaults to pnpm 10.34.10; set `pnpm-version` to match the project pin.
  Requires a committed pnpm-lock.yaml and pinned packageManager in package.json
  at working-directory. Caches pnpm store and Next.js .next/cache (per dependency
  hash and commit, with dependency-matched restore). Missing enabled scripts fail.
  Set `use-npm: true` for npm ci with a committed package-lock.json instead.
  This skips pnpm setup and keys both caches on the npm lockfile.
  Inputs: `use-npm`, `node-version`, `pnpm-version`, `working-directory`, `run-lint`, `run-typecheck`, `run-tests`, `run-build`, `test-scope`, `runs-on`, `timeout-minutes` (default 15). See [Test scope action](#test-scope-action).
- `stuck-run-reaper.yml` (report only, read-only permissions everywhere) and
  `stuck-run-reaper-cancel.yml` (reports and cancels; the only workflow requesting
  `actions: write`, so only callers that choose it grant that permission). Both
  list the calling repository's runs that are queued longer than
  `queued-max-minutes` (default 120, from createdAt) or in_progress longer than
  `in-progress-max-minutes` (default 180, from startedAt), excluding their own
  run, up to 500 runs per status. They need the `gh` CLI on the runner (they fail
  with a clear message if it is missing; install it on self-hosted runners).
  Inputs: `queued-max-minutes`, `in-progress-max-minutes`, `exclude-workflows`
  (newline or comma list of workflow names or file names to skip, for deploy or
  nightly workflows that legitimately run longer than the thresholds), `runs-on`
  (REQUIRED, no default: hosted spend is frozen, so pass an allowed non-merge
  self-hosted runner such as `'["self-hosted","auditor"]'`; deliberately not
  `CI_RUNNER`, so the reaper does not queue behind the runs it reaps),
  `timeout-minutes` (default 5).

### Test scope action

`test-scope/` is a composite Action that runs a test command changed-first. With `scope: auto`
a `pull_request` run executes only what the diff against the PR base touches; every other event
(`merge_group`, `push`, `schedule`, `workflow_dispatch`) runs `full-command`. `scope: full`
always runs everything. It falls open to the full command when the base SHA is missing, the fetch
or diff fails, the diff is empty, the value or `kind` is unknown, a dependency, lockfile,
test-config or `.github/` file changed, or no safe selection exists. Selection: `kind: python`
runs changed test files plus test files naming a changed module, only when every changed file is
`.py`; `kind: node` uses `vitest related` or `jest --findRelatedTests` when `package.json` declares
one (`exec-prefix` says how to run a local binary); `kind: rust` reads `cargo metadata --no-deps`,
maps each changed file to the workspace package that owns it, adds every workspace package that
depends on those (directly or not, through normal, dev or build dependencies) and runs
`cargo test --locked -p ...` for that set. Rust falls open to the full command when any
`Cargo.toml` or `Cargo.lock`, any `build.rs`, a `rust-toolchain` file or anything under `.cargo/`
changed; when any changed file is not a `.rs` file (any crate may read a fixture or data file through
`include_str!` or at run time); when a selected package is a proc-macro crate; when a changed `.rs` file
belongs to no workspace package; when a dependency without a path names a workspace member (`[patch]`
or `[replace]` hides the link); when any path dependency points at a crate that is not a workspace
member; when `cargo metadata` fails; or when `python3` is missing. It also falls open when any crate
outside the selection could compile or read code outside its own folder, whether or not that code
changed: an `include`-named macro (`include!`, `include_str!`, `include_bytes!`, `include_dir!`, any
delimiter) or a `path =` anywhere in an attribute (`#[path]`, `#[cfg_attr(..., path = ...)]`) whose
argument is not a plain string literal resolving, from the file's own directory, inside that crate's
folder; or a symlink inside the crate that points out of it. Only plain literals are accepted and module trees
or include chains are not modelled, so `concat!(env!("OUT_DIR"), ...)` and `CARGO_MANIFEST_DIR` includes also fall open. The receipt
reason names the case. Differences from the full run that remain: `cargo test -p` unifies features only
across the selected packages, so a narrowed run can build a crate with fewer features than
`--workspace` does; and code read without an include macro or attribute, such as a test that opens
another crate's `.rs` file at run time, a proc macro that reads files (`rust-embed`'s `#[folder]`), or a
build script reading another crate's sources, is not detected. `changed-command` replaces the default selection
(the newline-separated file list path is in `$CHANGED_FILES`, the NUL-separated one in `$CHANGED_FILES_Z`, the selected rust package names one per line in `$RUST_PACKAGES`; a file name containing a newline falls open to the full command). It always writes and uploads `test-scope-receipt-*`
(`test-scope-receipt/v1`: event, requested, effective, reason, changed file count, outcome); the
upload cannot fail the job. The reusable node and python gates call it for their test step: `test-scope` (default `auto`) sets `scope`; `full` always runs the whole suite. The reusable rust gate does not call it yet; that needs a
separate change pinned to a reviewed commit of this action.

```yaml
- uses: UpIceLabs/ci-workflows/test-scope@REVIEWED_COMMIT_SHA
  with: {kind: python, full-command: python -m pytest -q}
```

### Migration to canonical gates

Existing callers pinned to old revisions remain unchanged. Before updating the
SHA, select the package manager and commit its lockfile. Add a build script
or explicitly opt out with `run-build: false` for non-build projects. For
monorepos, working-directory must point to the lockfile/package manifest root.
Use a current Actions runner supporting Node 24 actions (checkout v7 and
setup-node v7). The T0 secret scan remains unconditional and checksum pinned;
require its check separately from optional lint/test/build gates.

## Linux desktop Rust checks

For projects that already combine full-history scanning, build, test and
Clippy in one required job, keep its name, triggers, runner, timeout and
read-only permissions. Use a disposable Ubuntu x64 or ARM64 runner with
sudo, a root Cargo package and a committed Cargo.lock. Replace the steps
with the following after pinning the reviewed action revision.

```yaml
steps:
  - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1
    with:
      fetch-depth: 0
      persist-credentials: false
  - uses: UpIceLabs/ci-workflows/rust-desktop@REVIEWED_COMMIT_SHA
```

The action rejects shallow history and runs checksum-verified Gitleaks over
all fetched refs with redaction. It installs Linux GUI packages and stable
Rust with Clippy, then runs the locked build, tests and all-target Clippy.
At least one standard harness test must pass. Only default-branch pushes
can save the Rust cache. Keep any separately required secret scan in place.
The reusable Rust test workflow and its defaults are unchanged.

## Starter caller workflow

Copy `templates/ci-caller.yml` into the consumer repository and replace
`REVIEWED_COMMIT_SHA`. It sets a PR concurrency group that cancels superseded
PR runs only, a `timeout-minutes` on every job, an explicit `runs-on`
placeholder on each gate (hosted spend is frozen; no implicit ubuntu-latest), and
pinned calls to the gates. It does not call the reaper. A third-party consumer's own jobs need their own `timeout-minutes`:
a reusable gate's input only bounds the gate's job.

The reaper is a separate caller file (`templates/stuck-run-reaper-caller.yml`)
because it runs on `schedule`. Enable cancelling only after reviewing a
report-only run, then switch the caller to `stuck-run-reaper-cancel.yml` (the
commented variant in the template) and grant `actions: write` on that job.

## Runner selection

Every reusable workflow takes a `runs-on` string input. The runner is chosen in
this order:

1. The caller's `runs-on` input, a single label (`ubuntu-latest`) or a JSON array
   of labels (`'["self-hosted","linux-ci"]'`).
2. The caller's repository or organization variable `CI_RUNNER`, in the same format.
3. `ubuntu-latest`.

With no input and no `CI_RUNNER`, every workflow runs on GitHub-hosted Ubuntu, as
before. `CI_RUNNER` is read from the calling repository's variables, so set it
only where you mean every gate in that repository to move. Self-hosted use is
optional, and hosted runs remain the confirmation path.

```yaml
jobs:
  python:
    uses: UpIceLabs/ci-workflows/.github/workflows/python-gates.yml@REVIEWED_COMMIT_SHA
    with:
      runs-on: '["self-hosted","linux-ci"]'
```

Callers choose when workflows run; security scans should be invoked
on every PR without path filtering. Explicit `run-*` opt-outs are policy choices,
not passing checks. Repository dependencies and package scripts are executed;
run untrusted contributions only in disposable runners without privileged secrets.
This library does not provide or manage runners. A persistent self-hosted runner
that runs pull request code from forks or other untrusted sources is outside the
supported use; see the boundaries below.

## Reachability audit

The `reachability/` composite Action statically parses YAML and a repository's
`.github/ci-checks.json`. It checks declared security steps have unconditional
PR routes. It does not execute repository code, verify step semantics, inspect
live branch protection, or prove absence of vulnerabilities. Its process exits
nonzero for unreachable or invalid declarations; a caller may explicitly make it
advisory with `continue-on-error: true`, and must not describe that as enforcement.

```yaml
steps:
  - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1
    with:
      persist-credentials: false
  - uses: UpIceLabs/ci-workflows/reachability@REVIEWED_COMMIT_SHA
```

Example declaration for a local step:

```json
{"version":1,"checks":[{"id":"secrets","kind":"secret","workflow":".github/workflows/ci.yml","job":"verify","run":"gitleaks git --redact ."}]}
```

Remote reusable workflows need an exact `OWNER/REPO@REF=PATH` source mapping when
using the CLI; the composite Action automatically supplies its own library
revision. No remote library is downloaded implicitly. Unknown expressions,
matrices and dependency chains remain unproven. A PR can edit its own declaration;
protect CI policy changes with review and required checks outside this audit.

## Maintenance and security boundaries

- Keep gate permissions read-only. The PR-card job may edit PR bodies and executes only default-branch code.
- Do not grant public projects access to persistent internal runner groups, and
  do not point `runs-on` or `CI_RUNNER` at one for untrusted pull requests.
- Pin third-party Actions by full commit and downloaded binaries by checksum.
- Project dependency locking remains the consumer's responsibility. Python tool
  versions are pinned but their transitives are not hash-locked; this is not a
  fully hermetic build system.
- Require `verify` and `secret-scan / scan` on this library's main branch after
  checking their actual GitHub context names. Require review for workflow changes.
- Changes are distributed by consumer SHA updates, not automatic fleet-wide rollout.
- Generic utilities live here. Credentials, internal host inventories, deployment
  procedures, and operator logs belong in private repositories.

## PR card caller

Consumers that vendor the workflow package can call `pr-card.yml` by immutable
commit from `pull_request_target` on `opened`, `synchronize`, and `reopened`.
Grant the caller job `contents: read` and `pull-requests: write`. The callable
checks out the consumer's current default-branch commit and runs its package
in `vendor/workflow`. It checks the live PR head and recorded base before
editing, so older PRs can use a generator installed after they opened.
A repository that keeps the package elsewhere passes `package-directory`.

Consumers with an existing `workflow_run: requested` PR-gate dispatcher can
invoke the same callable there. Filter the caller to the primary PR workflow
so parallel gates do not refresh the same card twice. The refresh job changes
PR body metadata and has no role in merge admission.

## Verify locally

Requires Node.js 22+, npm, Python 3.12+, pytest and stable Rust with Cargo and rustdoc on PATH.

```sh
npm ci --ignore-scripts --prefix reachability
npm test --prefix reachability
node --test tests/*.test.cjs
node reachability/check-reachability.cjs .
```

GitHub-hosted CI additionally installs the pinned tool versions and executes the
composite Action and full-history secret scan. A public-fork PR must be exercised
before claiming fork integration is verified.

## License

MIT; see LICENSE. Dependencies retain their own licenses. The package.json
`private` flag prevents accidental npm publication; it does not restrict GitHub use.

## Verified FFmpeg

Add `uses: UpIceLabs/ci-workflows/ffmpeg@<full commit SHA>` before a step
that needs media tools on Linux x64 or arm64. The action requires Bash,
curl, sha256sum and tar with xz support. It checks the architecture-specific
BtbN 8.1 archive digest before extraction, encodes a short clip and verifies
H.264 and AAC streams with ffprobe before exposing both binaries on PATH.
It does not require elevated privileges or change the system installation.

## Resource lease

`lease/` is a composite Action for jobs on self-hosted runners that share mutable state
(a database, a disk, a toolchain cache). Hosted runners are ephemeral and need none.
It follows the BenchSight DEV lock (BEN-17831): a lock directory with `lease.json`
(holder, lease id, expiry). Take it before the work and give it back in a later step that
always runs:

```yaml
- uses: UpIceLabs/ci-workflows/lease@REVIEWED_COMMIT_SHA
  with: {mode: acquire, resource: dev-database, ttl-seconds: "2400", wait-seconds: "600"}
- run: ./the-shared-work
- if: always()
  uses: UpIceLabs/ci-workflows/lease@REVIEWED_COMMIT_SHA
  with: {mode: release, resource: dev-database}
```

- `ttl-seconds` must exceed the job `timeout-minutes`. Nothing renews it, so a killed runner
  frees the resource at expiry. Largest value 21600.
- `wait-seconds` bounds the wait. When it passes the step fails and the receipt says who holds the lease.
- A lease past its expiry is taken over, and the takeover is logged with the previous holder.
  A lock with no readable `lease.json` is never taken over.
- Release removes only the lease this job took. If acquire failed, or the lease was taken over
  after expiry, release changes nothing and passes.
- Receipt: `$RUNNER_TEMP/lease-receipts/<resource>.jsonl`, also shown in the step summary.
- Lock directories live under `~/.ci-leases` on the runner unless `root` is set.
- Resource names match `[A-Za-z0-9][A-Za-z0-9._-]{0,63}`.
- Never hold a lease around a job that decides a merge on mothership, auditor or gatekeeper.
