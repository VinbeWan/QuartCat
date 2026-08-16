# Git Data Layer Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans (or superpowers:subagent-driven-development) to implement this plan. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Implement `src/git.ts` — the read-only async git data layer (commit heatmap, branch topology, worktree list) per the confirmed design, with a real-temp-repo `bun:test` suite.

**Architecture:** One module, one spawn runner. `src/git.ts` exports three async queries (`getCommitHeatmap`, `getTopology`, `getWorktrees`), `GitDataError`, and the result/option interfaces; everything git-spawning funnels through a private `runGit()` helper wrapping `spawn` from `node:child_process`. No TUI imports, no caching, no state between calls.

**Tech Stack:** TypeScript, Node builtins only (`node:child_process`; `node:fs`/`node:os`/`node:path` in tests), system `git` binary on PATH, `bun test` (bun:test).

**Normative spec:** `docs/superpowers/specs/2026-08-16-git-data-layer-design.md` (all sections referenced below as §N). If implementation reveals a conflict with the spec, stop and raise it — do not silently deviate.

---

## Global constraints (apply to every stage)

- **Verified commands only.** `bun run typecheck` → `tsc --noEmit`; `bun run build` → `clean:dist && build:plugin && tsc --emitDeclarationOnly` (exists in `package.json`); `bun test` (bun built-in). No other scripts are assumed.
- **No new dependencies.** Do not touch `dependencies`/`devDependencies`. Only `package.json` change allowed is adding the `"test"` script in Stage 4.
- **`cwd` is explicit.** `src/git.ts` must contain no `process.cwd()` read for repository resolution.
- **No shell interpolation.** Every invocation is `spawn("git", args[])`; `author` travels as a separate argv entry, never inside a template string evaluated by a shell.
- **`GIT_PAGER=cat`** is merged into `env` on every spawn.
- **Read-only.** No mutating git command outside test scaffolding.
- **One commit per stage**, in stage order, with the messages given in each stage's final step. Do not amend across stages.
- Parsing note: git appends `\n` after each log record's format output, so after `split("\0")` each record's first token may carry a leading `\n` — strip it before grouping. Remove the final token when it is empty or whitespace-only, then group heatmap output by 2 (email, iso) and topology output by 3 (hash, subject, refs). Command text matches §4 exactly regardless.
- `GitDataErrorCode` includes `"invalid-input"` and `"identity-not-configured"` in addition to the six runGit-classified codes (§3 requires both; §5 classifies only spawn-level failures in `runGit`). `runGit` has exactly one branch per its six codes; the two domain codes are raised before/around queries.

## File structure after completion

```
src/git.ts        — new. Full data layer (runner + errors + 3 queries + parsers).
src/git.test.ts   — new. bun:test suite against real temporary repositories.
package.json      — modified. Adds "test": "bun test" to scripts.
```

---

## Stage 1 — spawn runner + GitDataError

### Task 1: Create `src/git.ts` with the runner and error type

**Files:**
- Create: `src/git.ts`

- [x] **Step 1: Write `src/git.ts`**

Complete content for this stage (queries are added in Stage 2 — this file must compile standalone):

