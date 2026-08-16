# git data layer spawns the git binary via node:child_process, not isomorphic-git

QuartCat reads git data by spawning the system `git` binary through
`node:child_process` (`spawn`/`spawnSync`), not by importing `isomorphic-git`
or any pure-JS git implementation. Three subcommands cover all data needs:
`git log --author=<email> --format='%aI' --since=...` for the heatmap,
`git log --oneline --no-color -n <N>` for the topology row-list, and
`git worktree list --porcelain` for the worktree overlay.

`isomorphic-git` was rejected because it pulls in a large dependency tree,
re-implements what the user's installed `git` already does correctly, and
diverges from the user's actual git config (author identity, worktree
layout, hooks, replace refs) — the Panel would show a different reality than
the user's `git status` / `git log` commands. Spawning the binary reads the
exact same data the user sees on the command line, with zero added
dependency weight.

Plugin-spawn permission was verified against the omo slim reference:
`oh-my-opencode-slim@2.2.11` `dist/tui.js:50` imports `spawn` from
`node:child_process` and runs it at TUI mount. opencode's plugin host does
not sandbox `node:child_process` for TUI plugins. `spawnSync` is acceptable
for the initial render (blocks briefly, returns structured data); a
background `spawn` with streaming refresh replaces it once the refresh loop
(ADR-0009, `refresh_ms` default 2000ms) is wired.
