import type { Bot, ConfigStatus, InstanceInfo, ModelSelection } from "../../state/store";

export type PageAttachment = { name: string; mime: string; blob: Blob };
export interface PageChat {
  selection: ModelSelection;
  system?: string;
  history: Array<{ role: "user" | "assistant"; text: string; attachments?: PageAttachment[] }>;
  text: string;
  attachments: PageAttachment[];
  toolScope?: Bot["toolScope"];
  signal: AbortSignal;
  onText(delta: string): void;
  onThinking(delta: string): void;
  onSearch?(search: { name: string; input: string; id: string }): void;
  onSearchResult?(result: { id: string; ok: boolean }): void;
  onUsage?(usage: { inputTokens: number; outputTokens: number }): void;
}

export type PageStorage = Pick<Storage, "getItem" | "setItem" | "removeItem">;
export type PageOptions = {
  changed(): void;
  attachment?(path: string): Promise<PageAttachment | undefined>;
  fetcher?: typeof fetch;
  storage?: { session?: PageStorage; local?: PageStorage };
};
export type VoiceOptions = Pick<NonNullable<ConfigStatus["tts"]>, "playbackRate" | "callPauseMs" | "everyReply"> & { voice?: string };
export type CustomInstance = InstanceInfo & { managedModels?: string[]; placeholderKey?: boolean };

export const OFFICIAL = "deepseekOfficial";
export const NETWORK = "浏览器无法连接，请检查网络和厂商的跨域访问设置，或配对个人自托管服务。";
export const object = (value: unknown): Record<string, unknown> =>
  value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};

export class ModelProblem extends Error {
  readonly status: number;
  readonly code?: string;
  constructor(message: string, status = 400, code?: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

export function failHttp(status: number) {
  if (status === 401 || status === 403) return new ModelProblem("请检查密钥和账号权限。", status);
  if (status === 402) return new ModelProblem("账户余额不足，请充值或切换模型。", 402);
  if (status === 429) return new ModelProblem("请求过于频繁，请稍后重试。", 429);
  if (status === 413) return new ModelProblem("内容过长，请减少附件或缩短消息。", 413);
  return new ModelProblem(`模型请求失败（HTTP ${status}）。`, status >= 400 && status <= 599 ? status : 502);
}

export function json(body: unknown, status = 200) {
  return Response.json(body, { status, headers: { "cache-control": "private, no-store" } });
}

export function cancelled() {
  return new DOMException("请求已取消。", "AbortError");
}
