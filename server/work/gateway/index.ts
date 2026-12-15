import { randomBytes, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { BODY_LIMIT, exchange, failRequest, isRecord, sendJson } from "./exchange.ts";
import { GatewayInputError, type Payload } from "./protocol.ts";
import { pinTarget, type EngineRequest, type WorkModelTarget } from "./target.ts";

export type { WorkModelTarget } from "./target.ts";

export interface ModelGatewayOptions {
  engine: "codex" | "claude" | "deepseek" | "dsh";
  target: WorkModelTarget;
  signal?: AbortSignal;
  ttlMs?: number;
  fetcher?: typeof fetch;
}

export interface ModelGateway {
  readonly url: string;
  readonly baseUrl: string;
  readonly token: string;
  readonly model: string;
  readonly signal: AbortSignal;
  renew(): boolean;
  close(): Promise<void>;
}

function route(engine: ModelGatewayOptions["engine"], path?: string): EngineRequest | undefined {
  if (engine === "codex" && path === "/v1/responses") return "responses";
  if (engine === "claude" && (path === "/v1/messages" || path === "/v1/messages?beta=true")) return "messages";
  if (engine === "dsh" || engine === "deepseek") {
    if (path === "/v1/tools/search") return "search";
    if (path === "/v1/tools/fetch") return "fetch";
    if (path === "/anthropic/v1/messages" || path === "/v1/messages") return "messages";
    if (path === "/v1/chat/completions" || path === "/chat/completions") return "chat";
  }
}

function authorized(req: IncomingMessage, host: string, secret: Buffer) {
  const headers = req.headersDistinct;
  if (req.socket.remoteAddress !== "127.0.0.1" || headers.host?.length !== 1 || headers.host[0] !== host ||
      headers.origin || headers.referer || headers["sec-fetch-site"] || headers.forwarded || headers["x-forwarded-for"]) {
    return false;
  }
  const auth = headers.authorization ?? [];
  const keys = headers["x-api-key"] ?? [];
  if (auth.length + keys.length !== 1) return false;
  const provided = Buffer.from(keys[0] ?? /^Bearer ([\w-]+)$/i.exec(auth[0])?.[1] ?? "");
  return provided.length === secret.length && timingSafeEqual(provided, secret);
}

async function readInput(req: IncomingMessage, token: string): Promise<Payload> {
  if (req.headersDistinct["content-type"]?.length !== 1 ||
      !/^application\/json(?:\s*;|$)/i.test(req.headers["content-type"] ?? "") || req.headers["content-encoding"]) {
    throw new GatewayInputError("工作引擎需要发送 JSON 请求。", 415);
  }
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    if (size > BODY_LIMIT) throw new GatewayInputError("工作会话请求过大。", 413);
    chunks.push(chunk);
  }
  let input: unknown;
  try {
    input = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks)));
  } catch {
    throw new GatewayInputError("工作引擎请求格式无效。");
  }
  if (!isRecord(input) || JSON.stringify(input).includes(token)) throw new GatewayInputError("工作引擎请求内容无效。");
  return input;
}

/** 每个工作会话单独监听 IPv4 回环地址。只有宿主能续期，模型流量本身不会延长授权。 */
export async function startModelGateway(options: ModelGatewayOptions): Promise<ModelGateway> {
  const { engine, ttlMs = 60 * 60_000, fetcher = fetch } = options;
  const target = pinTarget(options.target);
  const lifetime = new AbortController();
  const { signal } = lifetime;
  const token = randomBytes(32).toString("base64url");
  const secret = Buffer.from(token);
  const revoked = () => new GatewayInputError("当前工作会话的模型授权已失效。", 403);
  if (!Number.isSafeInteger(ttlMs) || ttlMs < 1 || ttlMs > 2_147_483_647) {
    throw new GatewayInputError("工作授权时限无效。");
  }
  let host = "";
  let expiresAt = 0;
  let timer: NodeJS.Timeout;
  let closing: Promise<void> | undefined;

  function valid() {
    try {
      return !signal.aborted && !options.signal?.aborted && !target.signal?.aborted && target.active?.() !== false;
    } catch {
      return false;
    }
  }
  function close(): Promise<void> {
    if (closing) return closing;
    closing = new Promise<void>(resolve => {
      server.close(() => resolve());
      server.closeAllConnections();
    });
    clearTimeout(timer);
    lifetime.abort();
    return closing;
  }
  const revoke = () => { void close(); };
  function checkActive() {
    if (!valid() || Date.now() >= expiresAt) {
      revoke();
      throw revoked();
    }
  }
  function renew() {
    if (!valid() || (expiresAt && Date.now() >= expiresAt)) {
      revoke();
      return false;
    }
    clearTimeout(timer);
    expiresAt = Date.now() + ttlMs;
    timer = setTimeout(revoke, ttlMs).unref();
    return true;
  }

  async function handle(req: IncomingMessage, res: ServerResponse) {
    const disconnect = new AbortController();
    const cancel = () => disconnect.abort();
    req.once("aborted", cancel);
    res.once("close", cancel);
    res.setHeader("cache-control", "no-store");
    res.setHeader("x-should-retry", "false");
    const incoming = route(engine, req.url);
    try {
      if (!authorized(req, host, secret)) throw new GatewayInputError("工作引擎未获授权。", 401);
      checkActive();
      if (req.method === "GET" && (req.url === "/models" || req.url === "/v1/models")) {
        sendJson(res, 200, { object: "list", data: [{ id: target.alias, object: "model", created: 0, owned_by: "bot" }] });
        return;
      }
      if (req.method !== "POST" || !incoming) throw new GatewayInputError("此工作引擎无权使用该接口。", 404);
      const input = await readInput(req, token);
      const requestSignal = AbortSignal.any([signal, disconnect.signal]);
      requestSignal.throwIfAborted();
      await exchange({ target, incoming, input, fetcher, res, signal: requestSignal, checkActive });
    } catch (error) {
      if (!req.complete) {
        res.shouldKeepAlive = false;
        req.resume();
      }
      failRequest(res, incoming, error);
    } finally {
      req.off("aborted", cancel);
      res.off("close", cancel);
    }
  }

  if (!valid()) throw revoked();
  const server = createServer({ requestTimeout: 60_000, headersTimeout: 10_000 }, (req, res) => {
    void handle(req, res).catch(() => res.destroy());
  });
  await new Promise<void>((resolve, reject) => {
    const failed = () => reject(new GatewayInputError("无法启动本机模型服务。", 503));
    server.once("error", failed);
    server.listen(0, "127.0.0.1", () => {
      server.off("error", failed);
      server.on("error", revoke);
      server.unref();
      resolve();
    });
  });
  const address = server.address();
  if (!address || typeof address === "string") {
    await close();
    throw new GatewayInputError("本机模型服务地址无效。", 503);
  }
  host = "127.0.0.1:" + address.port;
  for (const source of new Set([options.signal, target.signal])) {
    source?.addEventListener("abort", revoke, { once: true, signal });
  }
  if (!renew()) throw revoked();
  const url = "http://" + host;
  const gateway = { url, baseUrl: engine === "claude" ? url : url + "/v1", token, model: target.alias, signal, close, renew };
  // 日志与序列化时不带临时凭据，驱动只在注入进程环境时显式读取。
  Object.defineProperty(gateway, "token", { enumerable: false });
  return Object.freeze(gateway);
}
