# CI library

Keep this package independent of private infrastructure and task trackers.
Run the README verification commands for code changes. Preserve failure exit
codes and explicit non-enforcement status for advisory checks. Changes to GitHub
workflows require review and real hosted CI evidence before release. Never add
secrets or privileged PR execution here, and do not make this library's own CI
depend on a persistent self-hosted runner. The reusable gates do take a `runs-on`
input, with a `vars.CI_RUNNER` fallback and `ubuntu-latest` as the default, so
callers (CEO decision, 2026-11-06, BEN-17190) choose their own runner; keep the
default hosted and keep the three workflows' expressions identical. Pin
third-party Actions and document consumer-facing compatibility changes.

Permissions are read-only by default. The cancellation exception is
`stuck-run-reaper-cancel.yml`, the only file requesting `actions: write`
(job-level, because cancelling a run needs it). `stuck-run-reaper.yml` is
report-only and read-only everywhere; the two are separate files because GitHub
validates a called workflow's requested permissions for all jobs at startup. A
caller grants `actions: write` itself only to use the cancel workflow.

The PR-card callable is the only job allowed `pull-requests: write`.
It must execute the workflow package from the consumer's current default-branch SHA and
use PR metadata only as data. It never checks out a PR head.