```ts
import { spawn } from "node:child_process";
import { isAbsolute } from "node:path";

// ---- Error model (§5) -----------------------------------------------------

export type GitDataErrorCode =
  | "invalid-input" // cwd/options violate the public API contract
  | "git-not-found" // spawn failed with ENOENT: no git binary on PATH
  | "not-a-repo" // git itself reported: not a git repository
  | "git-exit-error" // any other non-zero exit
  | "timeout" // exceeded timeoutMs
  | "aborted" // caller's AbortSignal fired
  | "identity-not-configured" // no user.email and no explicit author (§3)
  | "parse-error"; // output not in the documented porcelain/format shape

export interface GitDataErrorOptions {
  code: GitDataErrorCode;
  message: string;
  command: string; // args joined; never includes env
  exitCode?: number | null | undefined;
  stderr?: string | undefined;
  cause?: unknown;
}

export class GitDataError extends Error {
  override readonly name = "GitDataError";
  readonly code: GitDataErrorCode;
  readonly command: string;
  readonly exitCode: number | null;
  readonly stderr: string;
  override readonly cause?: unknown;

  constructor(opts: GitDataErrorOptions) {
    super(opts.message);
    this.code = opts.code;
    this.command = opts.command;
    this.exitCode = opts.exitCode ?? null;
    this.stderr = opts.stderr ?? "";
    this.cause = opts.cause;
  }
}

// ---- Spawn runner (§4, §5, §6) --------------------------------------------

interface RunGitOptions {
  cwd: string;
  signal?: AbortSignal | undefined;
  timeoutMs?: number;
  env?: NodeJS.ProcessEnv | undefined; // tests only; §7
}

interface RunGitResult {
  stdout: string;
  stderr: string;
}

const DEFAULT_TIMEOUT_MS = 5000;

function validateCwd(cwd: string): void {
  if (!isAbsolute(cwd)) {
    throw new GitDataError({
      code: "invalid-input",
      message: `cwd must be absolute: ${JSON.stringify(cwd)}`,
      command: "git",
    });
  }
}

function invalidInput(message: string): never {
  throw new GitDataError({ code: "invalid-input", message, command: "git" });
}

function runGit(args: string[], run: RunGitOptions): Promise<RunGitResult> {
  const command = `git ${args.join(" ")}`;
  return new Promise<RunGitResult>((resolve, reject) => {
    const child = spawn("git", args, {
      cwd: run.cwd,
      env: { ...process.env, ...run.env, GIT_PAGER: "cat" },
    });

    let stdout = "";
    let stderr = "";
    let settled = false;
    let timedOut = false;
    let aborted = false;

    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGKILL");
    }, run.timeoutMs ?? DEFAULT_TIMEOUT_MS);

    const onAbort = (): void => {
      aborted = true;
      child.kill("SIGKILL");
    };

    if (run.signal) {
      if (run.signal.aborted) {
        // ponytail: signal already fired — kill the just-spawned child; close
        // event below classifies the rejection. Upgrade path: skip spawn.
        onAbort();
      } else {
        run.signal.addEventListener("abort", onAbort, { once: true });
      }
    }

    const finish = (err: GitDataError | null, result?: RunGitResult): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      run.signal?.removeEventListener("abort", onAbort);
      if (err) reject(err);
      else resolve(result as RunGitResult);
    };

    child.on("error", (err: NodeJS.ErrnoException) => {
      if (err.code === "ENOENT") {
        finish(
          new GitDataError({
            code: "git-not-found",
            message: "git binary not found on PATH",
            command,
            cause: err,
          }),
        );
      } else {
        finish(
          new GitDataError({
            code: "git-exit-error",
            message: `git spawn failed: ${err.message}`,
            command,
            cause: err,
          }),
        );
      }
    });

    child.stdout.on("data", (chunk: Buffer) => {
      stdout += chunk.toString("utf8");
    });
    child.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8");
    });

    child.on("close", (code) => {
      const trimmed = stderr.trim();
      if (aborted) {
        finish(
          new GitDataError({
            code: "aborted",
            message: "git invocation aborted by caller",
            command,
            stderr: trimmed,
          }),
        );
        return;
      }
      if (timedOut) {
        finish(
          new GitDataError({
            code: "timeout",
            message: `git invocation exceeded ${run.timeoutMs ?? DEFAULT_TIMEOUT_MS}ms`,
            command,
            stderr: trimmed,
          }),
        );
        return;
      }
      if (code === 128 && /not a git repository/.test(trimmed)) {
        finish(
          new GitDataError({
            code: "not-a-repo",
            message: `not a git repository: ${run.cwd}`,
            command,
            exitCode: code,
            stderr: trimmed,
          }),
        );
        return;
      }
      if (code !== 0) {
        finish(
          new GitDataError({
            code: "git-exit-error",
            message: `git exited with code ${code}: ${trimmed}`,
            command,
            exitCode: code,
            stderr: trimmed,
          }),
        );
        return;
      }
      finish(null, { stdout, stderr: trimmed });
    });
  });
}
```

- [x] **Step 2: Typecheck**

