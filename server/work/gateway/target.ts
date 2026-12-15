import { attachWorkNotes } from "../memory/attach.ts";
import { createHash } from "node:crypto";
import { compatibleEndpoint, compatibleModelText } from "../../../shared/compatible-endpoint.ts";
import { includesOfficialCredential, OFFICIAL_KEY_REFUSAL } from "../../compatible-credential.ts";
import { messagesAdapter } from "./messages.ts";
import { GatewayInputError, type GatewayAdapter, type Payload } from "./protocol.ts";
import { responsesAdapter } from "./responses.ts";

export type WireProtocol = "chat" | "responses" | "messages";
export type EngineRequest = WireProtocol | "search" | "fetch";

/** 由宿主根据当前会话取得，工作引擎无权更改渠道、凭据或模型。 */
export interface WorkModelTarget {
  instanceId: string;
  model: string;
  key: string;
  url?: string;
  protocol?: WireProtocol;
  headers?: Record<string, string>;
  thinking?: boolean;
  search?: boolean;
  effort?: string;
  signal?: AbortSignal;
  active?: () => boolean;
  currentNotes?: () => string;
}

const OFFICIAL = "https://api.deepseek.com";
const DIRECT_FIELDS = {
  chat: ["messages", "max_tokens", "max_completion_tokens", "parallel_tool_calls", "response_format", "stop",
    "reasoning_effort", "thinking", "frequency_penalty", "presence_penalty", "seed"],
  messages: ["messages", "system", "max_tokens", "stop_sequences", "thinking", "output_config", "top_k"],
  responses: ["input", "instructions", "max_output_tokens", "parallel_tool_calls", "text", "reasoning", "include", "truncation"],
};
const PROTECTED = /^(?:authorization|x-api-key|host|origin|referer|cookie|set-cookie|connection|keep-alive|te|trailer|upgrade|transfer-encoding|forwarded|accept(?:-encoding)?|anthropic-version|(?:x-forwarded-|x-omb-cloud-|content-|proxy-|sec-).*)$/i;

function customHeaders(values: WorkModelTarget["headers"]) {
  const headers: Record<string, string> = Object.create(null);
  for (const [name, value] of Object.entries(values ?? {})) {
    if (!/^[a-z0-9-]{1,128}$/i.test(name) || PROTECTED.test(name) || typeof value !== "string" ||
        value.length > 2048 || /[\p{Cc}\p{Cf}]/u.test(value)) {
      throw new GatewayInputError("当前渠道的自定义请求头不适用于工作引擎。");
    }
    headers[name.toLowerCase()] = value;
  }
  return headers;
}

export function pinTarget(source: WorkModelTarget) {
  const { instanceId, key, model, thinking, search, effort, active, signal, currentNotes } = source;
  const official = instanceId === "deepseekOfficial";
  const base = official ? OFFICIAL : compatibleEndpoint(source.url ?? "");
  if (!instanceId || !base || base.length > 2048 ||
      (!base.startsWith("https://") && !["127.0.0.1", "localhost", "[::1]"].includes(new URL(base).hostname))) {
    throw new GatewayInputError("请选择已配置的安全模型渠道。");
  }
  if (!key || /[\p{Cc}\p{Cf}]/u.test(key) || !key.trim() || !model || compatibleModelText(model, key, 1024) !== model) {
    throw new GatewayInputError("请在渠道设置中确认密钥和当前模型。");
  }
  const headers = official ? {} : customHeaders(source.headers);
  if (!official && includesOfficialCredential(base, [key, ...Object.values(headers)])) {
    throw new GatewayInputError(OFFICIAL_KEY_REFUSAL);
  }
  const protocol = official ? undefined : source.protocol ?? "chat";
  if (protocol !== undefined && !Object.hasOwn(DIRECT_FIELDS, protocol)) {
    throw new GatewayInputError("当前渠道使用了未知的模型协议。");
  }
  const alias = /^[a-z0-9][a-z0-9._:/+-]{0,255}$/i.test(model)
    ? model : "bot-" + createHash("sha256").update(model).digest("hex").slice(0, 16);
  const secrets = [key, ...Object.values(headers)].filter(value => value.length >= 8);
  return { official, base, headers, protocol, key, model, alias, secrets, thinking, search, effort, active, signal, currentNotes };
}

export type PinnedTarget = ReturnType<typeof pinTarget>;

