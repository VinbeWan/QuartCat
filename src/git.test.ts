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
