import type { PluginModule, PluginInput, PluginOptions, Hooks } from "@opencode-ai/plugin";

// QuartCat v1 is TUI-only — no server hooks. This no-op keeps the `.` export
// type-valid so `opencode.json` *can* list `quartcat` later when server features
// (tools, chat hooks) are added. See ADR-0008.
const server: PluginModule["server"] = async (
  _input: PluginInput,
  _options?: PluginOptions,
): Promise<Hooks> => {
  return {};
};

const quartcat: PluginModule = {
  id: "quartcat",
  server,
};

export default quartcat;