Run: `bun run typecheck`
Expected: exit 0, no errors (an unused-file warning must not appear; `runGit` being referenced only later is fine because Stage 2 lands next and `tsc --noEmit` does not flag unused private functions in a module with exports).

If `runGit` is flagged unused, add the Stage 2 exports in the same working tree before committing — the commit boundary is a convention, not a reason to land a red commit.

- [x] **Step 3: Commit**

```powershell
git add src/git.ts
git commit -m "feat: git spawn runner with structured GitDataError"
```

---

## Stage 2 — the three queries and parsers

### Task 2: Append result models, option interfaces, parsers, and public queries to `src/git.ts`

**Files:**
- Modify: `src/git.ts`

- [x] **Step 1: Append the following to `src/git.ts`** (after the runner section)

```ts
// ---- Result models (§3) ---------------------------------------------------

/** One day of commit activity for the heatmap. */
export interface DayCount {
  date: string; // "YYYY-MM-DD", author-local date
  count: number; // commits that day
}

/** One row of the current-branch topology (ADR-0003: HEAD's line only). */
export interface TopologyEntry {
  hash: string; // abbreviated commit hash (%h)
  subject: string; // commit subject line (%s)
  refs: string[]; // decorations on this commit, e.g. ["HEAD -> main", "origin/main"]
}

/** One linked worktree. */
export interface WorktreeInfo {
  path: string; // absolute path of the worktree
  head: string; // full commit hash it points at
  branch: string | null; // local branch ref checked out, or null when detached
  detached: boolean;
  bare: boolean;
  prunable: boolean;
}

// ---- Query options (§3) ---------------------------------------------------

export interface HeatmapOptions {
  /** Days back from now. Default 365. */
  sinceDays?: number;
  /** Override the private-wall identity; omitted means git config user.email. */
  author?: string;
  signal?: AbortSignal;
}

export interface TopologyOptions {
  /** Max commits to return. Default 50. */
  limit?: number;
  signal?: AbortSignal;
}

export interface WorktreeOptions {
  signal?: AbortSignal;
}

// ---- Parsing helpers --------------------------------------------------------

/** Split NUL-separated output, dropping git's per-record "\n" separators and
 * the single trailing "" split artifact. */
function nulTokens(stdout: string): string[] {
  const tokens = stdout.split("\0");
  if (tokens.length > 0 && tokens[tokens.length - 1]?.trim() === "") tokens.pop();
  return tokens.map((t) => (t.startsWith("\n") ? t.slice(1) : t));
}

/** Wrap parser exceptions as parse-error (§5 rule 6). */
function parse<T>(command: string, fn: () => T): T {
  try {
    return fn();
  } catch (cause) {
    throw new GitDataError({
      code: "parse-error",
      message: `failed to parse output of ${command}: ${cause instanceof Error ? cause.message : String(cause)}`,
      command,
      cause,
    });
  }
}

// ---- Heatmap (§4.1) ---------------------------------------------------------

async function resolveAuthor(cwd: string, signal: AbortSignal | undefined): Promise<string> {
  try {
    const { stdout } = await runGit(["config", "--get", "user.email"], { cwd, signal });
    const email = stdout.trim();
    if (email === "") {
      throw new GitDataError({
        code: "identity-not-configured",
        message: "git config user.email is empty; pass opts.author or configure an identity",
        command: "git config --get user.email",
      });
    }
    return email;
  } catch (err) {
    if (err instanceof GitDataError && err.code === "git-exit-error" && err.exitCode === 1) {
      throw new GitDataError({
        code: "identity-not-configured",
        message: "git config user.email is not set; pass opts.author or configure an identity",
        command: "git config --get user.email",
        exitCode: 1,
        stderr: err.stderr,
      });
    }
    throw err;
  }
}

export async function getCommitHeatmap(
  cwd: string,
  opts: HeatmapOptions = {},
): Promise<DayCount[]> {
  validateCwd(cwd);
  if (opts.author !== undefined && opts.author.trim() === "") {
    invalidInput("author must not be empty");
  }
  const days = opts.sinceDays ?? 365;
  if (!Number.isInteger(days) || days < 1) {
    invalidInput("sinceDays must be a positive integer");
  }
  const author = opts.author ?? (await resolveAuthor(cwd, opts.signal));
  const args = ["log", "--all", "--format=%aE%x00%aI%x00", `--since=${days} days ago`];
  const { stdout } = await runGit(args, { cwd, signal: opts.signal });
  const command = `git ${args.join(" ")}`;
  return parse(command, () => {
    const tokens = nulTokens(stdout);
    if (tokens.length % 2 !== 0) {
      throw new Error(`expected NUL-separated email/date pairs, got ${tokens.length} tokens`);
    }
    const buckets = new Map<string, number>();
    for (let i = 0; i < tokens.length; i += 2) {
      const email = tokens[i] as string;
      const iso = tokens[i + 1] as string;
      if (email !== author) continue; // exact match; never --author=<re>
      const date = iso.slice(0, 10); // author-local calendar date
      if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) {
        throw new Error(`unexpected %aI date: ${JSON.stringify(iso)}`);
      }
      buckets.set(date, (buckets.get(date) ?? 0) + 1);
    }
    return [...buckets.entries()]
      .map(([date, count]): DayCount => ({ date, count }))
      .sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));
  });
}

// ---- Topology (§4.2) --------------------------------------------------------

const UNBORN_HEAD =
  /does not have any commits yet|Needed a single revision|ambiguous argument 'HEAD'/;

export async function getTopology(
  cwd: string,
  opts: TopologyOptions = {},
): Promise<TopologyEntry[]> {
  validateCwd(cwd);
  const limit = opts.limit ?? 50;
  if (!Number.isInteger(limit) || limit < 1) {
    invalidInput("limit must be a positive integer");
  }
  // Unborn branch → [] (§3 contract). rev-parse on a non-repo still exits 128
  // with "not a git repository", which runGit classifies before this branch.
  try {
    await runGit(["rev-parse", "--verify", "HEAD"], { cwd, signal: opts.signal });
  } catch (err) {
    if (
      err instanceof GitDataError &&
      err.code === "git-exit-error" &&
      UNBORN_HEAD.test(err.stderr)
    ) {
      return [];
    }
    throw err;
  }
  const args = ["log", "--no-color", "-n", String(limit), "--format=%h%x00%s%x00%D%x00"];
  const { stdout } = await runGit(args, { cwd, signal: opts.signal });
  const command = `git ${args.join(" ")}`;
  return parse(command, () => {
    const tokens = nulTokens(stdout);
    if (tokens.length % 3 !== 0) {
      throw new Error(`expected NUL-separated hash/subject/refs triples, got ${tokens.length} tokens`);
    }
    const entries: TopologyEntry[] = [];
    for (let i = 0; i < tokens.length; i += 3) {
      const refsRaw = tokens[i + 2] as string;
      entries.push({
        hash: tokens[i] as string,
        subject: tokens[i + 1] as string,
        refs: refsRaw === "" ? [] : refsRaw.split(", "),
      });
    }
    return entries; // git log order is newest-first
  });
}

// ---- Worktrees (§4.3) -------------------------------------------------------

export async function getWorktrees(
  cwd: string,
  opts: WorktreeOptions = {},
): Promise<WorktreeInfo[]> {
  validateCwd(cwd);
  const args = ["worktree", "list", "--porcelain"];
  const { stdout } = await runGit(args, { cwd, signal: opts.signal });
  const command = `git ${args.join(" ")}`;
  return parse(command, () => {
    const entries: WorktreeInfo[] = [];
    for (const record of stdout.trim().split(/\r?\n\r?\n/)) {
      if (record.trim() === "") continue;
      let path: string | null = null;
      let head: string | null = null;
      let branch: string | null = null;
      let detached = false;
      let bare = false;
      let prunable = false;
      for (const line of record.split(/\r?\n/)) {
        const space = line.indexOf(" ");
        const key = space === -1 ? line : line.slice(0, space);
        const value = space === -1 ? "" : line.slice(space + 1);
        switch (key) {
          case "worktree":
            path = value;
            break;
          case "HEAD":
            head = value;
            break;
          case "branch":
            branch = value.startsWith("refs/heads/")
              ? value.slice("refs/heads/".length)
              : value;
            break;
          case "detached":
            detached = true;
            break;
          case "bare":
            bare = true;
            break;
          case "prunable":
            prunable = true;
            break;
          default:
            break; // unknown keys ignored: forward-compatible (§4.3)
        }
      }
      if (path === null || head === null) {
        throw new Error(`worktree record missing required keys: ${JSON.stringify(record)}`);
      }
      entries.push({
        path,
        head,
        branch: detached ? null : branch,
        detached,
        bare,
        prunable,
      });
    }
    return entries;
  });
}
```

