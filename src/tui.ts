import type { TuiPluginModule, TuiPluginApi, TuiPluginMeta } from "@opencode-ai/plugin/tui";
import type { PluginOptions } from "@opencode-ai/plugin";
import { createElement, setProp, insert } from "@opentui/solid";

// QuartCat TUI plugin — mounts two Panels into the host `sidebar_content` slot.
// v1 stub: registers the slot, enables mouse (ADR-0009), renders placeholder
// labels via the low-level @opentui/solid reconciler API (createElement + setProp
// + insert — same path omo slim uses; JSX needs the solid bun-plugin + a globalized
// JSX namespace, deferred). Real Panels (提交热力图 + 分支拓扑图) replace this next.
// See ADR-0004 (TS plugin), ADR-0008 (build), ADR-0009 (mouse), ADR-0010 (topology).
const tui: TuiPluginModule["tui"] = async (
  api: TuiPluginApi,
  _options: PluginOptions | undefined,
  _meta: TuiPluginMeta,
): Promise<void> => {
  // ADR-0009: enable mouse so day-cells / topology rows receive onMouseDown.
  api.renderer.useMouse = true;

  api.slots.register({
    order: 1000,
    slots: {
      sidebar_content() {
        const root = createElement("box");
        const heatmap = createElement("text");
        setProp(heatmap, "children", "QuartCat — 提交热力图");
        insert(root, heatmap);
        const topology = createElement("text");
        setProp(topology, "children", "QuartCat — 分支拓扑图");
        insert(root, topology);
        return root;
      },
    },
  });
};

const quartcat: TuiPluginModule = {
  id: "quartcat:tui",
  tui,
};

export default quartcat;
