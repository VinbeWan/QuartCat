# QuartCat

A right-sidebar opencode TUI plugin that mounts productivity surfaces as Panels via `api.slots.register` (`@opencode-ai/plugin/tui`, rendered with `@opentui/solid`). Not a standalone TUI; not a fork. QuartCat extends opencode by adding Panels the upstream TUI does not ship.

## Language

### Extension surface

**Panel**:
A right-sidebar entry in opencode's TUI, following the omo slim injection pattern. Each distinct productivity surface = one Panel. Concretely: a Panel is realized by registering a `sidebar_content` slot via `api.slots.register({ order, slots: { sidebar_content(): VNode } })` from inside a plugin's `tui(api, options, meta)` hook (`@opencode-ai/plugin/tui`). The returned VNode is an `@opentui/solid` component tree opencode mounts in the right sidebar.
_Avoid_: tab, view, pane

**opencode TUI Panel**:
The extension surface QuartCat targets — the right sidebar `sidebar_content` slot, registered via `api.slots.register`. omo slim registers its Agents list in this slot (`order: 900`). QuartCat mounts its own Panels here.

**Host slot**:
The opencode-provided mount point a Panel renders into. QuartCat registers against `sidebar_content` (the right sidebar slot in `TuiHostSlotMap`, `tui.d.ts` L355-386). The host passes `{ session_id: string }` as the slot props. One slot, one Panel stack — QuartCat does not register multiple slots.

**Plugin package**:
QuartCat ships as one npm package with two entry points. `.` exports the server-side hook object (registered in `opencode.json`'s `plugin` array). `./tui` exports the TUI plugin object (`{ id, tui(api, options, meta) }`) whose `tui()` calls `api.slots.register` (registered in a separate `tui.json`'s `plugin` array). Precedent and verified working example: `oh-my-opencode-slim@2.2.11`. Package name `quartcat` (bare, no scope — omo slim precedent).

**Expand view**:
The detail surface opened when a sidebar item is focused. QuartCat uses `api.ui.dialog` — the host-provided Dialog overlay — as the single expand channel. `TuiDialogProps.children` accepts any `JSX.Element` VNode (`tui.d.ts` L74-78), so the Dialog body is a free canvas. `dialog.replace` swaps the body without rebuilding the shell. One channel does double duty: full 53-week heatmap wall, or a single commit's message + diff. See ADR-0006.

**git data layer**:
How QuartCat reads git data: spawning the system `git` binary via `node:child_process` (`spawn`/`spawnSync`). Three machine-stable queries: `git log --all --format=%aE%x00%aI%x00 --since=<days> days ago` (heatmap; author filtered by exact email match in code — never `--author=<re>`), `git log --no-color -n <N> --format=%h%x00%s%x00%D%x00` (topology), `git worktree list --porcelain` (worktree overlay). Every spawn pins `GIT_PAGER=cat` and `LC_ALL=C` (pager-proof; locale-stable English stderr for error classification). No `isomorphic-git`, no GitHub API. See ADR-0001, ADR-0007.

**Sidebar interaction (δ model)**:
QuartCat's sidebar interaction model: read-only Panels + `api.renderer.useMouse = true` at mount + per-Renderable `onMouseDown` opening `api.ui.dialog` expand. No `api.keymap.registerLayer`, no `api.mode.push/pop`, no in-sidebar navigation cursor. Keyboard interaction lives only inside the Dialog body (`useKeyboard` for arrow-key traversal; host Dialog handles Esc). See ADR-0009.

### Panels (features)

**提交热力图 (Commit Heatmap)**:
A calendar strip rendered in GitHub contribution-wall form **from the current repo's local `git log`**, commit counts per day, **private wall** (`author email == git config user.email` only). The **sidebar always shows a sliding strip of the most recent N weeks** ending today (N adjustable, default 12); the full 53-week wall opens via the **expand view** (`api.ui.dialog`, `size: "xlarge"`) when a day cell is focused. **Interactive**: focused day cell `onMouseDown` → Dialog expand with that day's commit list (one-line title + short sha). No GitHub API, no network, no auth. See ADR-0001, ADR-0005, ADR-0006.
_Avoid_: 贡献墙, GitHub 贡献墙, team wall (all imply GitHub's cross-repo PR/issue/review wall); inline-expand and full-panel-swap forms for day-commit expand — Dialog keeps wall structure undisturbed in the narrow right sidebar; full-year wall in sidebar — does not fit panel width

**私人墙 (Private wall)**:
The commit author filter for the 提交热力图 — only the current `git config user.email`'s commits count. Opposed to a team wall (all repo authors).
_Avoid_: personal wall (conflicts with upstream personal/main branch naming)

**分支拓扑图 (Branch Topology)**:
A read-only DAG visualization scoped to the **current branch only** — the line `HEAD` walks plus the merge crossings where other branches merged into it. Renders as a **linear row-list** of `git log --oneline --no-color -n <N>` (one `<box>` per row, one commit per row), not a skeleton diagram with parallel columns. Shows the **most recent N commits** on that line, N adjustable (default 50). Other branches appear only as merge-in crossing points (via merge-commit subjects), not as parallel columns. Width truncated with `…`. See ADR-0003, ADR-0010.
_Avoid_: git graph, commit tree, full DAG, all-branches graph, skeleton diagram

**Worktree 视图 (Worktree View)**:
A read-only view of the repo's `git worktree` entries, shown alongside the 分支拓扑图 within the same Panel. No CRUD — pure display. The view is **overlaid** onto the topology row-list: each worktree's HEAD is a highlighted row (marked with a `▶` prefix) on the branch topology row-list, marking where that worktree's checkout sits. Stale worktree HEADs (HEAD not on the current branch's recent N commits) render in a footer `<box>`. No side-by-side split, no tabs. See ADR-0002.
_Avoid_: worktree manager

## Panel structure

Two Panels mounted in a single QuartCat plugin's `sidebar_content` slot, **stacked vertically** (always-visible, sidebar scrolls):
- Panel 1 — 提交热力图 (recent N-week strip; full wall via expand view)
- Panel 2 — 分支拓扑图 + Worktree 视图 (topology row-list with worktree HEAD overlays)

Panel **order within the stack** is TBD (top = heatmap or top = topology).

## v1 calibration defaults

Non-architectural tuning values, recorded as facts not ADRs. Adjust at implementation time.

| Key | Default | Notes |
|-----|---------|-------|
| `panel_order` | TBD | heatmap-on-top vs topology-on-top; decide at render time |
| `n_heatmap_weeks` | 12 | weeks in the sidebar strip; full 53-week wall only via expand |
| `n_topology_commits` | 50 | rows in the topology row-list (`git log -n`) |
| `refresh_ms` | 2000 | background refresh interval for git data |
| `heatmap_orientation` | weeks-as-columns | GitHub wall form: columns = weeks, rows = days |
| `heatmap_cell_color_thresholds` | TBD | per-count color scale; tune against opencode theme |
| `config_file` | `~/.config/opencode/quartcat.json` | per-user overrides; omo slim precedent |
