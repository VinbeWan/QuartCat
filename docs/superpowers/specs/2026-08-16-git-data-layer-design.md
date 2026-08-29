# Git Data Layer Design

Date: 2026-08-16
Status: Implemented and verified (2026-08-16).

## 1. Context

QuartCat's sidebar Panels (commit heatmap, branch topology, worktree overlay —
ADRs 0001–0003) all read from the local git repository. ADR-0007 fixed how:
spawn the system `git` binary via `node:child_process`, never isomorphic-git
or an API. This document specifies the concrete module, `src/git.ts`: the
public async API the Panels will call, the private spawn runner underneath,
the exact git commands and their machine-stable output parsing, structured
error semantics, timeout/cancellation behavior, and the test strategy.

This layer is a **read-only domain API**. It knows nothing about opencode's
TUI surface, `@opentui/solid`, Panels, refresh loops, or caching. Those are
upstream concerns wired later.

## 2. Architecture

```
src/git.ts
├── public async domain API        (exported)
│     getCommitHeatmap(cwd, opts?)   → DayCount[]
│     getTopology(cwd, opts?)        → TopologyEntry[]
│     getWorktrees(cwd, opts?)       → WorktreeInfo[]
├── GitDataError + GitDataErrorCode  (exported)
└── private runGit(args, opts)       (module-internal spawn runner)
```

Rules:

- **One file, one layer.** Everything git-spawning lives in `src/git.ts`.
  Nothing else in the repo imports `node:child_process`.
- **`cwd` is explicit.** Every public function takes `cwd: string` as its
  first parameter. The layer never reads `process.cwd()`. Callers (Panel
  wiring, later) own the decision of which repository is "current".
- **Async only.** The public API returns `Promise<...>` and runs through a
  single private `runGit()` helper wrapping `spawn` from
  `node:child_process`. (ADR-0007 mentioned `spawnSync` as acceptable for a
  first render; this design goes straight to async `spawn` so the same path
  serves initial render and later refresh loops without a rework.)
- **Node builtins only.** No new dependencies. Imports: `node:child_process`
  and (in tests) `node:fs`, `node:os`, `node:path`.
- **Machine-stable formats.** Commands use `--porcelain` / NUL-separated
  `--format` strings rather than parsing human output. Where this document's
  exact command text differs from ADR-0007's illustrative examples (e.g.
  `--oneline` vs `--format=%h%x00...`), this document is the refined decision;
  ADR-0007's *choice to spawn the binary* stands unchanged.

## 3. Public API

```ts
// ---- Result models -------------------------------------------------------

/** One day of commit activity for the heatmap. */
interface DayCount {
  date: string;   // "YYYY-MM-DD", author-local date
  count: number;  // commits that day
}

/** One row of the current-branch topology (ADR-0003: HEAD's line only). */
interface TopologyEntry {
  hash: string;   // abbreviated commit hash (%h)
  subject: string; // commit subject line (%s)
  refs: string[];  // decorations on this commit, e.g. ["HEAD -> main", "origin/main"]
}

/** One linked worktree. */
interface WorktreeInfo {
  path: string;      // absolute path of the worktree
  head: string;      // full commit hash it points at
  branch: string | null; // local branch ref checked out, or null when detached
  detached: boolean;
  bare: boolean;
  prunable: boolean;
}

// ---- Queries -------------------------------------------------------------

interface HeatmapOptions {
  /** Days back from now. Default 365. */
  sinceDays?: number;
  /** Override the private-wall identity; omitted means git config user.email. */
  author?: string;
  signal?: AbortSignal;
}

interface TopologyOptions {
  /** Max commits to return. Default 50. */
  limit?: number;
  signal?: AbortSignal;
}

interface WorktreeOptions {
  signal?: AbortSignal;
}

function getCommitHeatmap(cwd: string, opts?: HeatmapOptions): Promise<DayCount[]>;
function getTopology(cwd: string, opts?: TopologyOptions): Promise<TopologyEntry[]>;
function getWorktrees(cwd: string, opts?: WorktreeOptions): Promise<WorktreeInfo[]>;
```

