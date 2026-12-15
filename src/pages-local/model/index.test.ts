import { describe, expect, it, vi } from "vitest";
import { createPageModels, type PageChat, type PageModels } from "./index";
import { NETWORK, OFFICIAL, type PageStorage } from "./types";

const accountKey = "fixture-official-key";
const thirdPartyKey = "fixture-custom-key";
const model = "deepseek-flash";
const custom = { displayName: "示例渠道", url: "https://models.test/tenant/v1", key: thirdPartyKey };

const memory = () => {
  const entries = new Map<string, string>();
  return {
    getItem(name: string) { return entries.get(name) ?? null; },
    setItem(name: string, value: string) { entries.set(name, value); },
    removeItem(name: string) { entries.delete(name); },
    size: () => entries.size,
  } satisfies PageStorage & { size(): number };
};
const fixture = (fetcher: typeof fetch, storage = { session: memory(), local: memory() }) => {
  const changed = vi.fn();
  const models = createPageModels({ changed, fetcher, storage });
  return { models, changed, storage };
};
async function setup(models: PageModels, key = accountKey) {
  const reply = await models.dispatch("/api/config", "PATCH", { deepseek: { key } });
  expect(reply?.ok).toBe(true);
  return models.revision(OFFICIAL);
}
function task(options: Partial<PageChat> = {}): PageChat {
  return {
    selection: { instanceId: OFFICIAL, model }, history: [], text: "总结材料", system: "请使用中文",
    attachments: [], signal: new AbortController().signal, onText: vi.fn(), onThinking: vi.fn(),
    onUsage: vi.fn(), onSearch: vi.fn(), onSearchResult: vi.fn(), ...options,
  };
}
function events(parts: unknown[]) {
  const bytes = new TextEncoder().encode(parts.map(part =>
    "data: " + (typeof part === "string" ? part : JSON.stringify(part)) + "\r\n\r\n").join(""));
  return new Response(new ReadableStream({
    start(controller) {
      for (let i = 0; i < bytes.length; i += 5) controller.enqueue(bytes.slice(i, i + 5));
      controller.close();
    },
  }), { headers: { "content-type": "text/event-stream" } });
}
function officialEvents() {
  return events([
    { type: "message_start", message: { usage: { input_tokens: 8 } } },
    { type: "content_block_start", index: 0, content_block: { type: "thinking", thinking: "推演" } },
    { type: "content_block_stop", index: 0 },
    { type: "content_block_start", index: 1, content_block: { type: "server_tool_use", name: "deepseek_web_search", id: "s1", input: { action: "search", queries: ["示例"] } } },
    { type: "content_block_start", index: 2, content_block: { type: "web_search_tool_result", tool_use_id: "s1", content: [] } },
    { type: "content_block_start", index: 3, content_block: { type: "text" } },
    { type: "content_block_delta", index: 3, delta: { type: "text_delta", text: "你好" } },
    { type: "content_block_delta", index: 3, delta: { type: "citations_delta", citation: {
      type: "web_search_result_location", url: "https://example.org/doc", title: "来源",
    } } },
    { type: "content_block_stop", index: 3 },
    { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 3 } },
    { type: "message_stop" },
  ]);
}
function wav() {
  const value = new Uint8Array(46);
  const data = new DataView(value.buffer);
  for (const [position, label] of [[0, "RIFF"], [8, "WAVE"], [12, "fmt "], [36, "data"]] as const) {
    value.set(new TextEncoder().encode(label), position);
  }
  data.setUint32(4, 38, true);
  data.setUint32(16, 16, true);
  data.setUint16(20, 1, true);
  data.setUint16(22, 1, true);
  data.setUint32(24, 16000, true);
  data.setUint16(34, 16, true);
  data.setUint32(40, 2, true);
  return value;
}

