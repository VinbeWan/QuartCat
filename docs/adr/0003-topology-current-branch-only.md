# Branch topology is scoped to the current branch, not all branches

The 分支拓扑图 renders only the line `HEAD` walks plus the merge crossings where
other branches merged into it; it does not draw `git log --graph --all` with every
branch as a parallel column. opencode ships the topology in the narrow right
sidebar (~30-40 cols), where a full all-branches DAG of a busy repo collapses
into noise. Scoping to the current branch keeps the graph legible and answers
the question a developer actually has while looking at the current checkout:
"what did this branch merge in, and where am I on it?". Other branches surface
only where they touched the current branch (merge crossings). The cost is that
multi-branch mental models have to switch checkouts to see another branch's
line; off-branch activity is reachable via the 提交热力图 by day, not by graph.
A full all-branches view was rejected as sidebar-unusable; if a wide-canvas
"all branches" view is ever wanted it becomes a separate full-width surface,
not a re-scope of this one.
