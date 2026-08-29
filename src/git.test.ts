/// <reference types="bun-types" />
import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  setDefaultTimeout,
  test,
} from "bun:test";
import { spawnSync } from "node:child_process";
import { appendFileSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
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
    // Explicit identity on every commit: never inherits host/repo config.
    // Caller env is spread last so other-author overrides win.
    GIT_AUTHOR_NAME: NAME,
    GIT_AUTHOR_EMAIL: AUTHOR,
    GIT_COMMITTER_NAME: NAME,
    GIT_COMMITTER_EMAIL: AUTHOR,
    GIT_AUTHOR_DATE: authorIso,
    GIT_COMMITTER_DATE: authorIso,
    ...env,
  });
}

afterEach(() => {
  for (const dir of dirs.splice(0)) {
    // Windows: AV/indexer briefly locks .git files; default maxRetries is 0,
    // which turns a transient lock into a spurious test failure.
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

// Queries inherit process.env (runGit spreads it) and scaffolding spawns spread
// it too, so file-wide env isolation shields both from the host's git state
// (§7). Two groups:
// - CLEARED_KEYS: host contamination we delete for the suite's duration —
//   GIT_DIR/GIT_WORK_TREE/GIT_INDEX_FILE would redirect every spawn at a
//   foreign repo; GIT_AUTHOR_*/GIT_COMMITTER_* would override repo-local
//   identity; GIT_CONFIG_COUNT/KEY_*/VALUE_*/PARAMETERS inject inline config.
// - SET_KEYS: isolation knobs we point at an isolated temp dir whose gitconfig
//   is never created — host user.* / commit.gpgsign / core.abbrev etc. cannot
//   perturb results.
// All are saved in beforeAll and restored verbatim in afterAll.
const CLEARED_KEYS = [
  "GIT_DIR",
  "GIT_WORK_TREE",
  "GIT_INDEX_FILE",
  "GIT_AUTHOR_EMAIL",
  "GIT_AUTHOR_NAME",
  "GIT_COMMITTER_EMAIL",
  "GIT_COMMITTER_NAME",
  "GIT_CONFIG_COUNT",
  "GIT_CONFIG_KEY_0",
  "GIT_CONFIG_VALUE_0",
  "GIT_CONFIG_PARAMETERS",
] as const;
const SET_KEYS = ["GIT_CONFIG_NOSYSTEM", "GIT_CONFIG_GLOBAL", "XDG_CONFIG_HOME", "HOME"] as const;
const ENV_KEYS = [...CLEARED_KEYS, ...SET_KEYS] as const;
let savedEnv: Partial<Record<(typeof ENV_KEYS)[number], string | undefined>>;
let isolatedConfigHome: string;
beforeAll(() => {
  savedEnv = {};
  for (const k of ENV_KEYS) savedEnv[k] = process.env[k];
  isolatedConfigHome = mkdtempSync(join(tmpdir(), "quartcat-git-home-")); // not in dirs: survives until afterAll
  for (const k of CLEARED_KEYS) delete process.env[k];
  process.env.GIT_CONFIG_NOSYSTEM = "1";
  process.env.GIT_CONFIG_GLOBAL = join(isolatedConfigHome, "gitconfig"); // never created → empty global config
  process.env.XDG_CONFIG_HOME = join(isolatedConfigHome, "xdg");
  process.env.HOME = isolatedConfigHome;
});
afterAll(() => {
  for (const k of ENV_KEYS) {
    const v = savedEnv[k];
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  rmSync(isolatedConfigHome, { recursive: true, force: true });
});

// ---- Suite ------------------------------------------------------------------

// ponytail: this host spawns a git process in ~800ms (AV on %TEMP%); the
// heaviest test needs ~12 spawns and busts bun's default 5s timeout. One knob.
setDefaultTimeout(30_000);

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

  test("heatmap: resolved identity equals configured user.email, other authors excluded", async () => {
    const dir = makeRepo();
    commit(dir, "one", "2026-01-01T12:00:00+00:00");
    commit(dir, "other author", "2026-01-01T13:00:00+00:00", {
      GIT_AUTHOR_EMAIL: "other@quartcat.local",
      GIT_AUTHOR_NAME: "Other",
    });
    const days = await getCommitHeatmap(dir, { sinceDays: 99999 });
    // bucketed under configured identity only; other-author commit excluded
    expect(days).toEqual([{ date: "2026-01-01", count: 1 }]);
  });

  test("heatmap: author override trimmed before exact match", async () => {
    const dir = makeRepo();
    commit(dir, "one", "2026-01-01T12:00:00+00:00");
    // padded real identity matches after trim
    const days = await getCommitHeatmap(dir, { author: `  ${AUTHOR}  `, sinceDays: 99999 });
    expect(days).toEqual([{ date: "2026-01-01", count: 1 }]);
    // padded different identity still matches nothing
    const none = await getCommitHeatmap(dir, { author: ` other@quartcat.local `, sinceDays: 99999 });
    expect(none).toEqual([]);
  });

  test("heatmap: missing user.email → identity-not-configured", async () => {
    const dir = mkdtempSync(join(tmpdir(), "quartcat-git-test-"));
    dirs.push(dir);
    // deliberately no local user.email; global/system config isolated file-wide
    git(dir, ["init", "-b", "main"]);
    const err = await getCommitHeatmap(dir).then(
      () => null,
      (e) => e as GitDataError,
    );
    expect(err).toBeInstanceOf(GitDataError);
    expect(err?.code).toBe("identity-not-configured");
  });

  test("heatmap: non-repo without explicit author → not-a-repo (not identity-not-configured)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "quartcat-git-test-"));
    dirs.push(dir); // plain temp dir, never git-init'd
    const err = await getCommitHeatmap(dir).then(
      () => null,
      (e) => e as GitDataError,
    );
    expect(err).toBeInstanceOf(GitDataError);
    expect(err?.code).toBe("not-a-repo");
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

  test("worktrees: added worktree (path with spaces) returned, branch stripped of refs/heads/", async () => {
    const dir = makeRepo();
    commit(dir, "base", "2026-01-01T12:00:00+00:00");
    git(dir, ["branch", "feature"]);
    const wtPath = `${dir} feature wt`; // brief: spaces in path when practical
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
    expect(feature?.path.includes(" ")).toBe(true); // space survives porcelain
    expect(feature?.head).toMatch(/^[0-9a-f]{40}$/);
  });

  test("worktrees: bare repo → single bare entry, empty head, not detached", async () => {
    const dir = mkdtempSync(join(tmpdir(), "quartcat-git-test-"));
    dirs.push(dir);
    git(dir, ["init", "--bare"]); // porcelain record: "worktree <path>\nbare\n", no HEAD line
    const entries = await getWorktrees(dir);
    expect(entries.length).toBe(1);
    expect(entries[0]?.bare).toBe(true);
    expect(entries[0]?.head).toBe("");
    expect(entries[0]?.detached).toBe(false);
    expect(entries[0]?.branch).toBeNull();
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

  test("errors: malformed .git/config → git-exit-error", async () => {
    const dir = makeRepo();
    commit(dir, "base", "2026-01-01T12:00:00+00:00");
    appendFileSync(join(dir, ".git", "config"), "\n[broken\n"); // unterminated section header
    // explicit author keeps resolveAuthor out of the way; git log itself reads
    // the repo config and dies: exit 128, stderr has no "not a git repository"
    const err = await getCommitHeatmap(dir, { author: AUTHOR }).then(
      () => null,
      (e) => e as GitDataError,
    );
    expect(err).toBeInstanceOf(GitDataError);
    expect(err?.code).toBe("git-exit-error");
    expect(err?.stderr).toContain("bad config");
  });
});
