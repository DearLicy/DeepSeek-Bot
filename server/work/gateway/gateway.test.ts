import { once } from "node:events";
import { request } from "node:http";
import { afterEach, describe, expect, it, vi } from "vitest";
import { startModelGateway, type ModelGateway, type ModelGatewayOptions, type WorkModelTarget } from "./index.ts";

const official = { instanceId: "deepseekOfficial", key: "fixture-official-key", model: "deepseek-flash" };
const custom = { instanceId: "my-provider", key: "fixture-custom-key", model: "local/chat", url: "https://example.test/tenant/v1/" };
const messages = [{ role: "user", content: "检查项目" }];
const gatewayList = new Set<ModelGateway>();

afterEach(async () => {
  await Promise.all([...gatewayList].map(item => item.close()));
  gatewayList.clear();
});

async function open(
  engine: ModelGatewayOptions["engine"],
  target: WorkModelTarget,
  reply: (init: RequestInit) => Response | Promise<Response> = () => Response.json({}),
  options: Pick<ModelGatewayOptions, "signal" | "ttlMs"> = {},
) {
  const calls: { url: string; init: RequestInit }[] = [];
  const gate = await startModelGateway({
    ...options, engine, target,
    fetcher: async (url, init = {}) => {
      calls.push({ url: String(url), init });
      return reply(init);
    },
  });
  gatewayList.add(gate);
  return { gate, calls };
}

function post(gate: ModelGateway, path: string, payload: object, extra: Record<string, string> = {}, signal?: AbortSignal) {
  const auth = extra["x-api-key"] ? {} : { authorization: "Bearer " + gate.token };
  return fetch(gate.url + path, {
    method: "POST", signal, headers: { ...auth, "content-type": "application/json", ...extra } as Record<string, string>,
    body: JSON.stringify({ model: gate.model, ...payload }),
  });
}

function asStream(body: string) {
  const bytes = new TextEncoder().encode(body);
  return new Response(new ReadableStream<Uint8Array>({
    start(controller) {
      for (let i = 0; i < bytes.length; i += 3) controller.enqueue(bytes.slice(i, i + 3));
      controller.close();
    },
  }), { headers: { "content-type": "text/event-stream" } });
}

