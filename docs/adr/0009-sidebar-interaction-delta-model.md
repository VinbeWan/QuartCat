# Sidebar interaction is read-only with mouse-opens-expand, not a keymap/mode system

QuartCat's sidebar Panels are read-only surfaces. The only interaction is
`onMouseDown` on a day cell (提交热力图) or a topology row (分支拓扑图),
which opens the detail view through `api.ui.dialog` (ADR-0006). There is no
`api.keymap.registerLayer`, no `api.mode.push/pop`, no in-sidebar navigation
cursor, and no in-place editing of any Panel content.

A keymap/mode system was rejected because the right sidebar is a
glanceable surface, not an editing surface — the user's keyboard focus
belongs to the opencode chat input and the main panel, not to a sidebar
they read out of the corner of their eye. Adding a sidebar mode would
steal keyboard focus from the chat at the wrong moment, and the mode
push/pop dance (enter sidebar mode → navigate → exit → restore chat mode)
is complexity for an interaction the mouse already covers cleanly.

`api.renderer.useMouse = true` is set once at plugin mount; every
Renderable in `@opentui/core` already has `onMouseDown`/`onMouseUp`/
`onMouseMove`/`onMouseScroll` handlers (`Renderable.d.ts` L76-85), so
per-cell click handling costs zero extra wiring. Inside the Dialog body,
`useKeyboard` handles arrow-key traversal of the commit list; the host
Dialog handles Esc-to-close. This keeps the sidebar VNode tree single and
stateless, and confines all keyboard interaction to the Dialog overlay
where keyboard focus is expected.
