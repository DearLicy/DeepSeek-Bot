import { z } from "zod";
import { MAX_BYTES, normalizeIndex, normalizeSources, readJson, restore, type Registry } from "../../packages/plugin-sdk/index.ts";
import { redactSecretsInText } from "../redact.ts";
import type { PluginRequest } from "./types.ts";

export class PluginFailure extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}
export const conflict = () => new PluginFailure(409, "扩展、设备或工作区已变化，请重新打开并确认。");
export const unavailable = () => new PluginFailure(503, "扩展记录无法读写。已保留原始数据，请检查可用空间及备份。");

const id = z.string().regex(/^[a-z][a-z0-9-]{0,39}$/);
const ordinal = z.number().int().nonnegative();
const fields = z.record(id, z.string().max(128));
const index = z.string().min(1).max(1024);
const workspace = z.boolean().optional();
const request = z.strictObject({
  revision: ordinal,
  action: z.discriminatedUnion("type", [
    z.strictObject({ type: z.literal("install"), id, workspace }),
    z.strictObject({ type: z.literal("import"), manifest: z.string().min(1).max(MAX_BYTES), workspace }),
    z.strictObject({ type: z.literal("source"), index, remove: z.boolean().optional() }),
    z.strictObject({ type: z.literal("catalog"), index }),
    z.strictObject({ type: z.literal("download"), index, id, version: z.string().max(24), sha256: z.string().regex(/^[\da-f]{64}$/), workspace }),
    z.strictObject({ type: z.literal("enable"), id, enabled: z.boolean() }),
    z.strictObject({ type: z.literal("bind"), id, workspace: z.boolean() }),
    z.strictObject({ type: z.literal("configure"), id, config: fields }),
    z.strictObject({ type: z.literal("pin"), id, pinned: z.boolean() }),
    z.strictObject({ type: z.enum(["rollback", "remove", "team", "theme"]), id }),
    z.strictObject({ type: z.literal("run"), id, command: ordinal, values: fields.optional() }),
    z.strictObject({ type: z.literal("preset"), id, preset: ordinal }),
    z.strictObject({ type: z.literal("card"), id, card: ordinal }),
    z.strictObject({ type: z.literal("routine"), id, trigger: ordinal }),
    z.strictObject({ type: z.literal("confirm"), token: z.string().uuid() }),
  ]),
});

export const pluginPath = /^\/api\/plugins\/bots\/([A-Za-z0-9_-]{1,128})\/threads\/([A-Za-z0-9_-]{1,128})$/;
const sensitive = /\b(?:bearer\s+\S{8,}|(?:api[_-]?key|password|access[_-]?token)\s*[=:]\s*\S{6,})/i;
export type SecretCheck = (text: string) => boolean;
export function rejectSecrets(value: unknown, secret?: SecretCheck) {
  const text = typeof value === "string" ? value : JSON.stringify(value);
  if (redactSecretsInText(text) !== text || sensitive.test(text) || secret?.(text)) {
    throw new PluginFailure(400, "扩展中不能包含密钥、密码或令牌。");
  }
}

export function parseRequest(value: unknown, secret?: SecretCheck): PluginRequest {
  const parsed = request.safeParse(value);
  if (!parsed.success) throw new PluginFailure(400, "请核对扩展操作、版本及输入字段。");
  if (parsed.data.action.type !== "confirm") rejectSecrets(parsed.data, secret);
  return parsed.data;
}

// 目录仅允许公开 HTTPS 路径。服务器还会解析并固定实际地址，拒绝内网和重定向。
export function publicIndex(raw: string, secret?: SecretCheck) {
  const url = new URL(normalizeIndex(raw));
  const host = url.hostname.toLowerCase().replace(/\.$/, "");
  if (!host.includes(".") || /(?:^|\.)(?:localhost|internal|local|lan|home|onion)$/.test(host) ||
      /^[0-9.]+$/.test(host) || url.protocol !== "https:" || url.username || url.password || url.search || url.hash) {
    throw new PluginFailure(400, "请填写公开的 HTTPS 扩展目录地址。");
  }
  rejectSecrets(decodeURIComponent(url.pathname), secret);
  return url.href;
}

export type Persisted = { format: 1; revision: number; sources: string[]; installed: Registry };
const encoded = z.strictObject({ format: z.literal(1), revision: ordinal, sources: z.array(index).max(8), installed: z.array(z.unknown()).max(64) });
export function readState(raw: string | null, secret?: SecretCheck): Persisted {
  if (raw === null) return { format: 1, revision: 0, sources: [], installed: [] };
  try {
    if (raw.length > 5 * 1024 * 1024) throw unavailable();
    const state = encoded.parse(readJson(raw, "扩展记录格式无效。"));
    const sources = normalizeSources(state.sources.map(value => publicIndex(value, secret)));
    const installed = restore(JSON.stringify(state.installed));
    for (const item of installed) {
      if (!item.scope?.bot || !/^[A-Za-z0-9_-]{1,128}$/.test(item.scope.bot)) throw unavailable();
      if (item.scope.workspace && !/^[\da-f]{64}$/.test(item.scope.workspace)) throw unavailable();
      if (item.source && !sources.includes(item.source.index)) throw unavailable();
    }
    const validated = { format: state.format, revision: state.revision, installed, sources };
    rejectSecrets(validated, secret);
    return validated;
  } catch {
    // 损坏的原始注册表需要主动恢复，不用空数组覆盖。
    throw unavailable();
  }
}

/** 仅转发 SDK 的中文校验提示。来自网络、存储或宿主的错误不回显到前端。 */
export function sdk<T>(fn: () => T, fallback = "扩展内容无效，请检查清单和版本。"): T {
  try { return fn(); }
  catch (error) {
    if (error instanceof PluginFailure) throw error;
    if (error instanceof Error && error.message.length < 160 && /[\u4e00-\u9fff]/u.test(error.message) &&
        redactSecretsInText(error.message) === error.message && !/[\r\n\t<>/\\]/.test(error.message)) {
      throw new PluginFailure(400, error.message);
    }
    throw new PluginFailure(400, fallback);
  }
}