describe("纯网页的模型设置和凭据生命周期", () => {
  it("默认仅保存于当前标签页，主动开启和关闭长期保存时迁移唯一一份设置", async () => {
    const { models, storage, changed } = fixture(vi.fn());
    const before = await setup(models);
    expect(before).toBeTruthy();
    expect(storage.local.size()).toBe(0);
    expect(storage.session.size()).toBe(1);
    expect(models.secret("资料" + accountKey)).toBe(true);
    expect(JSON.stringify([models.instances(), models.config(), models.selection(), changed.mock.calls])).not.toContain(accountKey);
    const refreshed = fixture(vi.fn(), storage).models;
    expect(refreshed.config().deepseek?.configured).toBe(true);
    expect(refreshed.revision(OFFICIAL)).not.toBe(before);
    const other = { session: memory(), local: storage.local };
    expect(fixture(vi.fn(), other).models.config().deepseek?.configured).toBe(false);
    const remember = (value: boolean) => models.dispatch("/api/deepseek/remember", "PATCH", { remember: value });
    expect((await remember(true))?.ok).toBe(true);
    expect(models.revision(OFFICIAL)).toBe(before);
    expect(storage.session.size()).toBe(0);
    expect(storage.local.size()).toBe(1);
    expect(fixture(vi.fn(), other).models.config().deepseek?.configured).toBe(true);
    await remember(false);
    expect(storage.local.size()).toBe(0);
    expect(storage.session.size()).toBe(1);
    await setup(models, "");
    expect(models.secret(accountKey)).toBe(false);
    expect(models.revision(OFFICIAL)).toBeUndefined();
    expect(fixture(vi.fn(), storage).models.config().deepseek?.configured).toBe(false);
  });

  it("浏览器拒绝长期存储时保留原会话，不误报记住", async () => {
    const { models } = fixture(vi.fn(), { session: memory(), local: { ...memory(), setItem() { throw new Error("配额不足"); } } });
    await setup(models);
    expect((await models.dispatch("/api/deepseek/remember", "PATCH", { remember: true }))?.status).toBe(409);
    expect(await (await models.dispatch("/api/deepseek/remember", "GET"))?.json()).toEqual({ remember: false });
    expect(models.config().deepseek?.configured).toBe(true);
  });

  it("读取真实能力字段，校验框不会持久化未确认的密钥", async () => {
    const { models, storage } = fixture(async () => Response.json({ data: [
      { id: "other", name: "其他" }, { id: model, name: "模型", effort: { supported_levels: ["max", "low"] } },
    ] }));
    const test = await models.dispatch("/api/keys/test", "POST", { provider: "deepseek", key: accountKey });
    expect(await test?.json()).toEqual({ ok: true, models: ["other", model] });
    expect(storage.session.size()).toBe(0);
    const selection = { instanceId: OFFICIAL, model: "other" };
    await models.dispatch("/api/config", "PATCH", { deepseek: { key: accountKey }, defaultModelSelection: selection });
    expect(models.selection()).toEqual(selection);
    expect(models.instances()[0].models.options[1].effortLevels).toEqual(["none", "max", "low"]);
    await expect(models.chat(task({ selection: { instanceId: OFFICIAL, model, effort: "high" } }))).rejects.toThrow("思考强度");
  });

  it("并发余额合并，同一密钥不变更版本，过期查询不回写，不受朗读设置影响", async () => {
    let ready!: (value: Response) => void;
    const pending = new Promise<Response>(resolve => { ready = resolve; });
    const fetcher = vi.fn(async () => (await pending).clone());
    const { models } = fixture(fetcher);
    const before = await setup(models);
    expect(await setup(models)).toBe(before);
    const balance = () => models.dispatch("/api/deepseek/balance", "GET");
    const first = balance();
    const second = balance();
    expect(fetcher).toHaveBeenCalledTimes(1);
    const next = await setup(models, "new-account-fixture");
    expect(next).not.toBe(before);
    ready(Response.json({ is_available: true, balance_infos: [{ currency: "CNY", total_balance: "7.777" }] }));
    expect((await first)?.status).toBe(409);
    expect((await second)?.status).toBe(409);
    await models.dispatch("/api/config", "PUT", { tts: { voice: "tide", playbackRate: 1.25 } });
    expect(await (await balance())?.json()).toMatchObject({ revision: next, accounts: [{ currency: "CNY", total: "7.777" }] });
  });

  it("切换宿主后所有在途请求失效，不能继续发起请求", async () => {
    let active: AbortSignal | null | undefined;
    const { models } = fixture(async (_url, init) => {
      active = init?.signal;
      return new Promise<Response>((_resolve, reject) => active?.addEventListener("abort", () => reject(new Error())));
    });
    await setup(models);
    const reply = models.chat(task());
    models.clear();
    expect(active?.aborted).toBe(true);
    await expect(reply).rejects.toMatchObject({ name: "AbortError" });
    await expect(models.dispatch("/api/instances", "GET")).rejects.toMatchObject({ name: "AbortError" });
    expect(models.secret(accountKey)).toBe(false);
  });
});