describe("内置模型接管", () => {
  it("每个会话只暴露一个模型，凭据互不通用，枚举时不把临时密钥交给日志", async () => {
    const { gate, calls } = await open("codex", official);
    const { gate: other } = await open("codex", official);
    expect(gate.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
    expect(gate.token).toMatch(/^[\w-]{43}$/);
    expect(other.token).not.toBe(gate.token);
    expect(JSON.stringify(gate)).not.toContain(gate.token);
    expect(JSON.stringify(gate)).not.toContain(official.key);
    const auth = { authorization: "Bearer " + gate.token };
    const models = await fetch(gate.baseUrl + "/models", { headers: auth });
    expect(await models.json()).toMatchObject({ data: [{ id: official.model }] });
    expect((await fetch(other.baseUrl + "/models", { headers: auth })).status).toBe(401);
    expect((await fetch(gate.baseUrl + "/models")).status).toBe(401);
    expect(calls).toHaveLength(0);
  });

  it("路径、来源、模型和请求体不符合授权时没有上游调用", async () => {
    const { gate, calls } = await open("codex", official);
    const route = "/v1/responses";
    expect((await post(gate, "/v1/messages", { messages })).status).toBe(404);
    expect((await post(gate, route + "?target=external", { input: "检查" })).status).toBe(404);
    expect((await post(gate, route, { input: "检查" }, { origin: "https://example.test" })).status).toBe(401);
    expect((await post(gate, route, { input: "检查" }, { authorization: "Bearer " + gate.token, "x-api-key": gate.token })).status).toBe(401);
    expect((await post(gate, route, { input: "检查", model: "elsewhere" })).status).toBe(403);
    expect((await post(gate, route, { input: gate.token })).status).toBe(400);
    expect((await post(gate, route, { input: "检查", stream: "true" })).status).toBe(400);
    expect((await post(gate, route, { input: "检查", previous_response_id: "other" })).status).toBe(400);
    const status = await new Promise<number | undefined>((resolve, reject) => {
      const spoof = request(gate.baseUrl + "/models", {
        headers: { host: "other.test", authorization: "Bearer " + gate.token },
      }, res => { res.resume(); resolve(res.statusCode); });
      spoof.once("error", reject);
      spoof.end();
    });
    expect(status).toBe(401);
    expect(calls).toHaveLength(0);
  });

  it("官方 Codex 原生走 Responses，固定地址、模型和思考档位，过滤进程请求头和旁路参数", async () => {
    const target = { ...official, url: "https://example.test", thinking: true, effort: "max", headers: { "x-test": "unused" } };
    const { gate, calls } = await open("codex", target, () => Response.json({ output: [], model: official.model }));
    const response = await post(gate, "/v1/responses", {
      input: "你好", reasoning: { effort: "none" }, store: true, provider: "other", models: ["other"],
    }, { "x-custom": "forbidden", cookie: "private" });
    expect(response.status).toBe(200);
    expect(calls).toHaveLength(1);
    const { url, init } = calls[0];
    expect(url).toBe("https://api.deepseek.com/responses");
    expect(init).toMatchObject({ method: "POST", redirect: "error", credentials: "omit", cache: "no-store" });
    expect(init.headers).toEqual({ authorization: "Bearer " + official.key, "content-type": "application/json", accept: "application/json" });
    expect(JSON.parse(String(init.body))).toEqual({
      input: "你好", model: official.model, store: false, reasoning: { effort: "max" },
    });
    expect(JSON.stringify(calls)).not.toContain(gate.token);
  });

  it.each([
    ["claude", "/v1/messages?beta=true"],
    ["dsh", "/anthropic/v1/messages"],
  ] as const)("为 %s 使用原生 Messages，不转发临时凭据", async (engine, route) => {
    const { gate, calls } = await open(engine, { ...official, thinking: false }, () => Response.json({ type: "message", content: [] }));
    if (engine === "claude") expect(gate.baseUrl).toBe(gate.url);
    const rsp = await post(gate, route, { messages, output_config: { effort: "high" } }, { "x-api-key": gate.token });
    expect(rsp.status).toBe(200);
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe("https://api.deepseek.com/anthropic/v1/messages");
    const headers = new Headers(calls[0].init.headers);
    expect(headers.get("x-api-key")).toBe(official.key);
    expect(headers.has("authorization")).toBe(false);
    expect(JSON.parse(String(calls[0].init.body))).toEqual({ model: official.model, messages, thinking: { type: "disabled" } });
  });

  it("自定义 DSH 固定完整租户路径、初始配置和模型别名", async () => {
    const target = { ...custom, model: "中文 模型", headers: { "x-tenant": "original" } };
    const original = target.model;
    const { gate, calls } = await open("dsh", target, () => Response.json({ model: original, choices: [] }));
    target.headers["x-tenant"] = "changed";
    target.key = "different";
    target.url = "https://other.test";
    target.model = "new";
    expect(gate.model).toMatch(/^bot-[a-f0-9]{16}$/);
    const response = await post(gate, "/v1/chat/completions", { messages });
    expect(await response.json()).toMatchObject({ model: gate.model });
    expect(calls[0].url).toBe(custom.url + "chat/completions");
    expect(calls[0].init.headers).toMatchObject({ "x-tenant": "original", authorization: "Bearer " + custom.key });
    expect(JSON.parse(String(calls[0].init.body))).toEqual({ model: original, messages });
  });

  it("DSH 仅在官方渠道和开启搜索时能调用固定搜索与读取接口", async () => {
    const search = "/v1/tools/search";
    const read = "/v1/tools/fetch";
    const query = { model: undefined, query: "今日天气", count: 5, need_content: false, ori_question: "天气如何" };
    const disabled = await open("dsh", official);
    const customGate = await open("dsh", { ...custom, search: true });
    const codex = await open("codex", { ...official, search: true });
    for (const { gate, calls } of [disabled, customGate, codex]) {
      expect((await post(gate, search, query)).ok).toBe(false);
      expect(calls).toHaveLength(0);
    }
    const { gate, calls } = await open("dsh", { ...official, search: true }, () => Response.json({ data: [] }));
    expect((await post(gate, search, { ...query, count: 51 })).status).toBe(400);
    expect((await post(gate, read, { url: "file:///tmp" })).status).toBe(400);
    expect((await post(gate, search, { ...query, other: "unused" })).status).toBe(200);
    expect((await post(gate, read, { url: "https://example.test/page" }, { "x-api-key": gate.token })).status).toBe(200);
    expect(calls.map(call => call.url)).toEqual(["https://api.deepseek.com" + search, "https://api.deepseek.com" + read]);
    expect(calls[0].init.headers).toMatchObject({ authorization: "Bearer " + official.key });
    expect(JSON.parse(String(calls[0].init.body))).toEqual(query);
    expect(JSON.parse(String(calls[1].init.body))).toEqual({ url: "https://example.test/page" });
  });

  it("厂商声明支持引擎原生协议时保留完整工具格式", async () => {
    const tools = [{ type: "function", name: "read", parameters: { type: "object" } }];
    const codex = await open("codex", { ...custom, protocol: "responses" }, () => Response.json({ output: [] }));
    await post(codex.gate, "/v1/responses", { input: "读取", tools });
    expect(codex.calls[0].url).toBe(custom.url + "responses");
    expect(JSON.parse(String(codex.calls[0].init.body))).toMatchObject({ input: "读取", tools });
    const claude = await open("claude", { ...custom, protocol: "messages" }, () => Response.json({ content: [] }));
    await post(claude.gate, "/v1/messages", { messages });
    expect(claude.calls[0].url).toBe(custom.url + "messages");
    expect(claude.calls[0].init.headers).toMatchObject({ "x-api-key": custom.key });
  });

  it("即使把官方凭据填在自定义请求头中，也不发往其它厂商", async () => {
    vi.stubEnv("OMB_DEEPSEEK_API_KEY", official.key);
    try {
      await expect(open("dsh", { ...custom, key: official.key })).rejects.toThrow("官方密钥");
      await expect(open("claude", { ...custom, headers: { "X-Token": "Bearer " + official.key } })).rejects.toThrow("官方密钥");
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it.each(["codex", "claude"] as const)("将 %s 流转换为兼容厂商的单次对话请求，处理中文跨块和用量", async engine => {
    const body = [
      { choices: [{ index: 0, delta: { role: "assistant", content: "你好" }, finish_reason: null }] },
      { choices: [{ index: 0, delta: {}, finish_reason: "stop" }] },
      { choices: [], usage: { prompt_tokens: 10, completion_tokens: 2 } },
    ].map(value => "data: " + JSON.stringify(value) + "\r\n\r\n").join("") + "data: [DONE]\r\n\r\n";
    const { gate, calls } = await open(engine, custom, () => asStream(body));
    const response = engine === "codex"
      ? await post(gate, "/v1/responses", { input: "检查项目", stream: true })
      : await post(gate, "/v1/messages", { messages, max_tokens: 1024, stream: true });
    const text = await response.text();
    expect(response.status).toBe(200);
    expect(text).toContain("你好");
    expect(text).toContain(engine === "codex" ? "event: response.completed" : "event: message_stop");
    expect(text).not.toContain("event: error");
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe(custom.url + "chat/completions");
    expect(JSON.parse(String(calls[0].init.body))).toMatchObject({ messages, model: custom.model, stream_options: { include_usage: true } });
  });

  it("原生流收到正式终止事件才算完成，不等待额外的结束标记", async () => {
    const body = 'event: response.completed\ndata: {"type":"response.completed","response":{"status":"completed"}}\n\n';
    const { gate } = await open("codex", official, () => asStream(body));
    const result = await post(gate, "/v1/responses", { input: "检查", stream: true });
    expect(await result.text()).toBe(body);
  });

  it("上游出错或意外结束时仅输出静态错误，不误报完成，不重发", async () => {
    const start = 'event: message_start\ndata: {"type":"message_start"}\n\n';
    for (const tail of ["", "event: error\ndata: " + JSON.stringify({ type: "error", error: { message: official.key } }) + "\n\n"]) {
      const { gate, calls } = await open("claude", official, () => asStream(start + tail));
      const response = await post(gate, "/v1/messages", { messages, stream: true });
      const value = await response.text();
      expect(value).toContain("event: error");
      expect(value).not.toContain("message_stop");
      expect(value).not.toContain(official.key);
      expect(calls).toHaveLength(1);
    }
  });

  it("拒绝包含凭据的异常回显、重定向和成功响应中的错误对象", async () => {
    const replies = [
      () => new Response(custom.key, { status: 403, headers: { "x-error": custom.key } }),
      () => Response.redirect("https://elsewhere.test"),
      () => Response.json({ error: { message: custom.key } }),
      () => Response.json({ choices: [{ message: { content: custom.key } }] }),
      () => { throw new Error(custom.key); },
    ];
    for (const reply of replies) {
      const { gate, calls } = await open("dsh", custom, reply);
      const response = await post(gate, "/v1/chat/completions", { messages });
      expect(response.ok).toBe(false);
      expect(response.headers.has("x-error")).toBe(false);
      expect(response.headers.get("x-should-retry")).toBe("false");
      expect(await response.text()).not.toContain(custom.key);
      expect(calls).toHaveLength(1);
    }
  });

  it("不支持的协议不试探其它地址，拒绝危险地址和覆盖鉴权的自定义头", async () => {
    const { gate, calls } = await open("codex", { ...custom, protocol: "messages" });
    expect((await post(gate, "/v1/responses", { input: "检查" })).status).toBe(422);
    expect(calls).toHaveLength(0);
    const blocked: Partial<WorkModelTarget>[] = [
      { url: "https://example.test?query=secret" }, { url: "http://example.test" }, { url: "" },
      { headers: { Authorization: "forbidden" } }, { headers: { Host: "other" } }, { key: "" },
      { headers: { "X-OMB-Cloud-Signature": "forbidden" } },
    ];
    for (const change of blocked) {
      await expect(open("dsh", { ...custom, ...change })).rejects.toThrow();
    }
  });

  it("宿主可续期、撤销或停止，旧授权无法恢复", async () => {
    let active = true;
    const { gate } = await open("codex", { ...official, active: () => active });
    expect(gate.renew()).toBe(true);
    active = false;
    expect(gate.renew()).toBe(false);
    expect(gate.signal.aborted).toBe(true);
    active = true;
    expect(gate.renew()).toBe(false);
    await Promise.all([gate.close(), gate.close()]);
    const { gate: timed } = await open("dsh", official, undefined, { ttlMs: 20 });
    await once(timed.signal, "abort");
    expect(timed.renew()).toBe(false);
    const source = new AbortController();
    source.abort();
    await expect(open("dsh", { ...official, signal: source.signal })).rejects.toThrow();
  });

  it.each(["disconnect", "revoke", "turn"] as const)("请求期间停止工作会中断上游读取 %s", async event => {
    const turn = new AbortController();
    const source = new AbortController();
    const client = new AbortController();
    let cancelled = false;
    let pending: AbortSignal | undefined;
    const { gate, calls } = await open("claude", { ...official, signal: source.signal }, init => {
      pending = init.signal ?? undefined;
      return new Response(new ReadableStream({
        start(controller) {
          controller.enqueue(new TextEncoder().encode('event: message_start\ndata: {"type":"message_start"}\n\n'));
        },
        cancel() { cancelled = true; },
      }));
    }, { signal: turn.signal });
    const response = await post(gate, "/v1/messages", { messages, stream: true }, {}, client.signal);
    const aborted = once(pending!, "abort");
    if (event === "turn") turn.abort();
    else if (event === "revoke") source.abort();
    else client.abort();
    await aborted;
    await response.body?.cancel().catch(() => {});
    expect(cancelled).toBe(true);
    expect(gate.signal.aborted).toBe(event !== "disconnect");
    expect(calls).toHaveLength(1);
  });
});
