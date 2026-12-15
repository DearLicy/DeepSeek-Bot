/** 地址会用来拼接模型和对话路径，同一网关下的不同租户也要分别保存密钥。 */
export function compatibleEndpoint(raw: string): string | null {
  const text = raw.trim();
  if (!/^https?:\/\/[^/]+/i.test(text) || /[\\?#\s\p{Cc}\p{Cf}]/u.test(text) || text.split("/")[2]?.includes("@")) return null;
  try {
    const url = new URL(text);
    if (url.username || url.password || url.search || url.hash) return null;
    return (url.origin + url.pathname).replace(/\/+$/u, "");
  } catch {
    return null;
  }
}

export const DEFAULT_COMPATIBLE_ENDPOINT = "https://openrouter.ai/api/v1";

export function sameCompatibleEndpoint(left?: string, right?: string): boolean {
  const a = compatibleEndpoint(left?.trim() || DEFAULT_COMPATIBLE_ENDPOINT);
  return a !== null && a === compatibleEndpoint(right?.trim() || DEFAULT_COMPATIBLE_ENDPOINT);
}

/** 模型名会出现在菜单、诊断和日志中，兼容网关返回的字段可能包含错误回显。 */
export function compatibleModelText(value: unknown, key: string, max = 200): string | undefined {
  if (typeof value !== "string") return undefined;
  const text = value.trim();
  if (!text || text.length > max || /[\p{Cc}\p{Cf}]/u.test(text)) return undefined;
  if (text === key || (key.length >= 8 && text.includes(key))) return undefined;
  return text;
}

export function compatibleModelRows(body: unknown, key: string, maxLength = 200): Array<Record<string, unknown> & { id: string; name?: string }> | null {
  const record = body && typeof body === "object" ? body as { data?: unknown; models?: unknown } : {};
  const list = Array.isArray(body) ? body : Array.isArray(record.data) ? record.data : Array.isArray(record.models) ? record.models : null;
  if (!list) return null;
  const seen = new Set<string>();
  const models: Array<Record<string, unknown> & { id: string; name?: string }> = [];
  for (const item of list) {
    const row: Record<string, unknown> = typeof item === "string" ? { id: item } : typeof item === "object" && item ? item as Record<string, unknown> : {};
    const id = compatibleModelText(row.id ?? row.name, key, maxLength);
    if (!id || seen.has(id)) continue;
    seen.add(id);
    const name = compatibleModelText(row.name, key);
    models.push({ ...row, id, name });
    if (models.length === 4096) break;
  }
  return models;
}

/** 仅展示已知错误，供应商或代理服务器的原始异常可能会包含请求头。 */
export function compatibleRequestFailure(error: unknown, fallback: string): string {
  const code = (error as { body?: { code?: unknown } } | null)?.body?.code;
  if (code === "official_key_for_custom_endpoint") return "请使用该厂商单独提供的密钥，DeepSeek 官方密钥仅可用于官方地址。";
  if (error instanceof TypeError) return "无法连接宿主，请检查网络及浏览器跨域权限。使用网页版时，请先配对自己的自托管服务。";
  return fallback;
}