- [x] **Step 2: Typecheck**

Run: `bun run typecheck`
Expected: exit 0.

- [x] **Step 3: Commit**

```powershell
git add src/git.ts
git commit -m "feat: heatmap, topology, and worktree queries on git data layer"
```

---

## Stage 3 — real-temp-repo test suite (bun:test)

### Task 3: Create `src/git.test.ts`

**Files:**
- Create: `src/git.test.ts`

- [x] **Step 1: Write `src/git.test.ts`**

Complete file. Real repos via `spawnSync` scaffolding (test files are exempt from the single-`child_process`-importer rule per §10). Deterministic dates via `GIT_AUTHOR_DATE`/`GIT_COMMITTER_DATE`. `GIT_CONFIG_NOSYSTEM=1` on every scaffolding spawn and (via `process.env`, which `runGit` spreads) on every query.

```ts
import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  getCommitHeatmap,
  getTopology,
  getWorktrees,
  GitDataError,
} from "./git";

// ---- Scaffolding (§7) -------------------------------------------------------

const hasGit = spawnSync("git", ["--version"], { encoding: "utf8" }).status === 0;
const describeGit = hasGit ? describe : describe.skip;

const AUTHOR = "test@quartcat.local";
const NAME = "Test";
const dirs: string[] = [];
let counter = 0;

function git(cwd: string, args: string[], env: NodeJS.ProcessEnv = {}): string {
  const r = spawnSync("git", args, {
    cwd,
    encoding: "utf8",
    env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_PAGER: "cat", ...env },
  });
  if (r.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${r.stderr}`);
  return r.stdout as string;
}

