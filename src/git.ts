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
    if (run.signal?.aborted) {
      // Signal already fired before spawn: reject without starting git (§6).
      reject(
        new GitDataError({
          code: "aborted",
          message: "git invocation aborted by caller",
          command,
        }),
      );
      return;
    }
    const child = spawn("git", args, {
      cwd: run.cwd,
      // LC_ALL=C is forced after caller env so it cannot be overridden:
      // not-a-repo / unborn-HEAD classification matches on English stderr.
      env: { ...process.env, ...run.env, GIT_PAGER: "cat", LC_ALL: "C" },
    });

    // Multibyte UTF-8 sequences (e.g. CJK commit subjects) can be split across
    // pipe-read boundaries; decode once from complete buffers, never per chunk.
    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    const decode = (chunks: Buffer[]): string => Buffer.concat(chunks).toString("utf8");
    let settled = false;
    let timedOut = false;
    let aborted = false;

    // Idempotent settle: every termination path (timer, abort, error, close)
    // funnels through here, so cleanup happens exactly once.
    const finish = (outcome: GitDataError | RunGitResult): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      run.signal?.removeEventListener("abort", onAbort);
      if (outcome instanceof GitDataError) reject(outcome);
      else resolve(outcome);
    };

    // Unified priority classifier for every termination event, strict §5
    // classification order: ENOENT (git-not-found) → caller abort → own
    // timeout → other spawn failure → exit 128 "not a git repository" →
    // other non-zero exit. A kill racing the process end is never
    // misreported as git-exit-error.
    const classifyTermination = (
      code: number | null,
      spawnErr?: NodeJS.ErrnoException,
    ): GitDataError | null => {
      const trimmed = decode(stderrChunks).trim();
      if (spawnErr?.code === "ENOENT") {
        return new GitDataError({
          code: "git-not-found",
          message: "git binary not found on PATH",
          command,
          cause: spawnErr,
        });
      }
      if (aborted) {
        return new GitDataError({
          code: "aborted",
          message: "git invocation aborted by caller",
          command,
          stderr: trimmed,
        });
      }
      if (timedOut) {
        return new GitDataError({
          code: "timeout",
          message: `git invocation exceeded ${run.timeoutMs ?? DEFAULT_TIMEOUT_MS}ms`,
          command,
          stderr: trimmed,
        });
      }
      if (spawnErr) {
        return new GitDataError({
          code: "git-exit-error",
          message: `git spawn failed: ${spawnErr.message}`,
          command,
          cause: spawnErr,
        });
      }
      if (code === 128 && /not a git repository/.test(trimmed)) {
        return new GitDataError({
          code: "not-a-repo",
          message: `not a git repository: ${run.cwd}`,
          command,
          exitCode: code,
          stderr: trimmed,
        });
      }
      if (code !== 0) {
        return new GitDataError({
          code: "git-exit-error",
          message: `git exited with code ${code}: ${trimmed}`,
          command,
          exitCode: code,
          stderr: trimmed,
        });
      }
      return null;
    };

    const settleTermination = (code: number | null, spawnErr?: NodeJS.ErrnoException): void => {
      const err = classifyTermination(code, spawnErr);
      if (err) finish(err);
      else finish({ stdout: decode(stdoutChunks), stderr: decode(stderrChunks).trim() });
    };

    const timer = setTimeout(() => {
      // Process already exited (close event imminent): let close settle it
      // with the real exit code instead of misreporting a completed run as a
      // timeout.
      if (child.exitCode !== null || child.signalCode !== null) return;
      timedOut = true;
      child.kill("SIGKILL");
      settleTermination(null); // reject immediately; do not wait for close (§6)
    }, run.timeoutMs ?? DEFAULT_TIMEOUT_MS);

    const onAbort = (): void => {
      aborted = true;
      child.kill("SIGKILL");
      settleTermination(null); // reject immediately; do not wait for close (§6)
    };

    if (run.signal) {
      // Pre-aborted signals are handled above, before spawn.
      run.signal.addEventListener("abort", onAbort, { once: true });
    }

    child.on("error", (err: NodeJS.ErrnoException) => {
      settleTermination(null, err);
    });

    child.stdout.on("data", (chunk: Buffer) => {
      stdoutChunks.push(chunk);
    });
    child.stderr.on("data", (chunk: Buffer) => {
      stderrChunks.push(chunk);
    });

    child.on("close", (code) => {
      settleTermination(code);
    });
  });
}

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
  // Repo availability first: outside a repo `git config --get user.email`
  // exits 1 (no such key), which would be misclassified below as
  // identity-not-configured. rev-parse lets runGit surface not-a-repo (§5.4).
  await runGit(["rev-parse", "--git-dir"], { cwd, signal });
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
  // Trim the override: a padded value must still match %aE exactly afterwards.
  const trimmedAuthor = opts.author?.trim();
  if (opts.author !== undefined && trimmedAuthor === "") {
    invalidInput("author must not be empty");
  }
  const days = opts.sinceDays ?? 365;
  if (!Number.isInteger(days) || days < 1) {
    invalidInput("sinceDays must be a positive integer");
  }
  const author = trimmedAuthor ?? (await resolveAuthor(cwd, opts.signal));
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
      // `worktree <path>` is required on every record. `HEAD <h>` is required
      // except on bare repos: their porcelain record is just
      // "worktree <path>\nbare\n" (no HEAD line), and the model's head is a
      // plain string, so bare records carry head: "".
      if (path === null) {
        throw new Error(`worktree record missing "worktree" key: ${JSON.stringify(record)}`);
      }
      if (head === null && !bare) {
        throw new Error(`worktree record missing "HEAD" key: ${JSON.stringify(record)}`);
      }
      entries.push({
        path,
        head: head ?? "",
        branch: detached ? null : branch,
        detached,
        bare,
        prunable,
      });
    }
    return entries;
  });
}
