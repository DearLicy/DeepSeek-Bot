import { compatibleEndpoint, sameCompatibleEndpoint } from "../shared/compatible-endpoint.ts";
import { CONTROL_PLANE_ENV, CONTROL_PLANE_ENV_PREFIX, operatorEnvKey, PROVIDER_CREDENTIAL_ENV, WORKSPACE_CREDENTIAL_ENV } from "./credential-env.ts";

const reserved = new Set<string>([
  ...WORKSPACE_CREDENTIAL_ENV, ...PROVIDER_CREDENTIAL_ENV, ...CONTROL_PLANE_ENV,
  "CONSTRUCTOR", "PROTOTYPE", "__PROTO__",
]);
const usable = (value: unknown) => typeof value === "string" && !/[\p{Cc}]/u.test(value) ? value.trim() : "";

export const OFFICIAL_KEY_REFUSAL = "请使用该厂商单独提供的密钥，DeepSeek 官方密钥仅可用于官方地址。";

/** 除变量名隔离外，拦截将当前官方密钥误粘贴到第三方输入框或请求头的情况。 */
export function includesOfficialCredential(
  url: string | undefined,
  values: readonly unknown[],
  official?: string,
): boolean {
  const address = url && compatibleEndpoint(url);
  if (address === "https://api.deepseek.com" || address === "https://api.deepseek.com/v1") return false;
  return [official, process.env.OMB_DEEPSEEK_API_KEY, process.env.DEEPSEEK_API_KEY].some((source) => {
    const key = usable(source);
    if (!key) return false;
    return values.some((value) => typeof value === "string" && (value.trim() === key || (key.length >= 8 && value.includes(key))));
  });
}

/** 命令行与运行时使用相同的凭据来源。实例可以命名自己的变量，不能借用其他渠道或宿主的密钥。 */
export function compatibleCredential(
  config: { url: string; apiKeyEnv: string; key?: string },
  environment: Record<string, string | undefined>,
  instanceId: string,
): string {
  const selected = resolveCredential(config, environment, instanceId);
  return includesOfficialCredential(config.url, [selected]) ? "" : selected;
}

function resolveCredential(
  config: { url: string; apiKeyEnv: string; key?: string },
  environment: Record<string, string | undefined>,
  instanceId: string,
): string {
  if (config.key) return usable(config.key);
  const name = config.apiKeyEnv;
  if (!/^[a-z_][a-z0-9_]*$/i.test(name)) return "";
  const upper = name.toUpperCase();
  const own = Object.hasOwn(environment, name) ? usable(environment[name]) : "";
  if (name === "OPENAI_COMPAT_API_KEY") {
    if (own) return environment.OPENAI_COMPAT_URL && !sameCompatibleEndpoint(config.url, environment.OPENAI_COMPAT_URL) ? "" : own;
    return sameCompatibleEndpoint(config.url, process.env.OPENAI_COMPAT_URL) ? usable(operatorEnvKey(name)) : "";
  }
  if (name === "OMB_OPENAI_API_KEY" && instanceId === "openai" && sameCompatibleEndpoint(config.url, "https://api.openai.com/v1")) {
    return own || usable(operatorEnvKey(name));
  }
  if (name === "OMB_OPENROUTER_API_KEY" && instanceId === "openrouter" && sameCompatibleEndpoint(config.url, "https://openrouter.ai/api/v1")) {
    return own || usable(operatorEnvKey(name));
  }
  if (reserved.has(upper) || upper.startsWith(CONTROL_PLANE_ENV_PREFIX) || upper.includes("DEEPSEEK")) return "";
  // 只有显式配置在实例中的自定义变量可用。不可凭一个字符串随意读取宿主进程环境。
  return own;
}