function directInput(protocol: WireProtocol, input: Payload): Payload {
  const conversation = protocol === "responses" ? input.input : input.messages;
  if (!Array.isArray(conversation) && !(protocol === "responses" && typeof conversation === "string")) {
    throw new GatewayInputError("工作引擎没有发送完整的会话内容。");
  }
  if (input.previous_response_id || input.conversation || input.background) {
    throw new GatewayInputError("工作引擎需要在本次请求中包含完整会话记录。");
  }
  const payload: Payload = {};
  for (const field of ["stream", "tools", "tool_choice", "temperature", "top_p", ...DIRECT_FIELDS[protocol]]) {
    if (Object.hasOwn(input, field)) payload[field] = input[field];
  }
  if (protocol === "responses") payload.store = false;
  return payload;
}

function applyThinking(body: Payload, target: PinnedTarget, wire: WireProtocol) {
  if (target.thinking === undefined) return;
  const enabled = target.thinking;
  const effort = enabled && target.effort;
  if (wire === "responses") {
    body.reasoning = { effort: enabled ? effort || "high" : "none" };
  } else if (wire === "messages") {
    body.thinking = { type: enabled ? "enabled" : "disabled" };
    const config = body.output_config;
    const options: Payload = config && typeof config === "object" ? { ...config } : {};
    if (effort) options.effort = effort;
    else delete options.effort;
    if (Object.keys(options).length) body.output_config = options;
    else delete body.output_config;
  } else {
    if (target.official) body.thinking = { type: enabled ? "enabled" : "disabled" };
    else delete body.thinking;
    if (effort) body.reasoning_effort = effort;
    else if (!enabled) delete body.reasoning_effort;
  }
}

/** DSH 的独立搜索工具没有 model 字段。仅向官方固定工具地址发送白名单字段。 */
function webTool(target: PinnedTarget, tool: "search" | "fetch", input: Payload) {
  if (!target.official || !target.search || (input.model !== undefined && input.model !== target.alias)) {
    throw new GatewayInputError("当前工作会话未开启官方联网搜索。", 403);
  }
  if (input.stream) throw new GatewayInputError("联网工具不支持流式请求。");
  const payload: Payload = {};
  if (tool === "search") {
    const { query, count = 10, ori_question } = input;
    if (typeof query !== "string" || !query.trim() || query.length > 8192 ||
        typeof count !== "number" || !Number.isInteger(count) || count < 1 || count > 50 ||
        (ori_question != null && (typeof ori_question !== "string" || ori_question.length > 8192))) {
      throw new GatewayInputError("搜索参数无效。");
    }
    Object.assign(payload, { query, count, need_content: false, ori_question });
  } else {
    const url = typeof input.url === "string" && input.url.length <= 8192 ? URL.parse(input.url) : null;
    if (!url || !["http:", "https:"].includes(url.protocol) || url.username || url.password) {
      throw new GatewayInputError("网页地址无效。");
    }
    payload.url = url.href;
  }
  return {
    url: OFFICIAL + "/v1/tools/" + tool, wire: "chat" as const, adapter: undefined, body: JSON.stringify(payload),
    headers: { authorization: "Bearer " + target.key, "content-type": "application/json", accept: "application/json" },
  };
}

export function routeRequest(target: PinnedTarget, incoming: EngineRequest, input: Payload) {
  if (incoming === "search" || incoming === "fetch") return webTool(target, incoming, input);
  if (input.model !== target.alias) throw new GatewayInputError("当前工作会话无权使用此模型。", 403);
  if (input.stream !== undefined && typeof input.stream !== "boolean") throw new GatewayInputError("流式参数无效。");
  const wire = target.protocol ?? incoming;
  let adapter: GatewayAdapter | undefined;
  if (wire !== incoming) {
    if (wire !== "chat" || incoming === "chat") {
      throw new GatewayInputError("当前渠道不支持此工作引擎所需的模型协议。", 422);
    }
    adapter = incoming === "responses" ? responsesAdapter : messagesAdapter;
  }
  const body = adapter ? adapter.toChat(input) : directInput(wire, input);
  body.model = target.model;
  if (wire === "chat" && input.stream) body.stream_options = { include_usage: true };
  applyThinking(body, target, wire);
  if (target.currentNotes) attachWorkNotes(wire, body, target.currentNotes());
  const headers: Record<string, string> = {
    ...target.headers,
    "content-type": "application/json",
    accept: input.stream ? "text/event-stream" : "application/json",
  };
  let path: string;
  if (wire === "messages") {
    path = target.official ? "/anthropic/v1/messages" : target.base.endsWith("/v1") ? "/messages" : "/v1/messages";
    headers["x-api-key"] = target.key;
    headers["anthropic-version"] = "2023-06-01";
  } else {
    path = wire === "chat" ? "/chat/completions" : "/responses";
    headers.authorization = "Bearer " + target.key;
  }
  return { url: target.base + path, headers, body: JSON.stringify(body), wire, adapter };
}