When `author` is omitted, `getCommitHeatmap` first runs
`git config --get user.email` and uses that exact email as the private-wall
identity. An explicit `author` override is trimmed of leading/trailing
whitespace before use, then matched exactly. A missing or empty configured
email raises `identity-not-configured`; the API never silently changes the
default to all authors. Tests may pass an explicit author to avoid depending
on host configuration.

Result-shape contracts:

- `getCommitHeatmap` returns only days with ≥1 commit, sorted ascending by
  `date`. Empty repo / no matching commits → `[]` (not an error).
- `getTopology` returns entries newest-first (git log order). Unborn branch →
  `[]` (not an error). A commit with no decorations → `refs: []`.
- `getWorktrees` returns entries in git's order (main worktree first). A
  non-worktree repo still returns its main working tree (`git worktree list`
  always lists ≥1 entry on a valid repo).

## 4. Commands and parsing

All commands run with `env` untouched except as tests override it (§7), and
never with a pager: the runner passes
`env: { ...process.env, GIT_PAGER: "cat", LC_ALL: "C" }` so nothing blocks on
a TTY and stderr diagnostics stay English regardless of host locale — the
§5 classification patterns (`not a git repository`) must not break on a
localized git. `LC_ALL` is set *after* the caller env spread, so it cannot
be overridden.

### 4.1 Heatmap

```
git log --all --format=%aE%x00%aI%x00 --since=<days> days ago
```

- `%aE` is the canonical author email and `%aI` is the strict ISO 8601 author
  date with offset, e.g. `2026-08-16T10:24:00+08:00`.
- Parse NUL-separated pairs and retain only records whose `%aE` exactly equals
  the resolved identity. Do not use `--author=<email>` as the only filter:
  Git treats that value as a regular expression.
- Take `date = authorIso.slice(0, 10)` — the author-local calendar date is the
  first 10 characters of `%aI` by ISO definition. Bucketing is a `Map<string,
  number>` keyed on that substring.
- `--since="<days> days ago"` is git's own relative-date syntax; no date math
  in QuartCat.
- `--all` because the heatmap answers "how much did I work", which crosses
  branches (ADR-0001 scoping; ADR-0003 keeps *topology* current-branch-only).
- Output is NUL-separated email/date pairs; an empty result is valid.

### 4.2 Topology

```
git log --no-color -n <limit> --format=%h%x00%s%x00%D%x00
```

Format fields, NUL-separated (`%x00`):

| Field | Token | Meaning                     |
|-------|-------|-----------------------------|
| hash  | `%h`  | abbreviated commit hash     |
| subject | `%s` | subject line                |
| refs  | `%D`  | ref names, comma-separated  |

Each record contributes three field tokens (hash, subject, refs) followed by
git's record-separating newline; after removing the trailing whitespace token,
flat splitting on `\0` and grouping by 3 is the whole parser — no regex against
human text, immune to subjects containing parentheses, commas, or `%`.

