import { randomUUID } from "node:crypto";
import { mkdtempSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ensureDirs, NATIVE_DIR } from "../config.ts";
import type { ProviderInstance } from "../contracts.ts";
import { ClaudeDriver } from "../drivers/claude.ts";
import { CodexDriver } from "../drivers/codex.ts";
import { flushNativeLog } from "../drivers/native.ts";
import { removeTempDir } from "../testing/cleanup.ts";
import { recordEvents } from "../testing/events.ts";
import { createWorkCli, type WorkCliOptions } from "./cli.ts";

let root: string;
const active: ProviderInstance[] = [];
const personal = "synthetic-personal-login";
const origin = "http://127.0.0.1:41234";
const botId = "bot", threadId = randomUUID(), model = "deepseek-v4-flash";
const turn = () => ({ botId, threadId, model, text: "检查这个目录。", cwd: join(root, "工作目录") });

beforeEach(() => {
  ensureDirs();
  root = realpathSync.native(mkdtempSync(join(tmpdir(), "bot cli ")));
  mkdirSync(turn().cwd);
  for (const name of ["DEEPSEEK_API_KEY", "OPENAI_API_KEY", "OPENMAUSBOT_CODEX_API_KEY", "ANTHROPIC_API_KEY",
    "ANTHROPIC_AUTH_TOKEN", "CLAUDE_CODE_OAUTH_TOKEN", "GITHUB_TOKEN", "CODEX_HOME", "CODEX_SQLITE_HOME", "CLAUDE_CONFIG_DIR"]) {
    vi.stubEnv(name, personal);
  }
  vi.stubEnv("OMB_CLAUDE_INHERIT_USER_CONFIG", "1");
});
afterEach(async () => {
  vi.unstubAllEnvs();
  await Promise.all(active.splice(0).map(instance => instance.dispose()));
  await removeTempDir(root);
});

function fixture(engine: WorkCliOptions["engine"], resume = false): WorkCliOptions {
  const cli = join(root, engine + (resume ? "-resume" : "") + ".mjs"), dump = cli + ".json";
  const fake = new URL(engine === "codex" ? "../testing/fake-codex-app-server.ts" : "../testing/fake-claude-cli.ts", import.meta.url);
  const vars = engine === "codex"
    ? { FAKE_CODEX_DUMP: dump, FAKE_CODEX_MODE: resume ? "resume" : "approval" }
    : { FAKE_CLAUDE_DUMP: dump, FAKE_CLAUDE_PERMISSION_ASKS: resume ? "[]" : JSON.stringify([{ tool_name: "Bash", input: { command: "pwd" } }]) };
  // 夹具自己设置控制项。生产启动路径不允许从父进程传入调试环境变量。
  writeFileSync(cli, [
    "#!/usr/bin/env node",
    "Object.assign(process.env, " + JSON.stringify(vars) + ");",
    'if (process.env.ANTHROPIC_API_KEY) process.env.FAKE_CLAUDE_REPLIES = JSON.stringify(["令牌 " + process.env.ANTHROPIC_API_KEY]);',
    "await import(" + JSON.stringify(fake.href) + ");",
  ].join("\n"), { mode: 0o700 });
  return {
    engine, cli, cliArgs: [], nodeBin: process.execPath, home: join(root, engine), workspace: turn().cwd,
    botId, threadId, model, modelBaseUrl: origin + (engine === "codex" ? "/v1" : ""),
    modelToken: (resume ? "b" : "a").repeat(43), contextWindow: 128000,
  };
}

async function open(options: WorkCliOptions) {
  const instance = await createWorkCli(options);
  active.push(instance);
  return instance;
}

interface Dump {
  argv: string[];
  env: Record<string, string>;
  calls: { method: string; params: { threadId?: string; model?: string } }[];
}

it("持久化配置不能切换受管运行模式", () => {
  expect(CodexDriver.decodeConfig({ workEnvironment: true }).workEnvironment).toBeUndefined();
  expect(ClaudeDriver.decodeConfig({ workEnvironment: true }).workEnvironment).toBeUndefined();
});

