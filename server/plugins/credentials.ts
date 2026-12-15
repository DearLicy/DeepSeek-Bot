import type { AppConfig } from "../config.ts";
import type { InstanceConfigMap } from "../contracts.ts";
import { isSecretName } from "../redact.ts";

// 在宿主上核对当前配置，既不把密钥发给目录，也不把它们长期缓存到扩展管理器。
export function containsModelCredential(text: string, cfg: Pick<AppConfig, "deepseek" | "openaiCompat">, providers: InstanceConfigMap) {
  const includes = (value: unknown) => {
    if (typeof value !== "string" || !value.trim()) return false;
    const key = value.trim();
    if (text.includes(JSON.stringify(key)) || text === key) return true;
    if (key.length < 6) return false;
    if (text.includes(key) || text.includes(JSON.stringify(key).slice(1, -1))) return true;
    try { return text.includes(encodeURIComponent(key)); } catch { return false; }
  };
  if (includes(cfg.deepseek?.key) || includes(cfg.openaiCompat?.key)) return true;
  for (const { config, environment } of Object.values(providers)) {
    const vendor = config as { key?: unknown; apiKey?: unknown; apiKeyEnv?: unknown; customHeaders?: { headers?: unknown } } | undefined;
    if (includes(vendor?.key) || includes(vendor?.apiKey)) return true;
    if (Object.entries(environment ?? {}).some(([name, value]) =>
      (isSecretName(name) || name === vendor?.apiKeyEnv) && includes(value))) return true;
    const headers = vendor?.customHeaders?.headers;
    if (Array.isArray(headers) && headers.some(header => header &&
      (header.secret || (typeof header.name === "string" && isSecretName(header.name))) && includes(header.value))) return true;
  }
  return false;
}
