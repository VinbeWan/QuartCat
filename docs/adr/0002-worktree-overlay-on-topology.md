# Worktree view is overlaid on the branch topology DAG, not split side-by-side or tabbed

The Worktree 视图 renders by highlighting each worktree's HEAD as a node on
the 分支拓扑图 DAG, rather than as a separate sub-view beside the topology
(two-pane split) or behind a tab in the same Panel. Overlay wins on
information density: a worktree's value is *where its checkout sits in branch
space*, and that answer is a single highlighted node on the graph — a
side-by-side worktree list forces the reader to mentally map name → branch.
Overlay costs discoverability ("which nodes are worktrees?") which we trade
away for density; if a worktree-only list view turns out to be needed it
becomes a new control mode on this Panel, not a parallel sub-view.