describe("纯网页的官方消息、附件和语音", () => {
  it("按消息协议串起上传、思考、搜索、引用、用量及临时文件清理", async () => {
    const outbound: Array<{ url: string; request: RequestInit }> = [];
    const { models } = fixture(async (url, request = {}) => {
      outbound.push({ url: String(url), request });
      if (request.method === "DELETE") return Response.json({ id: "asset_1", type: "file_deleted" });
      if (String(url).endsWith("/files")) return Response.json({ id: "asset_1", type: "file" });
      return officialEvents();
    });
    await setup(models);
    const file = { name: "资料.txt", mime: "text/plain", blob: new Blob(["示例"]) };
    const input = task({
      selection: { instanceId: OFFICIAL, model, effort: "high", webSearch: true },
      history: [{ role: "user", text: "前言", attachments: [file] }, { role: "assistant", text: "答复[2](https://example.org/)" }],
      text: '总结材料<attached-file path="sensitive/file" />', attachments: [file],
    });
    expect(await models.chat(input)).toEqual({ thinking: "推演", text: "你好[1](https://example.org/doc)" });
    expect(input.onSearch).toHaveBeenCalledWith(expect.objectContaining({ id: "s1", name: "deepseek_web_search" }));
    expect(input.onSearchResult).toHaveBeenCalledWith({ id: "s1", ok: true });
    expect(input.onUsage).toHaveBeenCalledWith({ inputTokens: 8, outputTokens: 3 });
    expect(outbound.map(row => row.url)).toEqual(["files", "messages", "files/asset_1"].map(s => "https://api.deepseek.com/anthropic/v1/" + s));
    expect((outbound[0].request.body as FormData).get("expires_after[seconds]")).toBe("3600");
    for (const { request } of outbound) {
      expect(request).toMatchObject({ redirect: "error", credentials: "omit", cache: "no-store", referrerPolicy: "no-referrer" });
      expect(new Headers(request.headers).get("x-api-key")).toBe(accountKey);
    }
    const payload = JSON.parse(String(outbound[1].request.body));
    expect(payload).toMatchObject({ stream: true, thinking: { type: "enabled" }, output_config: { effort: "high" } });
    expect(payload.tools.map((tool: { name: string }) => tool.name)).toContain("deepseek_web_search");
    expect(payload.messages).toEqual([
      { role: "user", content: "前言" }, { role: "assistant", content: "答复" },
      { role: "user", content: [{ type: "document", source: { type: "file", file_id: "asset_1" } }, { type: "text", text: "总结材料" }] },
    ]);
  });

  it("关闭助手工具权限后不向官方请求添加工具，中途断流不会当成完成", async () => {
    let body = "";
    const { models } = fixture(async (_url, init) => {
      body = String(init?.body);
      return events([{ type: "message_start" }]);
    });
    await setup(models);
    await expect(models.chat(task({
      selection: { instanceId: OFFICIAL, model, webSearch: true }, toolScope: { deny: ["native:*"] },
    }))).rejects.toThrow("连接中断");
    expect(JSON.parse(body).tools).toEqual([]);
  });

  it("只在整批附件有效时上传，识别时需核对当前账户版本", async () => {
    const fetcher = vi.fn(async () => Response.json({ pages: [{ index: 0, text: "内容", finish_reason: "stop" }] }));
    const { models } = fixture(fetcher);
    const version = await setup(models);
    await expect(models.chat(task({ attachments: [
      { name: "可读.txt", mime: "text/plain", blob: new Blob(["一"]) },
      { name: "不支持.exe", mime: "binary", blob: new Blob(["二"]) },
    ] }))).rejects.toThrow("格式");
    const ocr = (id: string) => models.dispatch("/api/deepseek/ocr", "POST", new Uint8Array([1]), undefined,
      new Headers({ "x-omb-deepseek-revision": id, "x-omb-ocr-format": "png", "content-type": "application/octet-stream" }));
    expect((await ocr("expired"))?.status).toBe(409);
    expect(fetcher).not.toHaveBeenCalled();
    expect(await (await ocr(version!))?.json()).toEqual({ text: "内容", truncated: false, revision: version });
  });

  it("朗读和识别沿用官方账号，遵循音色设置并拒绝损坏的录音", async () => {
    const calls: Array<{ url: string; init: RequestInit }> = [];
    const { models } = fixture(async (url, init = {}) => {
      calls.push({ url: String(url), init });
      if (String(url).endsWith("/asr")) return Response.json({ text: "语音识别" });
      return new Response(wav(), { headers: { "content-type": "audio/wav" } });
    });
    await setup(models);
    await models.dispatch("/api/config", "PATCH", { tts: { voice: "tide" } });
    const content = await (await models.dispatch("/api/tts/prepare", "POST", { text: "朗读" + accountKey }))?.json();
    expect(content.ready).toBe(true);
    expect(JSON.stringify(content.utterances)).not.toContain(accountKey);
    expect((await models.dispatch("/api/tts/transcribe?listen=deepseek", "POST", new Uint8Array([1])))?.status).toBe(400);
    const audio = await models.dispatch("/api/tts/speak", "POST", { text: "示例" });
    expect(new Uint8Array((await audio!.arrayBuffer()))).toEqual(wav());
    expect(await (await models.dispatch("/api/tts/transcribe?listen=deepseek", "POST", wav()))?.json()).toEqual({ text: "语音识别" });
    expect(calls.map(c => c.url)).toEqual(["https://api.deepseek.com/v1/tools/tts", "https://api.deepseek.com/v1/tools/asr"]);
    expect(JSON.parse(String(calls[0].init.body))).toMatchObject({ voice_id: "tide", format: "wav" });
    for (const call of calls) expect(new Headers(call.init.headers).get("authorization")).toBe("Bearer " + accountKey);
  });

  it("跨域只公开压缩后的传输长度时按实际音频字节验证", async () => {
    const { models } = fixture(async () => {
      const response = new Response(wav(), { headers: { "content-type": "audio/wav", "content-length": "35" } });
      return Object.defineProperty(response, "type", { value: "cors" });
    });
    await setup(models);
    const audio = await models.dispatch("/api/tts/speak", "POST", { text: "朗读" });
    expect(new Uint8Array(await audio!.arrayBuffer())).toEqual(wav());
  });
});

