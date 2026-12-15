import { isEffortLevel } from "../wire.ts";
import { DeepSeekJsonError, readDeepSeekJson } from "./json.ts";

// 字段和离线目录依据 https://api-docs.deepseek.com/zh-cn/api/list-models/ 。
export const DEFAULT_DEEPSEEK_MODEL = "deepseek-flash";
const MODELS_URL = "https://api.deepseek.com/models";
const MAX_RESPONSE_BYTES = 1024 * 1024;

export interface DeepSeekModel {
  id: string;
  label: string;
  contextWindow?: number;
  maxOutputTokens?: number;
  inputModalities: string[];
  outputModalities: string[];
  efforts: string[];
  defaultEffort?: string;
  anthropicMessages?: {
    systemPromptUpdate: "leading-only" | "in-history";
    toolUpdate: "leading-only" | "addition-only";
  };
}

/** 仅供还未拉取目录时展示。每次返回独立副本，某个账号的修改不会影响另一个账号。 */
export function fallbackDeepSeekModels(): DeepSeekModel[] {
  return [DEFAULT_DEEPSEEK_MODEL, "deepseek-v4-pro"].map((id): DeepSeekModel => {
    const flash = id === DEFAULT_DEEPSEEK_MODEL;
    return {
      id,
      label: flash ? "DeepSeek-V4.1-Flash" : "DeepSeek-V4-Pro",
      contextWindow: 1_048_576,
      maxOutputTokens: 393_216,
      inputModalities: flash ? ["text", "image"] : ["text"],
      outputModalities: ["text"],
      efforts: ["low", "high", "max"],
      defaultEffort: "high",
      anthropicMessages: {
        systemPromptUpdate: flash ? "in-history" : "leading-only",
        toolUpdate: flash ? "addition-only" : "leading-only",
      },
    };
  });
}

const record = (value: unknown): Record<string, unknown> =>
  value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
const text = (value: unknown) => typeof value === "string" ? value.trim() : "";
const positiveInteger = (value: unknown) => typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : undefined;
const choices = (value: unknown, accepts: (item: string) => boolean) =>
  Array.isArray(value) ? [...new Set(value.map(text).filter(accepts))] : [];

/** 旧版目录只有标识符。缺失的可选能力不会从同名离线模型继承。 */
export function parseDeepSeekModels(raw: unknown): DeepSeekModel[] {
  const { data } = record(raw);
  if (!Array.isArray(data)) return [];
  const models = new Map<string, DeepSeekModel>();
  for (const entry of data) {
    const row = record(entry);
    const id = text(row.id);
    if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/.test(id) || models.has(id)) continue;
    const outputs = row.output_modalities ?? ["text"];
    if (!Array.isArray(outputs) || !outputs.includes("text")) continue;
    const label = text(row.name);
    const effort = record(row.effort);
    const efforts = choices(effort.supported_levels, (level) => level !== "none" && isEffortLevel(level));
    const preferred = text(effort.default_level);
    const capabilities = record(record(row.api_capabilities).anthropic_messages);
    const { system_prompt_update: systemPromptUpdate, tool_update: toolUpdate } = capabilities;
    const model: DeepSeekModel = {
      id,
      label: label.length > 0 && label.length <= 160 && !/[\p{Cc}\p{Cf}<>]/u.test(label) ? label : id,
      contextWindow: positiveInteger(row.context_window),
      maxOutputTokens: positiveInteger(row.max_output_tokens),
      inputModalities: choices(row.input_modalities ?? ["text"], (mode) => mode === "text" || mode === "image"),
      outputModalities: ["text"],
      efforts,
      defaultEffort: efforts.includes(preferred) ? preferred : undefined,
    };
    if ((systemPromptUpdate === "leading-only" || systemPromptUpdate === "in-history") &&
        (toolUpdate === "leading-only" || toolUpdate === "addition-only")) {
      model.anthropicMessages = { systemPromptUpdate, toolUpdate };
    }
    models.set(id, model);
  }
  return [...models.values()];
}

export class DeepSeekModelsError extends Error {
  readonly status: number;
  constructor(message: string, status = 502) {
    super(message);
    this.name = status === 499 ? "AbortError" : "DeepSeekModelsError";
    this.status = status;
  }
}

function requestError(status: number) {
  if (status === 401 || status === 403) return new DeepSeekModelsError("请检查 DeepSeek 官方密钥和账号权限。", status);
  if (status === 429) return new DeepSeekModelsError("查询模型过于频繁，请稍后重试。", status);
  return new DeepSeekModelsError(`无法获取 DeepSeek 模型列表（HTTP ${status}）。`, status);
}

/** 只访问官方地址。凭据、上游错误正文和底层网络异常均不传回界面。 */
export async function fetchDeepSeekModels({ key, signal, fetcher = fetch }: {
  key: string;
  signal?: AbortSignal;
  fetcher?: typeof fetch;
}): Promise<DeepSeekModel[]> {
  const token = key.trim();
  if (!/^[!-~]+$/.test(token)) throw new DeepSeekModelsError("请填写有效的 DeepSeek 官方密钥。", 401);
  const timeout = AbortSignal.timeout(15_000);
  const stop = signal ? AbortSignal.any([signal, timeout]) : timeout;
  try {
    stop.throwIfAborted();
    const response = await fetcher(MODELS_URL, {
      method: "GET",
      headers: { Authorization: `Bearer ${token}`, Accept: "application/json" },
      credentials: "omit", cache: "no-store", referrerPolicy: "no-referrer", redirect: "error", signal: stop,
    });
    if (!response.ok || response.redirected || stop.aborted) {
      await response.body?.cancel().catch(() => {});
      if (response.redirected) throw new DeepSeekModelsError("已拒绝模型目录的重定向。");
      throw requestError(response.status);
    }
    const models = parseDeepSeekModels(await readDeepSeekJson(response, MAX_RESPONSE_BYTES, stop));
    stop.throwIfAborted();
    const reflectsKey = (value: string) => value === token || (token.length >= 8 && value.includes(token));
    if (!models.length || models.some((model) => reflectsKey(model.id) || reflectsKey(model.label))) {
      throw new DeepSeekModelsError("DeepSeek 未返回有效的聊天模型列表。");
    }
    return models;
  } catch (error) {
    if (signal?.aborted) throw new DeepSeekModelsError("已取消获取模型列表。", 499);
    if (timeout.aborted) throw new DeepSeekModelsError("获取 DeepSeek 模型列表超时，请稍后重试。", 504);
    if (error instanceof DeepSeekModelsError) throw error;
    if (error instanceof DeepSeekJsonError) {
      throw new DeepSeekModelsError(error.kind === "too-large" ? "DeepSeek 模型列表超过大小限制。" : "DeepSeek 模型列表无效。");
    }
    throw new DeepSeekModelsError("无法连接 DeepSeek，请检查网络或通过自托管服务连接。");
  }
}