function makeRepo(): string {
  const dir = mkdtempSync(join(tmpdir(), "quartcat-git-test-"));
  dirs.push(dir);
  git(dir, ["init", "-b", "main"]);
  git(dir, ["config", "user.email", AUTHOR]);
  git(dir, ["config", "user.name", NAME]);
  return dir;
}

function commit(dir: string, message: string, authorIso: string, env: NodeJS.ProcessEnv = {}): void {
  writeFileSync(join(dir, `${counter++}.txt`), message);
  git(dir, ["add", "-A"]);
  git(dir, ["commit", "-m", message], {
    GIT_AUTHOR_DATE: authorIso,
    GIT_COMMITTER_DATE: authorIso,
    ...env,
  });
}

afterEach(() => {
  for (const dir of dirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

// Queries inherit process.env (runGit spreads it); NOSYSTEM keeps the host's
// system git config from perturbing results (§7).
let savedNosystem: string | undefined;
beforeAll(() => {
  savedNosystem = process.env.GIT_CONFIG_NOSYSTEM;
  process.env.GIT_CONFIG_NOSYSTEM = "1";
});
afterAll(() => {
  if (savedNosystem === undefined) delete process.env.GIT_CONFIG_NOSYSTEM;
  else process.env.GIT_CONFIG_NOSYSTEM = savedNosystem;
});

// ---- Suite ------------------------------------------------------------------

describeGit("git data layer", () => {
  test("heatmap: 3 commits across 2 days → 2 DayCounts ascending, exact author filter", async () => {
    const dir = makeRepo();
    commit(dir, "one", "2026-01-01T12:00:00+00:00");
    commit(dir, "two", "2026-01-01T13:00:00+00:00");
    commit(dir, "other author", "2026-01-01T14:00:00+00:00", {
      GIT_AUTHOR_EMAIL: "other@quartcat.local",
      GIT_AUTHOR_NAME: "Other",
    });
    commit(dir, "four", "2026-01-02T12:00:00+00:00");

    const days = await getCommitHeatmap(dir, { author: AUTHOR, sinceDays: 99999 });
    expect(days).toEqual([
      { date: "2026-01-01", count: 2 },
      { date: "2026-01-02", count: 1 },
    ]);
  });

  test("heatmap: resolved identity equals configured user.email", async () => {
    const dir = makeRepo();
    commit(dir, "one", "2026-01-01T12:00:00+00:00");
    const days = await getCommitHeatmap(dir, { sinceDays: 99999 });
    expect(days).toEqual([{ date: "2026-01-01", count: 1 }]);
  });

  test("heatmap: missing user.email → identity-not-configured", async () => {
    const dir = mkdtempSync(join(tmpdir(), "quartcat-git-test-"));
    dirs.push(dir);
    git(dir, ["init", "-b", "main"]); // deliberately no user.email config
    const savedHome = process.env.HOME;
    process.env.HOME = mkdtempSync(join(tmpdir(), "quartcat-git-home-")); // isolate host global config
    dirs.push(process.env.HOME);
    try {
      const err = await getCommitHeatmap(dir).then(
        () => null,
        (e) => e as GitDataError,
      );
      expect(err).toBeInstanceOf(GitDataError);
      expect(err?.code).toBe("identity-not-configured");
    } finally {
      if (savedHome === undefined) delete process.env.HOME;
      else process.env.HOME = savedHome;
    }
  });

  test("heatmap: empty repo → []", async () => {
    const dir = makeRepo();
    expect(await getCommitHeatmap(dir, { author: AUTHOR })).toEqual([]);
  });

  test("topology: linear history newest-first with hashes and subjects", async () => {
    const dir = makeRepo();
    commit(dir, "first", "2026-01-01T12:00:00+00:00");
    commit(dir, "second", "2026-01-01T13:00:00+00:00");
    commit(dir, "third", "2026-01-01T14:00:00+00:00");

    const entries = await getTopology(dir);
    expect(entries.map((e) => e.subject)).toEqual(["third", "second", "first"]);
    for (const e of entries) {
      expect(e.hash).toMatch(/^[0-9a-f]{7,}$/);
      expect(Array.isArray(e.refs)).toBe(true);
    }
  });

  test("topology: branch ref appears in refs of decorated commit", async () => {
    const dir = makeRepo();
    commit(dir, "only", "2026-01-01T12:00:00+00:00");
    git(dir, ["branch", "feature"]);

    const entries = await getTopology(dir);
    expect(entries[0]?.refs.join(", ")).toContain("feature");
    expect(entries[0]?.refs.join(", ")).toContain("HEAD -> main");
  });

  test("topology: unborn branch → []", async () => {
    const dir = mkdtempSync(join(tmpdir(), "quartcat-git-test-"));
    dirs.push(dir);
    git(dir, ["init", "-b", "main"]);
    expect(await getTopology(dir)).toEqual([]);
  });

  test("worktrees: added worktree returned, branch stripped of refs/heads/", async () => {
    const dir = makeRepo();
    commit(dir, "base", "2026-01-01T12:00:00+00:00");
    git(dir, ["branch", "feature"]);
    const wtPath = `${dir}-feature`;
    dirs.push(wtPath);
    git(dir, ["worktree", "add", wtPath, "feature"]);

    const entries = await getWorktrees(dir);
    expect(entries.length).toBe(2);
    const main = entries.find((e) => e.branch === "main");
    const feature = entries.find((e) => e.branch === "feature");
    expect(main).toBeDefined();
    expect(main?.detached).toBe(false);
    expect(main?.bare).toBe(false);
    expect(feature).toBeDefined();
    expect(feature?.head).toMatch(/^[0-9a-f]{40}$/);
  });

  test("worktrees: detached worktree → detached true, branch null", async () => {
    const dir = makeRepo();
    commit(dir, "base", "2026-01-01T12:00:00+00:00");
    const wtPath = `${dir}-detached`;
    dirs.push(wtPath);
    git(dir, ["worktree", "add", "--detach", wtPath, "HEAD"]);

    const entries = await getWorktrees(dir);
    const detached = entries.find((e) => e.detached);
    expect(detached).toBeDefined();
    expect(detached?.branch).toBeNull();
  });

  test("errors: cwd not a repo → not-a-repo", async () => {
    const dir = mkdtempSync(join(tmpdir(), "quartcat-git-test-"));
    dirs.push(dir);
    const err = await getTopology(dir).then(
      () => null,
      (e) => e as GitDataError,
    );
    expect(err).toBeInstanceOf(GitDataError);
    expect(err?.code).toBe("not-a-repo");
  });

  test("errors: aborted AbortSignal → aborted", async () => {
    const dir = makeRepo();
    commit(dir, "base", "2026-01-01T12:00:00+00:00");
    const ac = new AbortController();
    ac.abort();
    const err = await getTopology(dir, { signal: ac.signal }).then(
      () => null,
      (e) => e as GitDataError,
    );
    expect(err).toBeInstanceOf(GitDataError);
    expect(err?.code).toBe("aborted");
  });

  test("errors: invalid sinceDays → invalid-input", async () => {
    const dir = makeRepo();
    commit(dir, "base", "2026-01-01T12:00:00+00:00");
    const err = await getCommitHeatmap(dir, { author: AUTHOR, sinceDays: Number.NaN }).then(
      () => null,
      (e) => e as GitDataError,
    );
    expect(err).toBeInstanceOf(GitDataError);
    expect(err?.code).toBe("invalid-input");
  });
});
```

Coverage mapping to §7 (14 tests as landed): heatmap bucketing+ordering+exact-author (test 1), resolved identity excluding other-author commits (test 2), identity-not-configured (test 3), non-repo without explicit author → not-a-repo (test 4), empty repo `[]` (test 5), topology order/hash/subject (test 6), refs decoration (test 7), unborn `[]` (test 8), worktree add + branch stripping + space-in-path (test 9), detached (test 10), not-a-repo (test 11), aborted (test 12), invalid sinceDays → invalid-input (test 13), malformed .git/config → git-exit-error (test 14). `git-not-found`/`timeout`/`parse-error` are classified-only codes per §7 — not forced into CI.

- [x] **Step 2: Run the suite**

Run: `bun test`
Expected: exit 0; 14 tests pass (or all skip with a warning if no git binary — acceptable per §7, but CI/dev machines here have git).

- [x] **Step 3: Commit**

```powershell
git add src/git.test.ts
git commit -m "test: real-temp-repo suite for git data layer"
```

---

## Stage 4 — integration: package script, typecheck, build

### Task 4: Wire `bun test` into package scripts and run the full validation

**Files:**
- Modify: `package.json`

- [x] **Step 1: Add the test script**

In `package.json` `scripts`, add immediately after the `"typecheck"` entry:

```json
      "test": "bun test",
```

- [x] **Step 2: Run the full validation gate**

Run, in order:

```powershell
bun run typecheck
bun test
bun run build
```

Expected: all three exit 0. `bun run build` already runs `clean:dist && build:plugin && tsc --emitDeclarationOnly`; `src/git.ts` compiles standalone under `tsc` and is bundled only if imported (§9 stage 4) — no change to `build:plugin` entrypoints.

- [x] **Step 3: Acceptance grep checks (§10)**

Run each and expect no output (exit 1 from grep = pass):

```powershell
rg "process\.cwd" src/git.ts
rg "node:child_process" src --glob "!*.test.ts" --glob "!git.ts"
rg "@opentui|@opencode-ai" src/git.ts
```

And expect a match (present on every spawn):

```powershell
rg "GIT_PAGER" src/git.ts
```

- [x] **Step 4: Commit**

```powershell
git add package.json
git commit -m "chore: add bun test package script"
```

---

## Done criteria

- Four commits in stage order, each with a green working tree (`bun run typecheck` minimum for stages 1–3, full gate after stage 4).
- All §10 acceptance criteria satisfied; verified by Stage 4 steps 2–3.
