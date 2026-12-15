import { expect, it } from "vitest";
import { modelChannels, modelRouteAllowed } from "./model-fleet.ts";
import { persistableInstanceConfigs, type AppConfig } from "../config.ts";

it("新安装只注册官方与自定义聊天，工作引擎不扫描外部命令或添加登录", () => {
  const profile = modelChannels({});
  expect(Object.keys(profile).sort()).toEqual(["deepseekOfficial", "openaiCompat"]);
  const has = (id: string) => Object.hasOwn(profile, id);
  const allowed = (path: string, method = "POST") => modelRouteAllowed("/api/" + path, method, has);
  for (const route of ["instances/codex/install", "instances/claude-accounts", "instances/claude-endpoint",
    "instances/chatgpt-accounts", "instances/claude/auth/start", "instances/deepseekOfficial/auth/start",
    "instances/grok", "instances/other/refresh-models", "cli-test"]) expect(allowed(route)).toBe(false);
  expect(allowed("cli-candidates", "GET")).toBe(false);
  for (const route of ["instances/openai-compat", "instances/deepseekOfficial/check", "instances/openaiCompat/refresh-models",
    "work/engines/codex/install", "work/engines/claude/install", "work/engines/dsh/install"]) expect(allowed(route)).toBe(true);
});

it("恢复自定义渠道和旧版显式绑定，保留原有配置且不会激活无关引擎", () => {
  const cfg: AppConfig = { instances: {
    local: { driver: "openai-compat", config: { url: "https://example.test/v1" } },
    old: { driver: "deepseekAgent", config: { cli: "/example/old-dsh" } },
    hidden: { driver: "grokAgent", config: { cli: "/example/unused" } },
  } };
  const before = structuredClone(cfg);
  const selected = modelChannels(cfg);
  expect(selected.deepseekOfficial.driver).toBe("deepseekOfficial");
  expect(selected.local.driver).toBe("openai-compat");
  expect(selected.old.driver).toBe("deepseekAgent");
  expect(selected.hidden).toBeUndefined();
  expect(cfg).toEqual(before);
  expect(persistableInstanceConfigs(cfg).hidden).toMatchObject(before.instances!.hidden);
});
