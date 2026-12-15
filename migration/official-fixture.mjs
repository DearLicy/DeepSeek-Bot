// 只在 Actions 的隔离服务进程用 --import 加载。浏览器、宿主 API 和官方驱动均走原实现。
import { createHash } from "node:crypto";
import { appendFileSync, existsSync } from "node:fs";
import { Socket } from "node:net";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { isMainThread } from "node:worker_threads";

export const sample = {
  question: "请联网查找春季开放日的集合地点，并标注来源。",
  thought: "先核对公告中的集合地点。",
  first: "春季开放日请在",
  last: "图书馆南门集合。",
  url: "https://example.com/spring",
  attachment: "读一下附件，告诉我集合时间。",
  file: "集合时间为上午九点。",
  cancel: "请继续整理当天的活动安排。",
  partial: "正在核对活动安排。",
};

const files = "/anthropic/v1/files";
const fileId = "file_spring";
const beta = "files-api-2025-04-14";
const catalog = {
  object: "list",
  // 首项刻意不是首选模型，以便检验自动选择。
  data: [
    { id: "deepseek-v4-pro", name: "DeepSeek-V4-Pro" },
    { id: "deepseek-flash", name: "DeepSeek-V4.1-Flash", input_modalities: ["text", "image"],
      output_modalities: ["text"], context_window: 1048576, effort: { supported_levels: ["low", "high"], default_level: "high" } },
  ],
};

