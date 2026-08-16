# QuartCat is a TypeScript opencode TUI plugin (not a Python TUI)

QuartCat was originally specified as a Python TUI application (`.gitignore` is the
GitHub Python template; `AGENTS.md` v1 listed "Language: Python"). Verified
inspection of the working precedent — `oh-my-opencode-slim@2.2.11`,
`dist/tui.js:1836-1882` — reveals opencode's right-sidebar injection is only
reachable through a TypeScript plugin entry point:

- the plugin ships a second npm export (`./tui` → `package.json` `exports` map)
- opencode loads that export via a separate `tui.json` `plugin` array (not `opencode.json`)
- inside the `tui(api, options, meta)` hook, the plugin calls
  `api.slots.register({ order, slots: { sidebar_content(): VNode } })`
- the returned VNode is built with `@opentui/solid` (SolidJS-style reactive model on `@opentui/core`); that is the only rendering model opencode's TUI host accepts

No Python path exists. Bubble Tea is Go; the plugin host API and the VNode
protocol are both TypeScript-defined. A separate Python TUI process has no
mechanism to plug into opencode's right sidebar; it would only compete with
opencode for the terminal (which is the "parallel UI" the project intent
explicitly forbids).

The trade-off is real: we abandon the original Python stack and accept
`@opentui/solid` as the rendering model rather than a more familiar Python TUI
framework (Textual, urwid). The cost is learning/training on a newer,
less-documented framework; the gain is that QuartCat actually integrates with
opencode's TUI rather than existing beside it — which is the entire premise
of the project. omo slim is the existence proof and the working reference.

Consequences:
- `AGENTS.md` stack section is updated; `.gitignore` Python template is stale and will be swapped to the Node/TS template before the first commit.
- QuartCat ships as dual-export npm plugin; `./index` (hooks) + `./tui` (sidebar VNode).
- Build tool almost certainly `bun build` (matches omo slim); final confirmation deferred until QuartCat's own build脚本 exists.
- Any candidate Python TUI library is now non-applicable and should not be re-evaluated.
