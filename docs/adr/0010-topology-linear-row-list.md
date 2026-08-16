# Branch topology renders as a linear row-list, not a skeleton DAG diagram

The 分支拓扑图 renders as a linear row-list of `git log --oneline --no-color
-n <N>` — one `<box>` per row, one commit per row — not a skeleton diagram
with parallel branch columns, merge arrows, or ASCII art connectors. Other
branches surface only as merge crossings: when a merge commit's subject
mentions the merged branch, that branch name appears on the row, but it
does not get its own column.

A skeleton DAG diagram was rejected because the right sidebar is ~30-40
columns wide; a multi-column branch graph needs at least one column per
branch plus connector glyphs, which either truncates the commit subject
to nothing or overflows the panel. The linear row-list fits the panel
width, preserves the commit subject (truncated with `…`), and still shows
the branch topology through merge-commit subjects — the user reads
"Merge branch 'feature-x'" and knows where the crossing is.

Each row is a single `<box>` (ADR-0003, one node per commit). The worktree
overlay (ADR-0002) marks rows whose commit hash matches a worktree's HEAD
with a `▶` prefix; stale worktree HEADs (worktrees whose HEAD is not on
the current branch's recent N commits) render in a footer `<box>` rather
than inline. N defaults to 50 and is adjustable. Row `onMouseDown` opens
the commit's full message + diff through `api.ui.dialog` (ADR-0006).