- `refs` parses from `%D` by splitting on `", "` (git's decorator separator),
  empty `%D` → `[]`. `HEAD` decorations keep their `HEAD -> branch` prose
  form; consumers that need structured HEAD-ness read `refs[0]`-style strings,
  which is sufficient for the overlay (ADR-0002).
- No `--graph`: ADR-0003 renders the current-branch line as a row list; merge
  crossings are a rendering concern, not a data-shape concern (ADR-0010).
- NUL-token parsing, not `--oneline` splitting: `--oneline` is a
  human-facing alias with no stability guarantee between git versions;
  `--format` field offsets are git's documented machine interface.

### 4.3 Worktrees

```
git worktree list --porcelain
```

Output is blank-line-separated records of `key value` lines, first line of
each record is `worktree <path>`. Parse per record:

| Key            | Maps to                                          |
|----------------|--------------------------------------------------|
| `worktree <p>` | `path`                                           |
| `HEAD <h>`     | `head`                                           |
| `branch <ref>` | `branch` = ref with `refs/heads/` prefix stripped |
| `detached`     | `detached: true`, `branch: null`                 |
| `bare`         | `bare: true`                                     |
| `prunable ...` | `prunable: true`                                 |

Keys absent ⇒ boolean `false`. Unknown keys are ignored (forward-compatible
with new git versions). One shape exception: a bare repo's record is just
`worktree <path>` + `bare` — no `HEAD` line — and is accepted with
`head: ""` (the model keeps `head` a required string). Every other record
must carry non-empty `worktree` and `HEAD` lines or the parser raises
`parse-error`. `--porcelain` is git's stability guarantee: field
keys will not be renamed and new keys are append-only.

## 5. Error semantics

One error type travels the whole layer:

```ts
type GitDataErrorCode =
  | "invalid-input"  // cwd/options violate the public API contract
  | "git-not-found"   // spawn failed with ENOENT: no git binary on PATH
  | "not-a-repo"      // git itself reported: not a git repository
  | "git-exit-error"  // any other non-zero exit
  | "timeout"         // exceeded timeoutMs
  | "aborted"         // caller's AbortSignal fired
  | "identity-not-configured" // no user.email and no explicit author (§3)
  | "parse-error";    // output not in the documented porcelain/format shape

class GitDataError extends Error {
  readonly name = "GitDataError";
  readonly code: GitDataErrorCode;
  readonly command: string;      // e.g. "git log --format=%aI ..." (args joined; never includes env)
  readonly exitCode: number | null;
  readonly stderr: string;       // trimmed; "" when unavailable
  override readonly cause?: unknown; // original spawn/parse error when present
}
```

Classification rules, applied in this order by `runGit`:

1. Spawn `error` event with `code === "ENOENT"` → `"git-not-found"`.
2. Caller signal fired → `"aborted"` (even if the child also exited).
3. Killed by our timeout → `"timeout"`.
4. Exit code `128` **and** stderr matches `/not a git repository/` →
   `"not-a-repo"`. (128 is git's generic fatal-exit; the stderr pattern is
   what disambiguates.)
5. Other non-zero exit → `"git-exit-error"` with `exitCode` and `stderr`.
6. Invalid public input → `"invalid-input"`, before spawning any process.
7. Zero exit but parsing throws → `"parse-error"`, wrapping the parse
   exception as `cause`.

Callers (`Panel` wiring, later) match on `instanceof GitDataError` then
switch on `.code`. Wrapping *all* failure modes in one class keeps Panel
error rendering a single code path; distinguishing codes keeps the messages
actionable ("git not found on PATH" vs "not a git repository").

## 6. Timeout and cancellation

- Default timeout: **5000 ms** per git invocation, overridable per call site
  inside `runGit` (not part of the public options — operators tune it, users
  of the API don't).
- Mechanism: `setTimeout` armed at spawn; on fire, the handler first checks
  `child.exitCode`/`child.signalCode` — if the child already exited (its
  `close` event is imminent), the timer stands down and `close` settles the
  invocation with the real exit code, so a completed run is never misreported
  as a timeout. Otherwise `child.kill("SIGKILL")` and reject with
  `GitDataError({ code: "timeout" })`. `SIGTERM` is not
  attempted first — `git log`/`worktree list` are read-only and
  prompt-kill-safe, and a two-stage kill just delays a hung process's
  rejection.
- Cancellation: `opts.signal` (standard `AbortSignal`) is forwarded from every
  public function. The runner attaches one listener: on abort, kill the child
  and reject `"aborted"`. Listener is removed in a `finally` so there is no
  listener leak across repeated queries on a shared signal.
- Streams are drained (`stdout`/`stderr` data handlers active from spawn) so
  a command with unexpectedly large output cannot deadlock on a full pipe
  buffer before the timeout would fire; output is buffered in memory as
  strings, fine for these three bounded commands, and the timeout is the
  backstop.

## 7. Test strategy

Framework: **`bun:test`** (`bun test`), matching the project's bun toolchain.

Every test builds a **real temporary git repository** — no mocks, no fixture
tarballs, no parsing tests against canned strings. If git parsing regresses,
it regresses against real git output, which is the only output that matters.

Scaffolding (`src/git.test.ts` or adjacent test file, per-point helpers):

- `mkdtemp(join(os.tmpdir(), "quartcat-git-test-"))` per test; `rm` in
  `afterEach`.
- Repo init: `git init`, `git config user.email test@quartcat.local`,
  `git config user.name Test` (local scope — global config is never
  touched), plus env `GIT_CONFIG_NOSYSTEM=1` so the host's system config
  can't perturb results.
- Deterministic dates: commits are created with explicit
  `GIT_AUTHOR_DATE` / `GIT_COMMITTER_DATE` env vars, so heatmap buckets are
  exact and the suite is timezone-stable (a `2026-01-01T12:00:00+00:00`
  author date buckets to `2026-01-01` on any machine).

Coverage per query:

- **Heatmap:** 3 commits across 2 distinct days → exactly 2 `DayCount`s with
  correct counts and ascending order; exact configured-author filtering
  excludes other-author commits; missing `user.email` →
  `identity-not-configured`; empty repo (or no commits in window) → `[]`.
- **Topology:** linear history → newest-first entries with non-empty `hash`/
  `subject`; a commit with a branch ref has it in `refs`; unborn branch → `[]`.
- **Worktrees:** `git worktree add <dir> <branch>` → both entries returned,
  `branch` stripped of `refs/heads/`; a detached worktree (`git worktree add
  --detach`) → `detached: true`, `branch: null`.
- **Errors:** `cwd` not a repo → `GitDataError` with code `"not-a-repo"`;
  aborted `AbortSignal` before/at call → `"aborted"`; non-zero git error for
  another reason (e.g. bad `--author` value git rejects) → `"git-exit-error"`.
  (`"git-not-found"`, `"timeout"`, `"parse-error"` are exercised by unit-
  calling the private runner indirectly only if trivially reachable; otherwise
  their classification rules are reviewed, not tested — forcing PATH-poisoning
  or hangs into CI is more flake than value. Runner stays module-private.)

Tests are skipped (not failed) when no `git` binary is available, checked
once via `git --version`.

## 8. Explicit non-goals

- **No caching.** Every call spawns fresh. Caching is a Panel-refresh concern
  (ADR-0009, `refresh_ms`), never this layer's.
- **No TUI anywhere.** Nothing in `src/git.ts` imports `@opentui/*`,
  `@opencode-ai/*`, or any rendering code. Result models are plain data.
- **No commit-detail surface.** No per-commit diff/stat/show query. The
  expand-via-dialog interaction (ADR-0006) is unspecified for data needs;
  when it lands, it gets its own design pass, not a backfit here.
- **No git writes.** This layer never runs a mutating git command. `git
  worktree add` appears only inside *tests* as scaffolding.
- **No background refresh loop / scheduling.** Callers decide when to call.
- **No all-branches topology, no GitHub API, no isomorphic-git.** (ADRs
  0001, 0003, 0007.)
- **No shell string interpolation.** All invocation is `spawn("git", args[])`
  with an argument array; user-influenced values (`author`) travel as
  separate argv entries, never inside a `--author=${x}` template evaluated
  by a shell.

## 9. Delivery stages

1. **Stage 1 — runner + errors.** `runGit`, `GitDataError`, timeout/abort
   plumbing. No queries yet. Verifiable by `tsc --noEmit`.
2. **Stage 2 — queries.** The three public functions + their parsers.
   Verifiable by `tsc --noEmit`.
3. **Stage 3 — tests.** Real-temp-repo suite per §7. Verifiable by `bun test`.
4. **Stage 4 — integration build.** `bun run build` stays green with the new
   module (it is bundled only if imported; `src/git.ts` compiles standalone
   under `tsc`).

Stages land as separate commits in that order.

## 10. Acceptance criteria

- `bun run build` and `bun run typecheck` succeed with `src/git.ts` present.
- `bun test` passes the suite in §7, on a machine whose only git is on PATH.
- Every `GitDataErrorCode` value has exactly one classification branch in
  `runGit`, reachable per the rules in §5, and no public function throws
  anything that is not a `GitDataError`.
- `cwd` is a required first parameter on all three public functions; a grep
  of `src/git.ts` finds no `process.cwd()`.
- A grep of `src/` (excluding tests) finds no other `node:child_process`
  import.
- No state is retained between calls: a module-level `grep` for mutable
  `let`/`Map`/`WeakMap` outside function scope finds none (parsers' local
  `Map`s are fine).
- Commands match §4 exactly: `%aE/%aI` NUL-pair heatmap with `--all`,
  NUL-separated topology format, `--porcelain` worktrees, and
  `GIT_PAGER=cat` + `LC_ALL=C` env on every spawn (the latter forced after
  caller env).
- Nothing from §8 (caching, TUI imports, commit-detail queries, git writes
  outside tests, shell interpolation) is present.
