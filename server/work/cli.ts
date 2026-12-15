import { accessSync, constants, lstatSync, mkdirSync, realpathSync, statSync } from "node:fs";
import { delimiter, dirname, isAbsolute, join } from "node:path";
import type { ProviderInstance } from "../contracts.ts";
import { ClaudeDriver } from "../drivers/claude.ts";
import { CodexDriver } from "../drivers/codex.ts";
import { workDirectory } from "./sessions.ts";

/** 仅供工作驱动传入受管安装器和本轮模型网关的结果。 */
export interface WorkCliOptions {
  engine: "codex" | "claude";
  home: string;
  workspace: string;
  cli: string;
  cliArgs?: readonly string[];
  nodeBin: string;
  botId: string;
  threadId: string;
  model: string;
  modelBaseUrl: string;
  modelToken: string;
  instanceId?: string;
  contextWindow?: number;
}

function executable(path: string): string {
  try {
    if (isAbsolute(path)) {
      const file = realpathSync.native(path);
      // 上游允许用一段带参数的命令启动 CLI，这里只接受安装器的单一程序路径。
      if (statSync(file).isFile() && !/[\p{Cc}"']/u.test(file)) {
        accessSync(file, constants.X_OK);
        return file;
      }
    }
  } catch { /* 安装记录失效或文件不可执行。 */ }
  throw new Error("工作引擎文件不可用，请重新安装。");
}

function privateDirectory(path: string): string {
  mkdirSync(path, { recursive: true, mode: 0o700 });
  if (!lstatSync(path).isDirectory()) throw new Error("工作引擎的独立目录不可用。");
  return realpathSync.native(path);
}

function environmentFor(home: string, nodeBin: string): Record<string, string> {
  const temp = privateDirectory(join(home, "tmp"));
  const paths = [dirname(nodeBin), ...(process.env.PATH ?? "").split(delimiter).filter(isAbsolute)];
  const env: Record<string, string> = {
    HOME: home, USERPROFILE: home, TMPDIR: temp, TEMP: temp, TMP: temp,
    PATH: [...new Set(paths)].join(delimiter),
    NO_PROXY: "127.0.0.1,localhost,::1", no_proxy: "127.0.0.1,localhost,::1",
  };
  // 逐项拷贝启动工具所需的系统变量。宿主的登录令牌、代理、凭据文件和脚本预加载选项均不继承。
  for (const key of ["SystemRoot", "WINDIR", "COMSPEC", "PATHEXT", "USER", "USERNAME", "LOGNAME", "SHELL", "LANG", "LC_ALL", "LC_CTYPE", "TZ", "TERM"]) {
    const value = process.env[key];
    if (value) env[key] = value;
  }
  if (process.platform === "win32") {
    env.APPDATA = privateDirectory(join(home, "AppData", "Roaming"));
    env.LOCALAPPDATA = privateDirectory(join(home, "AppData", "Local"));
  }
  return env;
}

export async function createWorkCli(options: WorkCliOptions): Promise<ProviderInstance> {
  const { engine, botId, threadId, model, modelBaseUrl, modelToken, contextWindow } = options;
  if ((engine !== "codex" && engine !== "claude") || !botId?.trim() || !threadId?.trim() ||
      !isAbsolute(options.home) || options.cliArgs?.length) {
    throw new Error("工作引擎或会话信息无效。");
  }
  const endpoint = /^http:\/\/127\.0\.0\.1:([1-9]\d{0,4})(\/v1)?$/.exec(modelBaseUrl);
  if (!endpoint || Number(endpoint[1]) > 65535 || Boolean(endpoint[2]) !== (engine === "codex") || typeof model !== "string" ||
      !/^[A-Za-z0-9_-]{43}$/.test(modelToken) || !/^[a-z0-9][a-z0-9._:/+-]{0,255}$/i.test(model)) {
    throw new Error("当前模型的临时授权无效。");
  }
  const workspace = workDirectory(options.workspace);
  const cli = executable(options.cli), nodeBin = executable(options.nodeBin);
  const home = privateDirectory(options.home);
  const env = environmentFor(home, nodeBin);
  // 工具输出、错误以及原始调试帧都有可能回显本轮令牌，原生记录和对外事件都要处理。
  function redact<T>(message: T): T {
    const text = JSON.stringify(message);
    return text?.includes(modelToken) ? JSON.parse(text.replaceAll(modelToken, "[已隐藏]")) : message;
  }
  const workEnvironment = { redact };
  const input = {
    instanceId: options.instanceId ?? engine, displayName: engine === "codex" ? "Codex" : "Claude Code", enabled: true,
  };
  const configDir = privateDirectory(join(home, engine === "codex" ? ".codex" : ".claude"));
  const instance = engine === "codex"
    ? await CodexDriver.create({
        ...input,
        environment: { ...env, CODEX_HOME: configDir, OPENMAUSBOT_CODEX_API_KEY: modelToken },
        config: { cli, workEnvironment, fullAuto: false, endpoint: { url: modelBaseUrl, models: [model] } },
      })
    : await ClaudeDriver.create({
        ...input,
        environment: {
          ...env, ANTHROPIC_BASE_URL: modelBaseUrl, ANTHROPIC_API_KEY: modelToken, ANTHROPIC_MODEL: model,
          ANTHROPIC_DEFAULT_OPUS_MODEL: model, ANTHROPIC_DEFAULT_SONNET_MODEL: model,
          ANTHROPIC_DEFAULT_HAIKU_MODEL: model, ANTHROPIC_SMALL_FAST_MODEL: model, CLAUDE_CODE_SUBAGENT_MODEL: model,
          CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1", DISABLE_AUTOUPDATER: "1",
        },
        config: {
          cli, workEnvironment, configDir, requireApiKey: true, permissionMode: "acceptEdits", endpointModels: [model],
          ...(contextWindow && Number.isSafeInteger(contextWindow) && contextWindow > 0 ? { endpointContextWindows: { [model]: contextWindow } } : {}),
        },
      });

  // 续接由工作驱动从该线程的记录取出原生游标。每轮新建授权，不开放登录、预启动和后台生成。
  const { adapter } = instance;
  let used = false, closing: Promise<void> | undefined;
  return {
    ...input, driverKind: instance.driverKind, models: instance.models, snapshot: instance.snapshot,
    dispose: () => closing ??= instance.dispose(),
    adapter: {
      provider: adapter.provider, capabilities: adapter.capabilities,
      interruptTurn: adapter.interruptTurn, respondToRequest: adapter.respondToRequest, steer: adapter.steer,
      hasSession: adapter.hasSession, enginePid: adapter.enginePid, stopAll: adapter.stopAll,
      contextBreakdown: adapter.contextBreakdown,
      onEvent: listener => adapter.onEvent(event => listener(redact(event))),
      async sendTurn(turn) {
        if (used || closing) throw new Error("本轮临时授权已使用或结束。");
        if (turn.botId !== botId || turn.threadId !== threadId || turn.model !== model ||
            workDirectory(turn.cwd) !== workspace) throw new Error("本轮临时授权与机器人、会话、模型或工作目录不匹配。");
        // Codex 会把直接挂载的 MCP 环境合并进 app-server，不能让工具覆盖宿主的授权和目录。
        if (engine === "codex") {
          for (const server of Object.values(turn.integrations?.custom ?? {})) {
            if ("env" in server && Object.keys(server.env).some(name =>
              /^(?:CODEX_|OPENAI_|OPENMAUSBOT_CODEX_|DEEPSEEK_|ANTHROPIC_|CLAUDE_|HOME$|USERPROFILE$|PATH$)/i.test(name))) {
              throw new Error("自定义工具不能覆盖工作引擎的模型授权和运行环境。");
            }
          }
        }
        used = true;
        return adapter.sendTurn({
          ...turn, cwd: workspace, approvalMode: turn.approvalMode ?? "ask",
          noEngineImages: true, mcpFromUserConfig: false, botSettingsFile: undefined,
        });
      },
    },
  };
}