function install(digest) {
  if (process.env.GITHUB_ACTIONS !== "true" || !/^[a-f0-9]{64}$/.test(digest)) throw new Error("缺少隔离测试环境");
  const home = process.env.HOME;
  const note = code => appendFileSync(join(home, "official.events"), code + "\n");
  const reject = (code, status = 400) => {
    note(code);
    return Response.json({ error: "请求与测试约定不符" }, { status });
  };
  // 阻止绕过 fetch 的非回环 TCP 请求。保留本机 Unix 套接字和正常服务端回环连接。
  const connect = Socket.prototype.connect;
  Socket.prototype.connect = function (...args) {
    const target = Array.isArray(args[0]) ? args[0][0] : args[0];
    const host = typeof target === "object" ? target?.host : typeof args[1] === "string" ? args[1] : undefined;
    if (host && !["127.0.0.1", "::1", "localhost"].includes(host)) {
      note("tcpBlocked");
      queueMicrotask(() => this.destroy(Object.assign(new Error("已阻止外部连接"), { code: "ENETUNREACH" })));
      return this;
    }
    return connect.apply(this, args);
  };

  const original = globalThis.fetch;
  let balance = 0;
  globalThis.fetch = async (resource, options) => {
    const url = new URL(resource instanceof Request ? resource.url : resource);
    if (url.origin === "http://127.0.0.1:" + process.env.OMB_PORT) return original(resource, { ...options, redirect: "error" });
    if (url.origin !== "https://api.deepseek.com" || url.username || url.password) {
      note("fetchBlocked");
      throw new TypeError("已阻止外部请求");
    }
    const req = new Request(resource, options);
    const path = url.pathname;
    const bearer = path === "/models" || path === "/user/balance";
    const auth = bearer ? req.headers.get("authorization")?.match(/^Bearer (.+)$/)?.[1] : req.headers.get("x-api-key");
    if (!auth || createHash("sha256").update(auth).digest("hex") !== digest) return reject("badKey", 401);
    if (url.search || url.hash || req.redirect !== "error" || req.credentials !== "omit") return reject("badRequest");
    req.signal.throwIfAborted();
    if (path === "/models" && req.method === "GET") {
      note("models");
      return Response.json(catalog);
    }
    if (path === "/user/balance" && req.method === "GET") {
      note("balance");
      const total = 50 + ++balance;
      return Response.json({ is_available: true, balance_infos: [{
        currency: "CNY", total_balance: total + ".1250", topped_up_balance: total + ".0000", granted_balance: "0.1250",
      }] });
    }
    const hasBeta = req.headers.get("anthropic-beta") === beta;
    if (path === files && req.method === "POST") {
      const form = await req.formData();
      const file = form.get("file");
      if (!hasBeta || form.get("purpose") !== "user_data" || form.get("expires_after[seconds]") !== "3600" ||
          !(file instanceof Blob) || await file.text() !== sample.file) return reject("badUpload");
      note("upload");
      return Response.json({ type: "file", id: fileId });
    }
    if (path === files + "/" + fileId && req.method === "DELETE" && hasBeta) {
      note("delete");
      return Response.json({ type: "file_deleted", id: fileId });
    }
    if (path !== "/anthropic/v1/messages" || req.method !== "POST") return reject("unexpectedEndpoint");
    const body = await req.json();
    const last = body.messages?.at(-1);
    if (last?.role !== "user" || body.model !== "deepseek-flash" || body.stream !== true) return reject("badModel");
    const blocks = Array.isArray(last.content) ? last.content : [{ type: "text", text: last.content }];
    const text = blocks.find(x => x.type === "text")?.text ?? "";
    const search = body.tools?.some(tool => tool.name === "deepseek_web_search" && tool.type === tool.name);
    if (text.includes(sample.question)) {
      if (body.thinking?.type !== "enabled" || body.output_config?.effort !== "high" || !search) return reject("badOptions");
      note("search");
      return stream("search", req.signal);
    }
    if (text.includes(sample.attachment)) {
      const source = blocks.find(x => x.type === "document")?.source;
      if (!hasBeta || source?.type !== "file" || source.file_id !== fileId || text.includes(sample.file)) return reject("badReference");
      if (body.thinking?.type !== "disabled" || search) return reject("badOptions");
      note("document");
      return stream("document", req.signal);
    }
    if (text.includes(sample.cancel)) {
      note("pending");
      return stream("pending", req.signal);
    }
    return reject("unexpectedTurn");
  };

  function stream(kind, signal) {
    const body = new ReadableStream({
      async start(controller) {
        const send = (type, fields = {}) => {
          const frame = Buffer.from("event: " + type + "\ndata: " + JSON.stringify({ type, ...fields }) + "\n\n");
          // 在中文字符的 UTF-8 字节内部断开，验证跨数据块解码。
          const split = frame.findIndex(byte => byte >= 0xe0) + 1;
          if (split) controller.enqueue(frame.subarray(0, split));
          controller.enqueue(frame.subarray(split));
        };
        const start = (index, content_block) => send("content_block_start", { index, content_block });
        const delta = (index, delta) => send("content_block_delta", { index, delta });
        const end = index => send("content_block_stop", { index });
        send("message_start", { message: { role: "assistant", usage: { input_tokens: 21 } } });
        if (kind === "search") {
          start(0, { type: "thinking", thinking: "" });
          delta(0, { type: "thinking_delta", thinking: sample.thought });
          end(0);
          while (!existsSync(join(home, "continue.reasoning"))) await delay(40, undefined, { signal });
          start(1, { type: "server_tool_use", name: "deepseek_web_search", id: "search_1",
            input: { action: "search", queries: ["春季开放日"] } });
          end(1);
          start(2, { type: "web_search_tool_result", tool_use_id: "search_1",
            content: [{ type: "web_search_result", url: sample.url, title: "开放日公告" }] });
          end(2);
        }
        const i = kind === "search" ? 3 : 0;
        start(i, { type: "text", text: "" });
        delta(i, { type: "text_delta", text: kind === "search" ? sample.first : kind === "pending" ? sample.partial : sample.file });
        if (kind === "pending") {
          // 永不完成，必须由页面的“停止”使驱动真正取消本次请求。
          signal.addEventListener("abort", () => note("aborted"), { once: true });
          return;
        }
        if (kind === "search") {
          // 浏览器观察到前半段后才允许发完。若产品缓存了完整回复，测试必须失败。
          while (!existsSync(join(home, "continue.stream"))) await delay(40, undefined, { signal });
          delta(i, { type: "text_delta", text: sample.last });
          delta(i, { type: "citations_delta", citation: {
            type: "web_search_result_location", url: sample.url, title: "开放日公告",
          } });
        }
        end(i);
        send("message_delta", { delta: { stop_reason: "end_turn" }, usage: { output_tokens: 17 } });
        send("message_stop");
        controller.close();
      },
    });
    return new Response(body, { headers: { "content-type": "text/event-stream; charset=utf-8" } });
  }
  if (isMainThread) note("ready");
}

if (process.env.DSB_FIXTURE_HASH) install(process.env.DSB_FIXTURE_HASH);
