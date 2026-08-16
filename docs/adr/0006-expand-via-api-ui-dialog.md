# Expand views open via api.ui.dialog, not inline-expand or full-panel-swap

When a 提交热力图 day cell or a 分支拓扑图 node is focused, its detail view
(full 53-week wall, or a single commit's message + diff) opens through
`api.ui.dialog` — the host-provided Dialog surface — rather than an inline
expansion that mutates the sidebar VNode tree, or a full-panel swap that
replaces the Panel content in place.

Inline-expand was rejected because the right sidebar is ~30-40 columns wide;
a commit message + diff, or a 53-week wall, does not fit there without
truncation that destroys the value of opening it. Full-panel-swap was
rejected because it discards the glanceable sidebar context the user just
acted on — you focus a day cell to see that day, not to lose the wall.

`api.ui.dialog` is a free-canvas overlay: `TuiDialogProps.children` accepts
any `JSX.Element` VNode (`tui.d.ts` L74-78), and `dialog.replace` swaps the
body without rebuilding the Dialog shell. The Dialog opens at `size:
"xlarge"` for the full wall and a smaller size for a single commit's
message + diff. The host Dialog handles Esc-to-close; QuartCat uses
`useKeyboard` inside the Dialog body for arrow-key traversal of the commit
list. This keeps the sidebar VNode tree single and read-only (ADR-0009).
