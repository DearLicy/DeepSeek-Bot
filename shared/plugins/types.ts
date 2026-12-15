import type { Installation, Permission, Plugin, Theme, Trigger } from "../../packages/plugin-sdk/index.ts";
export type { Installation, Permission, Plugin, Theme, Trigger };

export type PluginHost = "desktop" | "server" | "browser";
export type PluginSnapshot = {
  revision: number;
  host: PluginHost;
  botId: string;
  threadId: string;
  /** 宿主依据已授权目录生成。前端不接收目录路径。 */
  workspace?: string;
  builtin: Plugin[];
  sources: string[];
  installed: Installation[];
  available: string[];
};
export type PluginResult = {
  kind: "draft" | "work" | "team" | "theme" | "card" | "routine";
  label: string;
  text: string;
  target?: "draft" | "work";
  steps?: string[];
  team?: { name: string; instructions: string }[];
  theme?: Theme;
  trigger?: Trigger;
  command?: number;
};
export type PluginPreview = {
  token: string;
  title: string;
  plugin: Plugin;
  permissions: Permission[];
  sha256: string;
  source: string;
  config: Record<string, string>;
  result?: PluginResult;
};
export type PluginRelease = Pick<Plugin, "id" | "name" | "version" | "description" | "author"> & { sha256: string };
export type PluginResponse = {
  snapshot: PluginSnapshot;
  preview?: PluginPreview;
  result?: PluginResult;
  releases?: PluginRelease[];
};
export type PluginAction =
  | { type: "install"; id: string; workspace?: boolean }
  | { type: "import"; manifest: string; workspace?: boolean }
  | { type: "source"; index: string; remove?: boolean }
  | { type: "catalog"; index: string }
  | { type: "download"; index: string; id: string; version: string; sha256: string; workspace?: boolean }
  | { type: "enable"; id: string; enabled: boolean }
  | { type: "bind"; id: string; workspace: boolean }
  | { type: "configure"; id: string; config: Record<string, string> }
  | { type: "pin"; id: string; pinned: boolean }
  | { type: "rollback" | "remove" | "team" | "theme"; id: string }
  | { type: "run"; id: string; command: number; values?: Record<string, string> }
  | { type: "preset"; id: string; preset: number }
  | { type: "card"; id: string; card: number }
  | { type: "routine"; id: string; trigger: number }
  | { type: "confirm"; token: string };
export type PluginRequest = { revision: number; action: PluginAction };
