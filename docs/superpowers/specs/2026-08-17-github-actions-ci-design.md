# GitHub Actions CI Design

Date: 2026-08-17
Status: Implemented and verified.

> **Update 2026-08-29 — solo direct-main mode.** The repo is maintained
> solo with direct pushes to `main` (AGENTS.md integration workflow). The
> §7 required-PR-review and required-status-check gates are **no longer
> applied** (verified via `gh api .../branches/main/protection`: neither
> `required_status_checks` nor `required_pull_request_reviews` is set).
> Still in force: `enforce_admins`, `required_linear_history`,
> `allow_force_pushes: false`, `allow_deletions: false`,
> `required_conversation_resolution`. The `CI` workflow is post-push
> verification: it runs on `push` to `main` **and `feat/**`**, on PRs if
> any are opened, and on manual dispatch — it is no longer a merge gate.
> §7 below is kept as the historical v1 design.

## 1. Context

QuartCat is a pure npm plugin for the opencode TUI. It currently has no
continuous integration: `bun run typecheck`, `bun test`, and `bun run build`
run only on developers' machines. This document specifies the complete CI
system: a single GitHub Actions workflow at `.github/workflows/ci.yml`, the
repository-level prerequisites it depends on (committed `bun.lock`,
`packageManager` declaration), and the classic branch protection rules on
`main` that make the CI job a hard merge gate.

The design is deliberately minimal: one job, one OS, no build matrix, no
caching. The workflow is the quality gate; everything else is out of scope
(§10).

## 2. Architecture

```
Repo root
├── .github/workflows/ci.yml   single workflow, single job "CI"
├── bun.lock                   committed text lockfile (new)
└── package.json               gains "packageManager": "bun@1.3.14"
```

```
Pull request / push to main / manual dispatch
        │
        ▼
GitHub Actions: workflow "CI" (ci.yml)
        │  concurrency group per ref; stale PR runs cancelled
        ▼
Job "CI" on ubuntu-latest
  1. actions/checkout@v4
  2. oven-sh/setup-bun@v2 (bun-version: 1.3.14)
  3. bun install --frozen-lockfile
  4. bun run typecheck
  5. bun test
  6. bun run build
        │  first failing step fails the whole job
        ▼
Check run "CI" reported on the commit
        │
        ▼
main branch protection (classic)
  PR required · 1 approval · required check "CI" (strict)
  dismiss stale · enforce admins · no force push/delete
  conversation resolution · linear history
        │
        ▼
Merge allowed only when all rules pass
```

Rules:

- **One job, one name.** The job's display name is exactly `CI`. That string
  is what branch protection requires as a status check context. Renaming the
  job silently removes the gate.
- **Sequential steps, fail-fast.** Steps run in order; the first non-zero
  exit aborts the job. No `continue-on-error`, no retries.
- **No caching.** `bun install --frozen-lockfile` on `ubuntu-latest` against
  this dependency set is fast enough. Adding `actions/cache` for
  `~/.bun/install/cache` is a deliberate non-goal until install time
  measurably hurts.

## 3. Workflow file

`.github/workflows/ci.yml` in full:

```yaml
name: CI

on:
  pull_request:
    branches: [main]
  push:
    branches: [main]
  workflow_dispatch:

permissions:
  contents: read

concurrency:
  group: ci-${{ github.ref }}
  cancel-in-progress: ${{ github.event_name == 'pull_request' }}

jobs:
  ci:
    name: CI
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: oven-sh/setup-bun@v2
        with:
          bun-version: 1.3.14
      - run: bun install --frozen-lockfile
      - run: bun run typecheck
      - run: bun test
      - run: bun run build
```

### Triggers

- `pull_request` targeting `main`: the merge gate. Runs on the synthetic
  merge commit GitHub creates for every PR update.
- `push` to `main`: post-merge verification. Catches environment drift even
  though protected merging is always through PRs.
- `workflow_dispatch`: manual validation of main or any branch from the
  Actions tab, used for the initial acceptance run (§9) and later triage.

### Concurrency