describe("自定义模型的纯网页接入", () => {
  it("按厂商拉取模型，选择后只发送用户可见内容和该厂商自己的认证", async () => {
    const sent: Array<{ url: string; init: RequestInit }> = [];
    const { models } = fixture(async (url, init = {}) => {
      sent.push({ url: String(url), init });
      if (String(url).endsWith("/models")) {
        return Response.json({ data: [{ id: "owner/web-model", name: "中文" }, { id: "owner/web-model" }, { id: thirdPartyKey }] });
      }
      const delta = (content: string) => ({ choices: [{ delta: { content } }] });
      return events([
        { choices: [{ delta: { reasoning_content: "思路" } }] }, delta("文本 fixture-"), delta("custom-key"),
        { choices: [], usage: { prompt_tokens: 5, completion_tokens: 4 } }, "[DONE]",
      ]);
    });
    await setup(models);
    const preview = await models.dispatch("/api/keys/test", "POST", { ...custom, provider: "openaiCompat" });
    expect(await preview?.json()).toMatchObject({ ok: true, models: ["owner/web-model"] });
    const saved = await models.dispatch("/api/instances/openai-compat", "POST", custom);
    expect(saved?.ok).toBe(true);
    const instance = models.instances()[1];
    expect(instance.models.options).toEqual([{ id: "owner/web-model", label: "中文" }]);
    expect(JSON.stringify(instance)).not.toContain(thirdPartyKey);
    const selected = { instanceId: instance.instanceId, model: "owner/web-model" };
    const input = task({ selection: { ...selected, webSearch: true, effort: "high" },
      history: [{ role: "assistant", text: "前文" }] });
    const reply = await models.chat(input);
    expect(reply).toEqual({ text: "文本 〔已隐藏密钥〕", thinking: "思路" });
    expect(input.onUsage).toHaveBeenCalledWith({ inputTokens: 5, outputTokens: 4 });
    expect(sent.map(item => item.url)).toEqual([custom.url + "/models", custom.url + "/models", custom.url + "/chat/completions"]);
    for (const item of sent) {
      expect(item.init).toMatchObject({ redirect: "error", credentials: "omit", referrerPolicy: "no-referrer" });
      expect(JSON.stringify(item)).not.toContain(accountKey);
      expect(new Headers(item.init.headers).get("authorization")).toBe("Bearer " + thirdPartyKey);
    }
    expect(JSON.parse(String(sent[2].init.body))).toEqual({ model: selected.model, stream: true, messages: [
      { role: "system", content: "请使用中文" }, { role: "assistant", content: "前文" }, { role: "user", content: "总结材料" },
    ] });
    await expect(models.chat(task({ selection: selected, text: "误粘贴 " + accountKey }))).rejects.toThrow("密钥");
    expect(sent).toHaveLength(3);
  });

  it("不透传跨域错误正文，允许手动指定模型，地址或密钥变化时使旧队列失效", async () => {
    const fetcher = vi.fn(async (): Promise<Response> => { throw new TypeError("连接失败 " + thirdPartyKey); });
    const { models } = fixture(fetcher);
    const official = await setup(models);
    const saved = await models.dispatch("/api/instances/openai-compat", "POST", custom);
    expect(await saved?.json()).toMatchObject({ warning: NETWORK });
    const id = models.instances()[1].instanceId;
    const old = models.revision(id);
    const route = "/api/instances/" + id;
    const updated = await models.dispatch(route, "PATCH", { models: ["另一个模型"] });
    expect(updated?.ok).toBe(true);
    expect(models.instances()[1].models.default).toBe("另一个模型");
    expect(fetcher).toHaveBeenCalledTimes(1);
    const version = models.revision(id);
    expect(version).not.toBe(old);
    expect((await models.dispatch(route, "PATCH", { url: "https://models.test/other/v1" }))?.status).toBe(400);
    expect(models.revision(id)).toBe(version);
    await expect(models.chat(task({ selection: { instanceId: id, model: "另一个模型" } }))).rejects.toThrow(NETWORK);
    expect((await models.dispatch(route, "PATCH", { apiKey: "fixture-next-key" }))?.ok).toBe(true);
    expect(models.revision(id)).not.toBe(version);
    expect(models.revision(OFFICIAL)).toBe(official);
    await models.dispatch(route, "DELETE");
    expect(models.revision(id)).toBeUndefined();
    expect(models.instances()).toHaveLength(1);
  });

  it("相同官方密钥、带密钥地址和不安全协议不会发出任何探测", async () => {
    const fetcher = vi.fn();
    const { models } = fixture(fetcher);
    await setup(models);
    for (const change of [{ key: accountKey }, { url: custom.url + "/" + accountKey },
      { url: "http://models.test/" }, { url: "https://admin:pass@models.test/" },
      { url: custom.url + "?token=other" }]) {
      const result = await models.dispatch("/api/keys/test", "POST", { ...custom, provider: "openaiCompat", ...change });
      expect(result?.ok).toBe(false);
      expect(await result?.text()).not.toContain(accountKey);
    }
    expect(fetcher).not.toHaveBeenCalled();
    expect(models.instances()).toHaveLength(1);
  });

  it("只选择模型不会改变已发出的请求，替换密钥会终止旧请求", async () => {
    let signal: AbortSignal | null | undefined;
    let started!: () => void;
    const ready = new Promise<void>(resolve => { started = resolve; });
    const { models } = fixture(async (_url, init) => {
      signal = init?.signal;
      started();
      return new Promise<Response>((_resolve, reject) => signal?.addEventListener("abort", () => reject(new Error())));
    });
    await setup(models);
    await models.dispatch("/api/instances/openai-compat", "POST", { ...custom, models: ["selected"] });
    const id = models.instances()[1].instanceId;
    const pending = models.chat(task({ selection: { instanceId: id, model: "selected" } }));
    await ready;
    await models.dispatch("/api/config", "PATCH", { defaultModelSelection: { instanceId: OFFICIAL, model } });
    expect(signal?.aborted).toBe(false);
    await models.dispatch("/api/instances/" + id, "PATCH", { apiKey: "replacement" });
    expect(signal?.aborted).toBe(true);
    await expect(pending).rejects.toMatchObject({ status: 409, code: "changed" });
  });
});
