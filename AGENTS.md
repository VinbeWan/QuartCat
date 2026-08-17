# AGENTS.md

## Project intent

QuartCat is an **opencode TUI plugin** that adds right-sidebar Panels with
productivity surfaces the upstream opencode TUI does not ship. QuartCat is a
pure npm plugin (no forked binary, no wrapper) — it consumes opencode's
TUI extension surface (`@opencode-ai/plugin/tui`, rendered with
`@opentui/solid`), following the precedent set by omo slim.

This is the defining constraint of the project. When designing anything, ask:
"Does this overlap with what opencode's TUI already does?" If yes, reuse/don't
reimplement — QuartCat adds what's *missing*, not a parallel UI.

## Status

Build pipeline green. Source stubs scaffolded; real feature wiring is next.

```
bun install
bun run build        # clean:dist && build:plugin && tsc --emitDeclarationOnly
bun run typecheck    # tsc --noEmit
bun run dev          # bun run build && opencode
```

Do not fabricate commands — verify they exist in `package.json` before running.

## Stack

- **Language:** TypeScript (opencode's `@opencode-ai/plugin/tui` surface and
  `@opentui/solid` rendering are the only door into the right sidebar — see
  ADR-0004).
- **License:** MIT (WHITETREE, 2024).
- **TUI rendering:** `@opentui/solid` (SolidJS-style reactive VNode model on
  `@opentui/core`). Not a choice — the only API opencode's TUI host accepts.
- **Plugin shape:** dual npm export. `.` for server-side hooks
  (`opencode.json` plugin array); `./tui` for the sidebar VNode tree
  (`tui.json` plugin array, separate file). Precedent: omo slim 2.2.11.
- **Build:** `bun build --target node --format esm --external @opencode-ai/plugin --external @opencode-ai/plugin/tui --external @opentui/core --external @opentui/solid` + `tsc --emitDeclarationOnly`. One-to-one with omo slim (ADR-0008).
- **git data layer:** spawn the `git` binary via `node:child_process` — no `isomorphic-git`, no GitHub API (ADR-0007).

## Conventions for this repo

- Keep this file short and high-signal. Delete any line an agent could infer
  from the repo itself (filenames, obvious language defaults).
- When a real dev workflow emerges (build/test/lint/typecheck commands, env
  loading, codegen), add it here as exact commands — that's what agents get
  wrong without help.
- upstream opencode is the reference, not a competitor UI. Match its TUI
  conventions where QuartCat shares surface area; diverge only where adding
  the missing feature.

## Integration workflow

- Repository owner works solo: do not use pull requests for routine feature
  integration or require self-approval.
- Use `feat/*` branches/worktrees for isolated feature testing; after local
  CI and the feature branch's GitHub Actions check pass, integrate the
  completed feature directly into `main` without a pull request.
- After integration and verification, close/delete the feature test branch and
  worktree. Keep GitHub Actions as post-push verification for `main`.