Group key `ci-${{ github.ref }}` scopes runs per branch/PR. For pull
requests, `cancel-in-progress: true` cancels a superseded run when new
commits arrive — the old result is meaningless and burning minutes on it is
waste. Pushes to `main` are never cancelled (`cancel-in-progress: false`
there): every landed commit verifies to completion.

## 4. Data flow

1. A git event (PR opened/synchronized, push to main, or manual dispatch)
   creates a webhook delivery to GitHub Actions.
2. Actions materializes a workflow run from `ci.yml` at the triggering ref,
   creating a **check run** named after the job (`CI`) on that commit.
3. The runner provisions `ubuntu-latest`, checks out the ref, installs Bun
   1.3.14 via `setup-bun`, and restores dependencies with
   `bun install --frozen-lockfile`. `--frozen-lockfile` makes the install
   read-only: if `package.json` and `bun.lock` disagree, the step exits
   non-zero instead of silently resolving new versions.
4. `bun run typecheck` (`tsc --noEmit`), `bun test` (Bun's built-in runner),
   and `bun run build` (`clean:dist && build:plugin && tsc
   --emitDeclarationOnly`) each stream logs to the check run. First failure
   short-circuits.
5. The check run's conclusion (`success`/`failure`) is surfaced on the PR.
   Branch protection reads the `CI` context: missing or failing blocks the
   merge button; green plus one approval unlocks it.
6. On merge, the `push` event on `main` re-runs the same workflow,
   publishing the authoritative post-merge result.

No artifacts, deployments, or cross-job data: each run is self-contained and
ephemeral.

## 5. Permissions and security

- **Workflow token: `permissions: contents: read`** at the top level. The
  job needs to check out code and nothing else; the `GITHUB_TOKEN` is denied
  all other scopes (no `pull-requests: write`, no `packages`, no id-token).
- **Third-party actions are version-pinned** (`actions/checkout@v4`,
  `oven-sh/setup-bun@v2`). Pinning to commit SHAs is a possible future
  hardening, deliberately not adopted in v1.
- **Secrets: none.** The job uses no repository secrets, so forked PRs run
  the identical workflow with no secret exposure surface.
- **Lockfile as integrity pin:** `--frozen-lockfile` guarantees the reviewed
  dependency graph is exactly what CI executes (§6).
- **Branch protection `enforce_admins: true`** (§7): no human account,
  including admins, can bypass the gate.

## 6. Lockfile and toolchain pinning

Two committed artifacts pin the toolchain before the workflow exists:

- **`bun.lock` is committed to the repository.** It is generated locally by
  `bun install` on Bun 1.3.14 and added in the same implementation commit.
  CI treats it as read-only via `--frozen-lockfile`; any PR that changes
  `package.json` dependencies without regenerating `bun.lock` fails at the
  install step.
- **`package.json` gains `"packageManager": "bun@1.3.14"`.** This declares
  the canonical Bun version for local tooling that honors the field. The
  workflow pins the same version explicitly via
  `setup-bun` (`bun-version: 1.3.14`) rather than reading the field, so the
  CI environment does not depend on a convention. The two pins must agree;
  bumping Bun means changing both in one commit.

`bun.lockb` (the legacy binary lockfile name) is not used; Bun 1.3.x emits
the text-format `bun.lock`.

## 7. Branch protection (classic) on `main`

Implemented via the GitHub REST API — not the UI — so the settings are
scriptable, reviewable, and re-applicable. The payload is stored as
`protection.json` when applied (implementation detail; the file is not part
of the repo):

```json
{
  "required_status_checks": {
    "strict": true,
    "contexts": ["CI"]
  },
  "enforce_admins": true,
  "required_pull_request_reviews": {
    "dismiss_stale_reviews": true,
    "require_code_owner_reviews": false,
    "required_approving_review_count": 1
  },
  "restrictions": null,
  "required_linear_history": true,
  "allow_force_pushes": false,
  "allow_deletions": false,
  "required_conversation_resolution": true
}
```

Apply:

```
gh api -X PUT repos/{owner}/{repo}/branches/main/protection \
  --input protection.json
```

Rule-by-rule:

| Setting | Value | Effect |
|---|---|---|
| `required_pull_request_reviews.required_approving_review_count` | 1 | Every change to `main` arrives via PR with ≥1 approving review |
| `dismiss_stale_reviews` | true | New commits after approval dismiss it; re-review required |
| `required_status_checks.contexts` | `["CI"]` | The job name from §3 is the required check context |
| `required_status_checks.strict` | true | PR must be up to date with `main` before merging; the check must have run against the current tip |
| `enforce_admins` | true | Rules bind administrators too; no bypass path |
| `allow_force_pushes` | false | `main` history is append-only |
| `allow_deletions` | false | `main` cannot be deleted |
| `required_conversation_resolution` | true | All review threads must be resolved before merge |
| `required_linear_history` | true | Merge commits are rejected; squash or rebase merges only |
| `restrictions` | null | No per-user/team push allowlist (protection applies to everyone) |

Verification of applied settings:

```
gh api repos/{owner}/{repo}/branches/main/protection
gh api repos/{owner}/{repo}/branches/main/protection/required_status_checks
```

The GET response must echo every field above. This is the acceptance
evidence for §9.

## 8. Error handling

The workflow has no error-handling logic of its own; correctness comes from
fail-fast defaults that are specified here as decisions:

- **Install drift:** `bun install --frozen-lockfile` exits non-zero when
  `package.json` and `bun.lock` are out of sync. Remedy is always the same:
  regenerate `bun.lock` locally and commit it in the same PR.
- **Step failure:** any non-zero exit (type errors, failing tests, build
  failure) fails the job immediately. Later steps do not run, keeping logs
  short and the failing step unambiguous.
- **Flaky reruns:** a failed run is re-triggered via the Actions UI
  ("Re-run jobs") or by pushing. There is no automatic retry — retries mask
  genuinely flaky tests instead of surfacing them.
- **Cancelled runs:** superseded PR runs show as cancelled, not failed, and
  do not affect the required check of the newest run.
- **Protection misconfiguration:** if the required context `CI` and the job
  name drift apart (job renamed), PRs block with "Expected — Waiting for
  status to be reported". Detection: the check never appears; fix is to
  restore the job name `CI` or update the protection contexts to match.
- **Bun version EOL:** if `setup-bun` cannot resolve 1.3.14 (registry
  retirement), the setup step fails loudly. Remedy: bump `bun-version` and
  `packageManager` together in one commit.

## 9. Testing and acceptance

CI for CI is behavioral. Acceptance steps after implementation, in order:

1. **Local lockfile proof:** `git checkout` a clean tree, `bun install
   --frozen-lockfile` exits 0 without modifying `bun.lock`. A hand-edited
   `package.json` version makes the same command exit non-zero (then
   revert).
2. **Dispatch run on main:** `workflow_dispatch` → run completes green.
   Log shows all four commands executed in order on `ubuntu-latest` with
   Bun 1.3.14.
3. **PR gate proof:** open a throwaway PR with a deliberate type error →
   check `CI` fails, merge button blocked. Fix pushed → check re-runs,
   superseded run shows cancelled. Close PR unmerged.
4. **Protection proof:** `gh api .../branches/main/protection` returns the
   exact payload from §7. On the test PR: merging is impossible with zero
   approvals and with unresolved conversations; linear-history requirement
   is visible in the merge options.
5. **Admin enforcement proof:** attempting an admin-side direct push to
   `main` (or force push) is rejected by the server.

Only when 1–5 pass is the system considered live.

## 10. Non-goals

Explicitly out of scope for this design:

- Build matrix (multi-OS, multi-Bun-version). QuartCat ships to developers'
  machines via npm; one green Linux pipeline is the gate.
- Dependency/action caching (`actions/cache`), see §2.
- Lint/format checks (no linter is configured in the repo; adding one is a
  separate decision).
- Release, publish, changelog, or versioning jobs.
- Artifact uploads, coverage reporting, badges.
- CodeQL / dependency-review / scorecard workflows.
- Rulesets (the newer GitHub abstraction): classic branch protection is the
  chosen mechanism for its stable, scriptable API.
- Commit-SHA pinning of third-party actions (noted in §5 as future
  hardening).
