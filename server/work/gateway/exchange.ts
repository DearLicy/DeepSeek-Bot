import { once } from "node:events";
import type { ServerResponse } from "node:http";
import { readDeepSeekJson } from "../../../shared/deepseek/json.ts";
import { readDeepSeekFrames } from "../../../shared/deepseek/stream.ts";
import { GatewayInputError, type Payload } from "./protocol.ts";
import { routeRequest, type EngineRequest, type PinnedTarget, type WireProtocol } from "./target.ts";

export const BODY_LIMIT = 32 * 1024 * 1024;
const IDLE_MS = 180_000;

export function isRecord(value: unknown): value is Payload {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function sendJson(res: ServerResponse, status: number, value: Payload) {
  res.writeHead(status, { "content-type": "application/json; charset=utf-8" });
  res.end(JSON.stringify(value));
}

function invalidResponse(): never {
  throw new GatewayInputError("模型回复中断或格式无效，请检查当前渠道。", 502);
}

/** 不转发错误回显、厂商响应头或原始 SSE 行。只发送重建的协议数据。 */
function checkedOutput(output: unknown, target: PinnedTarget): Payload {
  if (!isRecord(output)) invalidResponse();
  for (const item of [output, output.response, output.message]) {
    if (!isRecord(item)) continue;
    if (item.error || item.type === "error" || item.type === "response.failed" || item.status === "failed") invalidResponse();
    if (typeof item.model === "string") item.model = target.alias;
  }
  const serialized = JSON.stringify(output);
  if (target.secrets.some(secret => serialized.includes(secret))) invalidResponse();
  return output;
}

async function* upstreamFrames(
  response: Response, wire: WireProtocol, target: PinnedTarget, signal: AbortSignal, activity: () => void,
): AsyncGenerator<Payload> {
  if (!response.body) invalidResponse();
  let finished = false;
  for await (const frame of readDeepSeekFrames(response.body, signal, activity)) {
    if (frame.event === "error" || frame.event === "response.failed") invalidResponse();
    if (frame.data.trim() === "[DONE]") {
      if (wire === "chat" && finished) return;
      invalidResponse();
    }
    const output = checkedOutput(JSON.parse(frame.data), target);
    if (wire === "chat") {
      if (!Array.isArray(output.choices)) invalidResponse();
      if (output.choices.some(choice => isRecord(choice) && typeof choice.finish_reason === "string")) finished = true;
    } else {
      if (typeof output.type !== "string" || !/^[a-z0-9._-]+$/i.test(output.type) ||
          (frame.event && frame.event !== "message" && frame.event !== output.type)) invalidResponse();
      finished = wire === "messages" ? output.type === "message_stop"
        : output.type === "response.completed" || output.type === "response.incomplete";
    }
    yield output;
    if (finished && wire !== "chat") return;
  }
  invalidResponse();
}

async function* directStream(chunks: AsyncIterable<Payload>, wire: WireProtocol) {
  for await (const chunk of chunks) {
    const event = wire === "chat" ? "" : "event: " + chunk.type + "\n";
    yield event + "data: " + JSON.stringify(chunk) + "\n\n";
  }
  if (wire === "chat") yield "data: [DONE]\n\n";
}

type Exchange = {
  target: PinnedTarget;
  incoming: EngineRequest;
  input: Payload;
  fetcher: typeof fetch;
  res: ServerResponse;
  signal: AbortSignal;
  checkActive: () => void;
};

/** 固定上游，每个引擎请求最多发一次，不做协议探测或失败重发。 */
export async function exchange({ target, incoming, input, fetcher, res, signal, checkActive }: Exchange) {
  const { url, headers, body, wire, adapter } = routeRequest(target, incoming, input);
  const request = new AbortController();
  const combined = AbortSignal.any([signal, request.signal]);
  const timeout = setTimeout(() => request.abort(), IDLE_MS).unref();
  const activity = () => {
    checkActive();
    combined.throwIfAborted();
    timeout.refresh();
  };
  let response: Response | undefined;
  try {
    activity();
    response = await fetcher(url, {
      method: "POST", headers, body, signal: combined, redirect: "error", credentials: "omit", cache: "no-store",
    });
    activity();
    if (!response.ok || response.redirected) {
      const status = response.status;
      const message = status === 401 || status === 403 ? "模型渠道拒绝授权，请检查应用中的渠道密钥。"
        : status === 429 ? "模型渠道达到请求限制，请稍后再试。" : "模型渠道未接受本次请求。";
      throw new GatewayInputError(message, status >= 400 && status < 600 ? status : 502);
    }
    if (!input.stream) {
      const output = checkedOutput(await readDeepSeekJson(response, BODY_LIMIT, combined), target);
      activity();
      sendJson(res, 200, adapter ? adapter.fromChat(output, input) : output);
      return;
    }
    const chunks = upstreamFrames(response, wire, target, combined, activity);
    const events = adapter ? adapter.stream(chunks, input) : directStream(chunks, wire);
    for await (const event of events) {
      activity();
      if (!res.headersSent) res.writeHead(200, { "content-type": "text/event-stream; charset=utf-8" });
      if (!res.write(event)) await once(res, "drain", { signal: combined });
    }
    res.end();
  } finally {
    clearTimeout(timeout);
    request.abort();
    if (response?.body && !response.body.locked) void response.body.cancel().catch(() => {});
  }
}

export function failRequest(res: ServerResponse, incoming: EngineRequest | undefined, cause: unknown) {
  if (res.destroyed || res.writableEnded) return;
  const { status, message } = cause instanceof GatewayInputError
    ? cause : { status: 502, message: "模型渠道连接中断，请检查渠道状态。" };
  const type = status === 401 ? "authentication_error" : status === 403 ? "permission_error"
    : status === 429 ? "rate_limit_error" : status < 500 ? "invalid_request_error" : "api_error";
  const failure = incoming === "messages" ? { type: "error", error: { type, message } } : { error: { type, message } };
  if (!res.headersSent) {
    sendJson(res, status, failure);
    return;
  }
  const event = incoming === "chat" ? "" : "event: error\n";
  const payload = incoming === "responses" ? { type: "error", code: "server_error", message, param: null } : failure;
  res.end(event + "data: " + JSON.stringify(payload) + "\n\n");
}
