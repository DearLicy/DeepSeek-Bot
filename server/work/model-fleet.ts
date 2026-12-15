import { instanceConfigs, type AppConfig } from "../config.ts";
import type { InstanceConfigMap } from "../contracts.ts";
import { DEEPSEEK_API_INSTANCE, OPENAI_API_INSTANCE, OPENROUTER_API_INSTANCE } from "../instance-fleets.ts";

// 原配置仍由上游序列化。只筛选交给注册器的启动副本，更新渠道时保留全部既有记录。
// Codex、Claude 和 DSH 由独立的工作入口按需启动，安装、凭据和模型遵循当前会话。
export function modelChannels(config: AppConfig): InstanceConfigMap {
  const source = instanceConfigs(config);
  const saved = config.instances;
  const legacy = saved && !Object.hasOwn(saved, DEEPSEEK_API_INSTANCE);
  const channels: InstanceConfigMap = {};
  for (const [id, entry] of Object.entries(source)) {
    if (id === DEEPSEEK_API_INSTANCE && entry.driver === "deepseekOfficial") {
      channels[id] = entry;
    } else if (entry.driver === "openai-compat" && id !== OPENAI_API_INSTANCE && id !== OPENROUTER_API_INSTANCE) {
      channels[id] = entry;
    } else if (legacy && Object.hasOwn(saved, id) && ["codex", "claudeAgent", "deepseekAgent"].includes(entry.driver)) {
      // 显式绑定的早期实例仍能恢复既有会话。不得从默认列表引入其他独立账号。
      const cli = (entry.config as { cli?: unknown } | undefined)?.cli;
      if (typeof cli === "string" && cli.trim()) channels[id] = entry;
    }
  }
  if (!channels[DEEPSEEK_API_INSTANCE]) {
    const defaults = instanceConfigs({ ...config, instances: undefined });
    channels[DEEPSEEK_API_INSTANCE] = defaults[DEEPSEEK_API_INSTANCE];
  }
  return channels;
}

// 上游还保留其他渠道的安装、添加账号和手填命令路径。产品服务仅开放模型配置和查询。
export function modelRouteAllowed(path: string, method: string, exists: (id: string) => boolean): boolean {
  if (path === "/api/cli-candidates" || path === "/api/cli-test") return false;
  const prefix = "/api/instances/";
  if (!path.startsWith(prefix)) return true;
  const action = path.slice(prefix.length);
  if (method === "POST" && action === "openai-compat") return true;
  if (method === "GET" && (action === "ollama" || action === "hidden")) return true;
  const match = /^([\w.-]+)(?:\/(icon|refresh-models|check))?$/.exec(action);
  return Boolean(match && exists(match[1]));
}
