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
      const trimmed = stderr.trim();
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
      else finish({ stdout, stderr: stderr.trim() });
    };

    const timer = setTimeout(() => {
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
      if (run.signal.aborted) {
        // ponytail: signal already fired — kill the just-spawned child; the
        // settle path above classifies the rejection. Upgrade path: skip spawn.
        onAbort();
      } else {
        run.signal.addEventListener("abort", onAbort, { once: true });
      }
    }

    child.on("error", (err: NodeJS.ErrnoException) => {
      settleTermination(null, err);
    });

    child.stdout.on("data", (chunk: Buffer) => {
      stdout += chunk.toString("utf8");
    });
    child.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8");
    });

    child.on("close", (code) => {
      settleTermination(code);
    });
  });
}
