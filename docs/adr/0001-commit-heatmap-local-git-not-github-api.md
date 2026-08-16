# Commit Heatmap uses local git log, not the GitHub API

The 提交热力图 renders from the current repo's local `git log`, not the GitHub
API. Picking the API would have pulled in a whole auth (PAT storage/scope),
caching, and rate-limit (5000/h) subsystem, and made the Panel dead weight
offline — for a feature whose value is "glance at your repo's commit rhythm
without leaving opencode". Local `git log` delivers the calendar grid with zero
auth, zero network, and works offline; the cost is that the wall covers one
repo's commits only (no cross-repo, no PR/issue/review counts). The cross-repo
GitHub wall was rejected as scope; if a user later wants it, it becomes a new
Panel with its own data source, not a retrofit of this one.
