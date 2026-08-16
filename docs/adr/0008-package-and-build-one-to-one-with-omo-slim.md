# Package and build are one-to-one with omo slim, not a bespoke setup

QuartCat's `package.json` shape, build scripts, and `tsconfig.json` mirror
`oh-my-opencode-slim@2.2.11` exactly, rather than introducing a custom
build pipeline, a different bundler, or a different export layout.

omo slim is the verified-working precedent for an opencode TUI plugin with
dual export: `.` for server hooks (`opencode.json` plugin array), `./tui`
for the sidebar VNode tree (`tui.json` plugin array, separate file). Its
build is `bun build --target node --format esm` with the opencode/opentui
packages marked `--external` (the host provides them at runtime), plus
`tsc --emitDeclarationOnly` for the `.d.ts` files the `exports.types` map
points at. Matching this means QuartCat loads in opencode the same way omo
slim does — no host-side surprise.

A bespoke setup (e.g., tsup, a different bundler, or bundling the
opencode/opentui packages into the dist) was rejected because it would
either duplicate the host's copies (version skew, larger install) or break
the `--external` contract the host relies on to inject its own runtime
types. `bun build` is the build tool because omo slim uses it; the
`tsconfig.json` (target ESNext, module ESNext, moduleResolution bundler,
strict, declaration, rootDir src, outDir dist) is the minimum that makes
`tsc --emitDeclarationOnly` and `tsc --noEmit` pass against the real
`@opencode-ai/plugin` + `@opentui/solid` types.
