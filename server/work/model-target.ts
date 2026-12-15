import { createHmac, randomBytes } from "node:crypto";
import { compatibleCredential, includesOfficialCredential } from "../compatible-credential.ts";
import type { InstanceConfigMap, ModelSelection } from "../contracts.ts";
import { OpenAICompatDriver } from "../drivers/openai-compat.ts";
import { resolveCustomHeaders } from "../drivers/openai-compat-headers.ts";
import { deepSeekAccountSignal, deepSeekRevision } from "../routes/deepseek-balance.ts";
import type { WorkModelTarget } from "./gateway/index.ts";

type Source = { officialKey(): string | undefined; instances(): InstanceConfigMap };
type Address = { botId: string; threadId: string; turnId: string };
const official = "deepseekOfficial";
const refuse = () => Object.assign(new Error("请先在程序中选择已配置的官方或自定义模型。"), { status: 409 });

// 与聊天使用同一份配置。只把不可逆的临时版本号放进队列，绝不序列化凭据或请求头。
export function createWorkModels(source: Source) {
  const secret = randomBytes(32);
  const digest = (value: unknown) => createHmac("sha256", secret).update(JSON.stringify(value)).digest("hex");

  function credentials(instanceId: string) {
    const entry = source.instances()[instanceId];
    if (!entry || entry.driver !== "openai-compat" || entry.enabled === false) throw refuse();
    const config = OpenAICompatDriver.decodeConfig(entry.config);
    const key = compatibleCredential(config, entry.environment ?? {}, instanceId);
    if (!key || includesOfficialCredential(config.url, [key, ...(config.customHeaders?.headers.map(h => h.value) ?? [])], source.officialKey())) {
      throw refuse();
    }
    return { url: config.url, key, customHeaders: config.customHeaders };
  }

  function revision(selection?: ModelSelection): string | undefined {
    if (!selection) return;
    if (selection.instanceId === official) return deepSeekRevision(source.officialKey());
    try { return digest([selection.instanceId, credentials(selection.instanceId)]); }
    catch { return undefined; }
  }

  function target(selection: ModelSelection, address: Address, allowed: () => boolean): WorkModelTarget {
    const { instanceId, model, effort } = selection;
    const current = revision(selection);
    if (!current || !model || !allowed()) throw refuse();
    const active = () => allowed() && revision(selection) === current;
    if (instanceId === official) {
      const key = source.officialKey()?.trim();
      if (!key) throw refuse();
      return {
        instanceId, key, model, active, signal: deepSeekAccountSignal(), effort,
        thinking: Boolean(effort && effort !== "none"), search: selection.webSearch === true,
      };
    }
    try {
      const { url, key, customHeaders } = credentials(instanceId);
      const headers = resolveCustomHeaders(customHeaders, { ...address, providerInstanceId: instanceId });
      if (includesOfficialCredential(url, Object.values(headers), source.officialKey())) throw refuse();
      return { instanceId, key, model, active, protocol: "chat", url, headers };
    } catch { throw refuse(); }
  }
  return { revision, target };
}
