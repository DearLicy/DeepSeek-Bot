import { DEFAULT_DEEPSEEK_MODEL, type DeepSeekModel } from "../../../shared/deepseek/models";
import { DeepSeekMessageError, streamDeepSeek, type DeepSeekInput } from "../../../shared/deepseek/messages";
import {
  deleteDeepSeekFile, uploadDeepSeekFile, validateDeepSeekFiles,
  type DeepSeekFileBlock,
} from "../../../shared/deepseek/files";
import { allowsTool } from "../../../shared/tool-scope";
import { isEffortLevel } from "../../../shared/wire";
import type { InstanceInfo } from "../../state/store";
import { failHttp, ModelProblem, NETWORK, OFFICIAL, type PageChat } from "./types";

export type Directory = {
  models: DeepSeekModel[];
  confirmed: boolean;
  unreadable?: InstanceInfo["modelsUnreadable"];
};

export function officialInstance(account: Directory, configured: boolean): InstanceInfo {
  const { models, confirmed, unreadable } = account;
  const rejected = unreadable === "signedOut";
  return {
    instanceId: OFFICIAL, driverKind: OFFICIAL, access: "api", displayName: "DeepSeek 官方",
    snapshot: !configured
      ? { state: "unavailable", authenticated: false, reason: "请在设置中填写 DeepSeek 官方密钥。" }
      : {
        state: "available", authenticated: !rejected, billing: "metered", version: null,
        ...(rejected ? { reason: "请检查官方密钥和账号权限。" } : {}),
      },
    models: {
      default: models.find(m => m.id === DEFAULT_DEEPSEEK_MODEL)?.id ?? models[0]?.id ?? DEFAULT_DEEPSEEK_MODEL,
      options: models.map(({ id, label, efforts, contextWindow }) => ({
        id, label, contextWindow, effortLevels: ["none", ...efforts.filter(isEffortLevel)],
      })),
    },
    capabilities: {
      images: models.some(m => m.inputModalities.includes("image")), nativeImageInput: true,
      effortLevels: ["none", "low", "high", "max"], queueing: true,
    },
    ...(!confirmed || unreadable ? { modelsUnconfirmed: true as const, modelsUnreadable: unreadable } : {}),
  };
}

export function officialProblem(error: DeepSeekMessageError) {
  if (error.kind === "http") return failHttp(error.status ?? 502);
  const reasons = {
    stream: "DeepSeek 在回复时遇到错误，请稍后重试。", refusal: "DeepSeek 拒绝了本轮消息，请调整内容。",
    interrupted: "连接中断，未收到完整回复。", protocol: "DeepSeek 返回了无法识别的回复。",
    timeout: "等待 DeepSeek 回复超时，请稍后重试。", network: NETWORK,
  };
  return new ModelProblem(reasons[error.kind], error.kind === "timeout" ? 504 : 502);
}

export function transcript(input: PageChat) {
  const stripPath = (text: string) => text.replace(/<attached-(?:image|file)[\t ]+path="[^"\r\n]*"(?:[\t ]+name="[^"\r\n]*")?[\t ]*\/>/g, "");
  const history = input.history.map(({ role, text }) => ({
    role, text: stripPath(role === "assistant" ? text.replace(/\[\d+\]\(https?:\/\/[^\s()]+\)/gi, "") : text),
  })).filter(item => item.text.trim());
  // 只发送选定的本轮文件。不得把同一助手先前上传的文件凭用户或厂商的变更再次上传。
  return { history, text: stripPath(input.text), attachments: input.attachments.map(item => ({ ...item })) };
}

export async function officialChat(account: Directory, input: PageChat, key: string, fetcher: typeof fetch) {
  if (!key) throw new ModelProblem("请先设置 DeepSeek 官方密钥。", 409);
  if (account.unreadable === "signedOut") throw new ModelProblem("请检查官方密钥和账号权限。", 409);
  const { model, webSearch } = input.selection;
  const effort = input.selection.effort !== "none" ? input.selection.effort : undefined;
  const selected = account.models.find(m => m.id === model);
  if (account.confirmed && !selected) throw new ModelProblem("当前模型已不在官方目录中，请重新选择。", 409);
  if (effort && selected && !selected.efforts.includes(effort)) {
    throw new ModelProblem("当前模型不支持所选思考强度，请重新选择。", 409);
  }
  if (input.attachments.length && !selected?.inputModalities.includes("image")) {
    throw new ModelProblem("当前模型未声明附件能力，请选择支持附件的模型。", 409);
  }
  validateDeepSeekFiles(input.attachments.map(({ name, mime, blob }) => ({ name, size: blob.size, type: mime })));
  const search = webSearch === true && allowsTool(input.toolScope, { kind: "native", name: "deepseek_web_search" });
  const readUrls = allowsTool(input.toolScope, { kind: "native", name: "deepseek_read_url" });
  const { signal, system } = input;
  const messages: DeepSeekInput["messages"] = input.history.map(({ role, text }) => ({ role, content: text }));
  const blocks: DeepSeekFileBlock[] = [];
  const uploaded = new Set<string>();
  const pending = new Set<string>();
  try {
    for (const { name, blob, mime } of input.attachments) {
      signal.throwIfAborted();
      const file = blob.type === mime ? blob : blob.slice(0, blob.size, mime);
      const response = await uploadDeepSeekFile({ key, file, name, signal, fetcher, expiresAfterSeconds: 3600 });
      uploaded.add(response.id);
      blocks.push(response.block);
    }
    messages.push({ role: "user", content: blocks.length
      ? [...blocks, ...(input.text.trim() ? [{ type: "text", text: input.text }] : [])] : input.text });
    for await (const event of streamDeepSeek({
      key, model, messages, system, thinking: !!effort, effort, search, readUrls, signal, fetcher,
    })) {
      signal.throwIfAborted();
      if (event.type === "text") input.onText(event.text);
      if (event.type === "thinking") input.onThinking(event.text);
      if (event.type === "search" && event.id) {
        pending.add(event.id);
        input.onSearch?.({ name: event.name, input: JSON.stringify(event.input), id: event.id });
      }
      if (event.type === "search_result") {
        pending.delete(event.id);
        input.onSearchResult?.({ id: event.id, ok: event.ok });
      }
      if (event.type === "done") {
        if (event.stop === "tool_use") throw new DeepSeekMessageError("protocol");
        input.onUsage?.({ inputTokens: event.inputTokens, outputTokens: event.outputTokens });
      }
    }
  } finally {
    // 停止生成不取消删除操作。网络中断时另有一小时的远端过期上限。
    for (const id of uploaded) void deleteDeepSeekFile({ id, key, signal: AbortSignal.timeout(5_000), fetcher }).catch(() => {});
    for (const id of pending) input.onSearchResult?.({ id, ok: false });
  }
}
