// 仅供已授权的工作设备。外部包必须精确指定 npm 名称和版本，实际安装由 DSH 处理。
export interface DshBundle {
  name: string;
  version?: string;
  description?: string;
  official: boolean;
  installed: boolean;
  installSpec?: string;
  enabled: boolean;
  removable: boolean;
  editable: boolean;
  source: "builtin" | "npm" | "native";
  sha256?: string;
  previous?: string;
  rows: Array<{ id: string; module: string; active: boolean }>;
  overrides: string[];
  problem?: string;
}
export interface DshBundlePreview {
  name: string;
  version: string;
  description?: string;
  sha256: string;
  bytes: number;
  source: string;
  requirements?: string;
  permissions: string[];
  patch: string[];
  confirmation: string;
}
export interface DshBundles {
  ready: boolean;
  message?: string;
  profile: "web";
  runtime: string;
  workspace?: string;
  sessionId?: string;
  bundles: DshBundle[];
  preview?: DshBundlePreview;
  restartRequired?: boolean;
}
export type DshBundleAction =
  | { action: "inspect"; sessionId: string; spec: string }
  | { action: "install"; sessionId: string; confirmation: string; sha256: string; approved: true }
  | { action: "enable" | "disable" | "remove" | "rollback"; sessionId: string; name: string; version: string; approved: true };
