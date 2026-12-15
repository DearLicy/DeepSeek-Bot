import { afterEach, describe, expect, it, vi } from "vitest";
import { engineLaunches, instanceConfigs, persistableInstanceConfigs, type AppConfig } from "../config.ts";
import { compatibleCredential } from "../compatible-credential.ts";
import { recordEvents } from "../testing/events.ts";
import { OpenAICompatDriver } from "./openai-compat.ts";

const base = "https://gateway.example.test/team-a/v1";
const secret = "fixture-private-token";
const instance = (settings: Record<string, unknown>, environment: Record<string, string> = {}) =>
  OpenAICompatDriver.create({
    instanceId: "openai-compat-fixture", displayName: "自定义厂商", enabled: true, environment,
    config: OpenAICompatDriver.decodeConfig({ url: base, ...settings }),
  });

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe("自定义模型与凭据隔离", () => {
  it.each(["OMB_DEEPSEEK_API_KEY", "DEEPSEEK_API_KEY", "omb_deepseek_api_key", "OMB_CLOUD_AI_TOKEN",
    "OMB_OPENAI_API_KEY", "OMB_OPENROUTER_API_KEY", "OMB_INSTALLATION_CREDENTIAL", "OPENAI_API_KEY", "constructor", "prototype", "__proto__"])(
    "禁止通过 %s 借用凭据，目录和对话均不发出", async (name) => {
      const request = vi.fn();
      vi.stubGlobal("fetch", request);
      if (name !== "constructor") vi.stubEnv(name, secret);
      const bot = await instance({ apiKeyEnv: name }, { [name]: secret, OPENAI_COMPAT_API_KEY: secret });
      try {
        expect((await bot.snapshot()).state).toBe("unavailable");
        await bot.refreshModels?.();
        await expect(bot.generateText!("测试")).rejects.toThrow();
        await expect(bot.adapter.sendTurn({ threadId: "isolated", text: "测试" })).rejects.toThrow();
        expect(request).not.toHaveBeenCalled();
      } finally { await bot.dispose(); }
    });

  it("显式复制官方密钥也不得发送至第三方或官方仿冒域名", async () => {
    vi.stubEnv("OMB_DEEPSEEK_API_KEY", secret);
    const request = vi.fn();
    vi.stubGlobal("fetch", request);
    for (const url of [base, "https://api.deepseek.com.example.test/v1", "http://api.deepseek.com/v1"]) {
      const bot = await instance({ url, key: secret });
      try { expect((await bot.snapshot()).state).toBe("unavailable"); }
      finally { await bot.dispose(); }
    }
    expect(request).not.toHaveBeenCalled();
    expect(compatibleCredential({ url: "https://api.deepseek.com/v1/", apiKeyEnv: "CUSTOM", key: secret }, {}, "provider")).toBe(secret);
  });

  it("旧配置读取时拦截重复官方密钥，其他实例和原始持久化配置保持不变", () => {
    const config: AppConfig = {
      deepseek: { key: secret },
      openaiCompat: { url: base, key: secret },
      instances: {
        shared: { driver: "openai-compat" },
        manual: { driver: "openai-compat", config: { url: base, key: secret } },
        named: { driver: "openai-compat", environment: { CUSTOM_API_KEY: secret }, config: { url: base, apiKeyEnv: "CUSTOM_API_KEY" } },
        headers: { driver: "openai-compat", config: { url: base, key: "fixture-custom", customHeaders: { enabled: true, headers: { "X-Token": "Bearer " + secret } } } },
        headerList: { driver: "openai-compat", config: { url: base, key: "fixture-custom", customHeaders: { enabled: true, headers: [{ name: "X-Token", value: secret }] } } },
        private: { driver: "openai-compat", config: { url: base, key: "fixture-custom" } },
      },
    };
    const before = structuredClone(config);
    const runtime = instanceConfigs(config);
    for (const id of ["shared", "manual", "named", "headers", "headerList"]) {
      expect(JSON.stringify(runtime[id])).not.toContain(secret);
      expect(() => OpenAICompatDriver.decodeConfig(runtime[id]!.config)).toThrow("DeepSeek 官方密钥");
    }
    expect(runtime.private!.config).toEqual(config.instances!.private!.config);
    expect(persistableInstanceConfigs(config)).toEqual(before.instances);
    expect(config).toEqual(before);
    const borrowed = { driver: "openai-compat", config: { url: base, apiKeyEnv: "OMB_DEEPSEEK_API_KEY" } };
    expect(JSON.stringify(engineLaunches({ borrowed }, { OMB_DEEPSEEK_API_KEY: secret }))).not.toContain(secret);
  });

  it("默认密钥只在完整地址相同时继承，命名变量从实例单独提供", () => {
    vi.stubEnv("OMB_DESKTOP_PARENT", undefined);
    vi.stubEnv("OPENAI_COMPAT_URL", base);
    vi.stubEnv("OPENAI_COMPAT_API_KEY", secret);
    vi.stubEnv("MY_SERVER_KEY", secret);
    const cfg = { url: base + "/", apiKeyEnv: "OPENAI_COMPAT_API_KEY" };
    expect(compatibleCredential(cfg, {}, "provider")).toBe(secret);
    const other = { ...cfg, url: base.replace("team-a", "team-b") };
    expect(compatibleCredential(other, {}, "provider")).toBe("");
    expect(compatibleCredential(other, { OPENAI_COMPAT_URL: base, OPENAI_COMPAT_API_KEY: secret }, "provider")).toBe("");
    const named = { ...other, apiKeyEnv: "MY_SERVER_KEY" };
    expect(compatibleCredential(named, {}, "provider")).toBe("");
    expect(compatibleCredential(named, { MY_SERVER_KEY: "independent-key" }, "provider")).toBe("independent-key");
  });

  it("只向原地址拉取一次模型，保留目录顺序和上下文，过滤凭据回显及重复项", async () => {
    const request = vi.fn(async () => Response.json({ models: [
      { id: "vendor/model-a", name: "模型甲", context_length: 32768 },
      "vendor/model-a", { id: secret }, { id: "vendor/model-b", name: secret },
      { id: "bad\nmodel" }, null, { id: 42 },
    ] }));
    vi.stubGlobal("fetch", request);
    const bot = await instance({ key: secret });
    try {
      await bot.refreshModels?.();
      expect(request).toHaveBeenCalledExactlyOnceWith(base + "/models", expect.objectContaining({
        headers: { authorization: "Bearer " + secret }, redirect: "error", credentials: "omit", cache: "no-store",
      }));
      expect(bot.models).toMatchObject({ default: "vendor/model-a", options: [
        { id: "vendor/model-a", label: "模型甲", contextWindow: 32768 }, { id: "vendor/model-b", label: "vendor/model-b" },
      ] });
      expect(JSON.stringify(bot.models)).not.toContain(secret);
    } finally { await bot.dispose(); }
  });

  it("手输模型不触发目录或聊天请求，手输列表禁止密钥回显", async () => {
    const request = vi.fn();
    vi.stubGlobal("fetch", request);
    const bot = await instance({ key: secret, managedModels: [" private-a ", "private-a", "private-b"] });
    try {
      await bot.refreshModels?.();
      expect(bot.models.options.map((model) => model.id)).toEqual(["private-a", "private-b"]);
      expect(request).not.toHaveBeenCalled();
      expect(() => OpenAICompatDriver.decodeConfig({ key: secret, managedModels: [secret] })).toThrow();
    } finally { await bot.dispose(); }
  });

  it("目录不支持工具时不传工具，发送过程中换源不会改变本轮地址和密钥", async () => {
    const outgoing: Array<{ url: string; authorization: string | null; body: Record<string, unknown> }> = [];
    vi.stubGlobal("fetch", vi.fn(async (url: string | URL, init?: RequestInit) => {
      if (String(url).endsWith("/models")) return Response.json({ data: [{ id: "vendor/text", supported_parameters: ["temperature"] }] });
      outgoing.push({ url: String(url), authorization: new Headers(init?.headers).get("authorization"), body: JSON.parse(String(init?.body)) });
      return Response.json({ choices: [{ message: { role: "assistant", content: "已完成" }, finish_reason: "stop" }] });
    }));
    const bot = await instance({ key: secret });
    const recorder = recordEvents(bot.adapter);
    try {
      await bot.adapter.sendTurn({ threadId: "pinned", text: "测试", model: "vendor/text" });
      vi.stubEnv("OPENAI_COMPAT_URL", "https://other.example.test/v1");
      vi.stubEnv("OPENAI_COMPAT_API_KEY", "other-secret");
      expect(await recorder.until((event) => event.type === "turn.completed")).toMatchObject({ ok: true });
      expect(outgoing).toHaveLength(1);
      expect(outgoing[0]).toMatchObject({ url: base + "/chat/completions", authorization: "Bearer " + secret, body: { model: "vendor/text" } });
      expect(outgoing[0]!.body).not.toHaveProperty("tools");
    } finally { recorder.stop(); await bot.dispose(); }
  });

  it("拒绝聊天重定向，单次请求后结束，不转发原正文", async () => {
    const request = vi.fn(async () => new Response(null, { status: 307, headers: { location: "https://other.example.test/v1" } }));
    vi.stubGlobal("fetch", request);
    const bot = await instance({ key: secret, managedModels: ["manual"] });
    const recorder = recordEvents(bot.adapter);
    try {
      await bot.adapter.sendTurn({ threadId: "no-redirect", text: "测试" });
      expect(await recorder.until((event) => event.type === "turn.completed")).toMatchObject({ ok: false });
      expect(request).toHaveBeenCalledExactlyOnceWith(base + "/chat/completions", expect.objectContaining({ redirect: "manual", method: "POST" }));
    } finally { recorder.stop(); await bot.dispose(); }
  });

  it("辅助生成时在截断错误之前脱敏，禁止供应商回显密钥或自定义令牌", async () => {
    const extra = "fixture-header-private";
    const request = vi.fn(async () => Response.json({ error: { message: extra + "x".repeat(470) + secret } }, { status: 400 }));
    vi.stubGlobal("fetch", request);
    const bot = await instance({ key: secret, managedModels: ["manual"],
      customHeaders: { enabled: true, headers: [{ name: "X-Gateway-Token", secret: true, value: extra }] } });
    try {
      const error = await bot.generateText!("测试").catch((reason: Error) => reason);
      expect(error).toBeInstanceOf(Error);
      expect(String(error)).toContain("[redacted]");
      expect(String(error)).not.toMatch(/fixture-private|fixture-header/);
      expect(request).toHaveBeenCalledTimes(1);
    } finally { await bot.dispose(); }
  });
});