describe.each(["codex", "claude"] as const)("%s 工作会话", engine => {
  it("拒绝外部地址、注入命令、长期密钥及身份不符的任务", async () => {
    const options = fixture(engine);
    for (const modelBaseUrl of ["https://api.example.test/v1", "http://127.0.0.1:1@other.test/v1", origin + "/v1?u=1", origin + "/other"]) {
      await expect(createWorkCli({ ...options, modelBaseUrl })).rejects.toThrow("临时授权");
    }
    await expect(createWorkCli({ ...options, cli: "codex" })).rejects.toThrow("引擎文件");
    await expect(createWorkCli({ ...options, cliArgs: ["--version"] })).rejects.toThrow("会话信息");
    await expect(createWorkCli({ ...options, modelToken: personal })).rejects.toThrow("临时授权");
    const instance = await open(options);
    expect(instance.startAuthentication).toBeUndefined();
    expect(instance.generateMemoryText).toBeUndefined();
    expect(instance.adapter.prestart).toBeUndefined();
    for (const changed of [{ botId: "other" }, { threadId: "other" }, { model: "other" }, { cwd: root }]) {
      await expect(instance.adapter.sendTurn({ ...turn(), ...changed })).rejects.toThrow("不匹配");
    }
    if (engine === "codex") {
      const server = { command: "node", args: [], env: { CODEX_HOME: root } };
      await expect(instance.adapter.sendTurn({ ...turn(), integrations: { custom: { probe: server } } })).rejects.toThrow("自定义工具");
    }
    await instance.dispose();
    await expect(instance.adapter.sendTurn(turn())).rejects.toThrow("已使用或结束");
  });

  it("使用独立目录和逐轮令牌，沿用原版审批、工具、用量及原生会话", async () => {
    let cursor: string | null = null;
    for (const resume of [false, true]) {
      const options = fixture(engine, resume);
      const instance = await open(options);
      const recorder = recordEvents(instance.adapter);
      expect(instance.models.options.map(option => option.id)).toEqual([model]);
      await instance.adapter.sendTurn({ ...turn(), resumeCursor: cursor ?? undefined });
      if (!resume) {
        const request = await recorder.until(event => event.type === "request.opened");
        expect(request.requestId).toBeTruthy();
        await instance.adapter.respondToRequest(threadId, request.requestId!, { behavior: "allow" });
      }
      const done = await recorder.until(event => event.type === "turn.completed");
      expect(done).toMatchObject({ ok: true, usage: { input: expect.any(Number), output: expect.any(Number) } });
      const session = recorder.events.find(event => event.type === "session.started");
      expect(session?.sessionId).toBeTruthy();
      if (resume) expect(session?.sessionId).toBe(cursor);
      cursor = session?.sessionId ?? null;
      expect(JSON.stringify(recorder.events)).not.toContain(options.modelToken);
      flushNativeLog(threadId);
      expect(readFileSync(join(NATIVE_DIR, threadId + ".ndjson"), "utf8")).not.toContain(options.modelToken);
      const { argv, env, calls } = JSON.parse(readFileSync(options.cli + ".json", "utf8")) as Dump;
      expect(JSON.stringify(argv)).not.toContain(options.modelToken);
      expect(JSON.stringify(env)).not.toContain(personal);
      expect(env.HOME).toBe(options.home);
      expect(env.PATH.split(delimiter)[0]).toBe(dirname(realpathSync.native(options.nodeBin)));
      if (engine === "codex") {
        expect(env.CODEX_HOME).toBe(join(options.home, ".codex"));
        expect(env.OPENMAUSBOT_CODEX_API_KEY).toBe(options.modelToken);
        expect(argv).toContain('model_providers.openmaus_endpoint.base_url="' + options.modelBaseUrl + '"');
        expect(argv).toContain("model_providers.openmaus_endpoint.supports_websockets=false");
        expect(argv).toContain('web_search="disabled"');
        expect(argv).toContain("features.image_generation=false");
        expect(calls.some(call => call.method === (resume ? "thread/resume" : "thread/start"))).toBe(true);
      } else {
        expect(env.CLAUDE_CONFIG_DIR).toBe(join(options.home, ".claude"));
        expect(env.ANTHROPIC_BASE_URL).toBe(origin);
        expect(env.ANTHROPIC_API_KEY).toBe(options.modelToken);
        for (const name of ["ANTHROPIC_MODEL", "ANTHROPIC_DEFAULT_OPUS_MODEL", "ANTHROPIC_DEFAULT_SONNET_MODEL",
          "ANTHROPIC_DEFAULT_HAIKU_MODEL", "ANTHROPIC_SMALL_FAST_MODEL", "CLAUDE_CODE_SUBAGENT_MODEL"]) expect(env[name]).toBe(model);
        expect(argv[argv.indexOf("--model") + 1]).toBe(model);
        if (resume) expect(argv[argv.indexOf("--resume") + 1]).toBe(cursor);
        expect(JSON.stringify(recorder.events)).toContain("[已隐藏]");
      }
      if (resume) expect(recorder.events.some(event => event.type === "item.completed" && event.itemType === "tool")).toBe(true);
      await expect(instance.adapter.sendTurn(turn())).rejects.toThrow("已使用或结束");
      recorder.stop();
      await instance.dispose();
    }
  }, 45_000);
});
