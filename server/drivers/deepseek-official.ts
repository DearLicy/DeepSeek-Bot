// 官方聊天只走 Messages。工作任务另由宿主选定的引擎执行，两个入口不互相重发。
import { constants } from "node:fs";
import { open } from "node:fs/promises";
import { basename } from "node:path";
import { z } from "zod";

import {
  newEventId, newId, ProviderError, type ModelCatalog, type ModelListProblem, type ProviderDriver,
  type RuntimeEvent, type RuntimeEventListener, type SendTurnInput,
} from "../contracts.ts";
import { keyRejected, noteKeyAccepted, noteKeyRejected } from "../key-rejections.ts";
import { redactSecretsInText } from "../redact.ts";
import { MaskedDeltas } from "./cut-reply-text.ts";
import { createDeepSeekTeam } from "./deepseek-team.ts";
import { allowsTool } from "../../shared/tool-scope.ts";
import { isEffortLevel } from "../../shared/wire.ts";
import {
  DeepSeekFileError, deleteDeepSeekFile, uploadDeepSeekFile, validateDeepSeekFiles, type DeepSeekFileBlock,
} from "../../shared/deepseek/files.ts";
import { DeepSeekMessageError, streamDeepSeek, type DeepSeekInput } from "../../shared/deepseek/messages.ts";
import {
  DEFAULT_DEEPSEEK_MODEL, DeepSeekModelsError, fallbackDeepSeekModels, fetchDeepSeekModels, type DeepSeekModel,
} from "../../shared/deepseek/models.ts";

const KIND = "deepseekOfficial";
const ORIGIN = "https://api.deepseek.com";
const NEED_KEY = "请先在设置中保存 DeepSeek 官方密钥。";
const BAD_KEY = "DeepSeek 官方密钥无效或已过期，请在设置中更新。";
const config = z.strictObject({ model: z.string().trim().regex(/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/).optional() });
type Config = z.output<typeof config>;

function modelCatalog(models: readonly DeepSeekModel[], preferred = DEFAULT_DEEPSEEK_MODEL): ModelCatalog {
  return {
    default: models.find(m => m.id === preferred)?.id ?? models.find(m => m.id === DEFAULT_DEEPSEEK_MODEL)?.id ?? models[0]!.id,
    options: models.map(({ id, label, contextWindow, efforts }) => ({
      id, label, ...(contextWindow ? { contextWindow } : {}),
      effortLevels: ["none", ...efforts.filter(isEffortLevel)],
    })),
  };
}

type Attachment = { path: string; name: string; type: string; size: number };

// 只读取原工程已解析并授权的结构化附件。正文中的路径和标签一律不会触发磁盘读取。
function attachments(turn: SendTurnInput): Attachment[] {
  const files = [
    ...(turn.images ?? []).map(({ path, bytes, mime }) => ({ path, name: basename(path), size: bytes, type: mime })),
    ...(turn.documents ?? []).map(({ path, name, bytes, mime }) => ({
      path, name: basename(name.replaceAll("\\", "/")), size: bytes, type: mime,
    })),
  ];
  validateDeepSeekFiles(files);
  return files;
}

async function readAttachment(file: Attachment, signal: AbortSignal): Promise<Blob> {
  try {
    const handle = await open(file.path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
    try {
      const stat = await handle.stat();
      if (!stat.isFile() || stat.size !== file.size) throw new Error();
      const bytes = await handle.readFile({ signal });
      if (bytes.length !== stat.size) throw new Error();
      return new Blob([new Uint8Array(bytes)], { type: file.type });
    } finally {
      await handle.close();
    }
  } catch {
    signal.throwIfAborted();
    throw new DeepSeekFileError("附件无法读取或已发生变化，请重新添加。", 400);
  }
}

const withoutPaths = (text: string) => text.replace(/<attached-(?:image|file)[\t ]+path="[^"\r\n]*"(?:[\t ]+name="[^"\r\n]*")?[\t ]*\/>/g, "");
const withoutReferences = (text: string) => text.replace(/\[\d+\]\(https?:\/\/[^\s()]+\)/gi, "");

function conversation(turn: SendTurnInput): DeepSeekInput["messages"] {
  const history: DeepSeekInput["messages"] = [];
  for (const { role, text } of turn.transcript ?? []) {
    const content = withoutPaths(role === "assistant" ? withoutReferences(text) : text);
    if (content.trim()) history.push({ role, content });
  }
  history.push({ role: "user", content: withoutPaths(turn.text) });
  return history;
}

function errorMessage(error: unknown) {
  if (error instanceof DeepSeekFileError || error instanceof ProviderError) return error.message;
  if (error instanceof DeepSeekMessageError) {
    switch (error.kind) {
      case "refusal": return "DeepSeek 拒绝了这次请求，请调整内容后重试。";
      case "timeout": return "等待 DeepSeek 回复超时，请稍后重试。";
      case "interrupted": return "DeepSeek 连接中断，未收到完整回复。";
      case "protocol": return "DeepSeek 返回了无法识别的回复。";
      case "network": return "无法连接 DeepSeek，请检查网络。";
      case "stream": return "DeepSeek 在回复时遇到错误，请稍后重试。";
      case "http":
        switch (error.status) {
          case 401: return BAD_KEY;
          case 402: return "DeepSeek 账号余额不足。";
          case 403: return "当前 DeepSeek 账号没有权限执行此请求。";
          case 413: return "请求内容过长，请缩短对话或减少附件。";
          case 429: return "DeepSeek 请求过于频繁，请稍后重试。";
          default: return "DeepSeek 请求失败（HTTP " + error.status + "）。";
        }
    }
  }
  return "未能完成 DeepSeek 请求，请检查网络和模型设置。";
}

export const DeepSeekOfficialDriver: ProviderDriver<Config> = {
  driverKind: KIND,
  metadata: { displayName: "DeepSeek 官方", access: "api" },
  install: { settings: "connections" },
  decodeConfig: raw => config.parse(raw ?? {}),
  defaultConfig: () => ({}),
  get models() { return modelCatalog(fallbackDeepSeekModels()); },

  async create(input) {
    const key = input.environment.DEEPSEEK_API_KEY?.trim() ?? "";
    const lifetime = new AbortController();
    const listeners = new Set<RuntimeEventListener>();
    const active = new Map<string, { turnId: string; abort: AbortController; done: Promise<void> }>();
    const cleanups = new Set<Promise<void>>();
    let models = fallbackDeepSeekModels();
    let catalog = modelCatalog(models, input.config.model);
    let refreshing: Promise<void> | undefined;
    let unreadable: ModelListProblem | undefined;
    let confirmed = false;

    // 启动和刷新只读取模型目录，不发送测试消息。暂时离线时保留上次成功读取的目录。
    const refreshModels = async () => {
      if (!key || !input.enabled || lifetime.signal.aborted) return;
      if (refreshing) return refreshing;
      refreshing = fetchDeepSeekModels({ key, signal: lifetime.signal }).then(next => {
        if (lifetime.signal.aborted) return;
        catalog = modelCatalog(next, input.config.model);
        models = next;
        confirmed = true;
        unreadable = undefined;
        noteKeyAccepted(ORIGIN, key);
      }).catch((error: unknown) => {
        if (lifetime.signal.aborted) return;
        const status = error instanceof DeepSeekModelsError ? error.status : undefined;
        unreadable = status === 401 ? "signedOut" : status === 504 ? "timedOut" : "failed";
        if (status === 401) noteKeyRejected(ORIGIN, key);
      }).finally(() => { refreshing = undefined; });
      return refreshing;
    };
    const startupModelRefresh = key && input.enabled ? refreshModels() : undefined;
    const emit = (event: RuntimeEvent) => { for (const listener of [...listeners]) listener(event); };
    const team = createDeepSeekTeam(emit);

    // 只清理本轮已确认上传的文件。取消聊天的信号不能阻断删除，远端另有一小时过期时间。
    const remove = (id: string) => {
      const pending: Promise<void> = deleteDeepSeekFile({ key, id, signal: AbortSignal.timeout(5_000) })
        .catch(() => {}).finally(() => { cleanups.delete(pending); });
      cleanups.add(pending);
    };

    const sendTurn = async (turn: SendTurnInput) => {
      if (!input.enabled || lifetime.signal.aborted) throw new Error("DeepSeek 官方渠道已停用。");
      if (!key || keyRejected(ORIGIN, key)) throw new ProviderError("invalid_credentials", key ? BAD_KEY : NEED_KEY);
      const { threadId } = turn;
      if (active.has(threadId)) throw new Error("此会话已有正在运行的请求。");

      // 在首次异步调用前锁定本轮参数、历史和附件清单，切换渠道只影响新消息。
      const model = turn.model || catalog.default;
      const selected = models.find(row => row.id === model);
      const knownMissing = !selected && confirmed;
      const files = attachments(turn);
      const thinking = turn.deepseek?.thinking ?? Boolean(turn.effort && turn.effort !== "none");
      const effort = thinking && turn.effort && turn.effort !== "none" ? turn.effort : undefined;
      const internet = !turn.guestConfined && !turn.linkLimited;
      const search = internet && turn.deepseek?.search === true && allowsTool(turn.toolScope, { kind: "native", name: "deepseek_web_search" });
      const readUrls = internet && turn.deepseek?.readUrls !== false && allowsTool(turn.toolScope, { kind: "native", name: "deepseek_read_url" });
      const system = turn.system ?? ([turn.systemStable, turn.systemVolatile].filter(Boolean).join("\n\n") || undefined);
      const messages = conversation(turn);
      const turnId = newId();
      const abort = new AbortController();
      const signal = abort.signal;
      const base = () => ({
        eventId: newEventId(), provider: KIND, providerInstanceId: input.instanceId,
        threadId, turnId, createdAt: new Date().toISOString(),
      });

      const run = async () => {
        const uploaded = new Set<string>();
        const searches = new Map<string, string>();
        const finishSearch = (id: string, ok: boolean) => {
          const itemId = searches.get(id);
          if (!itemId) return;
          searches.delete(id);
          emit({ ...base(), type: "item.completed", itemType: "tool", itemId, ok });
        };
        let answer = "";
        const deltas = new MaskedDeltas([key], redactSecretsInText, (delta, streamKind) => {
          if (streamKind === "assistant_text") answer += delta;
          emit({ ...base(), type: "content.delta", streamKind, delta,
            itemId: turnId + (streamKind === "assistant_text" ? ":text" : ":reasoning") });
        });
        let ok = false;
        let stopReason = "error";
        let usage: { input: number; output: number; cachedInput: number } | undefined;
        try {
          signal.throwIfAborted();
          if (keyRejected(ORIGIN, key)) throw new ProviderError("invalid_credentials", BAD_KEY);
          if (knownMissing) throw new ProviderError("model_catalog_outage", "当前模型已不在官方目录中，请重新选择。");
          if (effort && selected && !selected.efforts.includes(effort)) {
            throw new ProviderError("model_catalog_outage", "当前模型不支持所选思考强度，请重新选择。");
          }
          if (files.length && !selected?.inputModalities.includes("image")) {
            throw new DeepSeekFileError("当前模型未声明附件能力，请选择支持附件的 DeepSeek 模型。", 400);
          }
          emit({ ...base(), type: "session.started", sessionId: null, model });
          const blocks: DeepSeekFileBlock[] = [];
          for (const file of files) {
            signal.throwIfAborted();
            const blob = await readAttachment(file, signal);
            const result = await uploadDeepSeekFile({ key, file: blob, name: file.name, signal, expiresAfterSeconds: 3600 });
            uploaded.add(result.id);
            blocks.push(result.block);
          }
          if (blocks.length) {
            const current = messages.at(-1)!;
            const text = String(current.content);
            current.content = [...blocks, ...(text.trim() ? [{ type: "text", text }] : [])];
          }
          for await (const event of streamDeepSeek({ key, model, messages, system, thinking, effort, search, readUrls, signal,
            team: team.grant(turn, base, signal, key) })) {
            signal.throwIfAborted();
            switch (event.type) {
              case "thinking": deltas.feed(event.text, "reasoning_text"); break;
              case "text": deltas.feed(event.text, "assistant_text"); break;
              case "citation": break; // 紧随其后的正文增量自带编号和链接。
              case "search": {
                if (!event.id) break;
                const itemId = newId();
                searches.set(event.id, itemId);
                const title = event.name === "deepseek_read_url" ? "读取网页" : "联网搜索";
                emit({ ...base(), type: "item.started", itemType: "tool", itemId, title });
                break;
              }
              case "search_result": finishSearch(event.id, event.ok); break;
              case "done": {
                noteKeyAccepted(ORIGIN, key);
                usage = { input: event.inputTokens, output: event.outputTokens, cachedInput: event.cacheReadTokens };
                emit({ ...base(), type: "thread.token-usage.updated", ...usage,
                  contextTokens: event.contextTokens ?? usage.input + usage.output, contextWindow: selected?.contextWindow });
                deltas.feed("", "reasoning_text", true);
                deltas.feed("", "assistant_text", true);
                signal.throwIfAborted();
                if (event.stop === "tool_use" || !answer.trim()) throw new DeepSeekMessageError("protocol");
                emit({ ...base(), type: "item.completed", itemType: "assistant_text", itemId: turnId + ":text", text: answer });
                stopReason = event.stop;
                ok = true;
                if (event.stop === "max_tokens") {
                  emit({ ...base(), type: "runtime.notice", message: "已达到本次输出上限，可以继续追问。" });
                }
              }
            }
          }
        } catch (error) {
          if (signal.aborted) stopReason = "interrupted";
          else {
            const status = error instanceof DeepSeekMessageError || error instanceof DeepSeekFileError ? error.status : undefined;
            const auth = status === 401 || (error instanceof ProviderError && error.code === "invalid_credentials");
            if (auth) noteKeyRejected(ORIGIN, key);
            if (error instanceof DeepSeekMessageError && error.kind === "refusal") stopReason = "refusal";
            emit({ ...base(), type: "runtime.error", message: errorMessage(error), terminal: true,
              ...(auth ? { setup: true } : {}), ...(status === 402 ? { limit: "credits" as const } : {}) });
          }
        } finally {
          for (const id of searches.keys()) finishSearch(id, false);
          for (const id of uploaded) remove(id);
          active.delete(threadId);
          emit({ ...base(), type: "turn.completed", ok, stopReason, cost: null, ...(usage ? { usage } : {}) });
        }
      };
      // 先登记，后通知。立即停止、失败或完成时监听器都能找到对应轮次。
      const done = Promise.resolve().then(run);
      active.set(threadId, { turnId, abort, done });
      emit({ ...base(), type: "turn.started" });
      return { turnId };
    };

    const stopAll = async () => {
      const running = [...active.values()];
      for (const turn of running) turn.abort.abort();
      await Promise.all(running.map(turn => turn.done));
    };
    return {
      instanceId: input.instanceId, driverKind: KIND, displayName: input.displayName, enabled: input.enabled,
      get models() { return catalog; },
      get modelsUnconfirmed() { return !confirmed || Boolean(unreadable); },
      get modelsUnreadable() { return unreadable; },
      refreshModels, startupModelRefresh,
      async snapshot() {
        if (!input.enabled || lifetime.signal.aborted) return { state: "unavailable", reason: "DeepSeek 官方渠道已停用。" };
        if (!key) return { state: "unavailable", authenticated: false, reason: NEED_KEY };
        if (keyRejected(ORIGIN, key)) return { state: "available", authenticated: false, reason: BAD_KEY };
        return { state: "available", authenticated: true, billing: "metered", version: null };
      },
      adapter: {
        provider: KIND,
        capabilities: {
          sessionModelSwitch: "in-session", images: true, nativeImageInput: true,
          effortLevels: ["none", "low", "high", "max"], guestTurns: "confined",
        },
        sendTurn,
        async interruptTurn(threadId, turnId) {
          const turn = active.get(threadId);
          if (!turn || (turnId && turn.turnId !== turnId)) return;
          turn.abort.abort();
          await turn.done;
        },
        respondToRequest: team.respondToRequest,
        hasSession: threadId => active.has(threadId),
        stopAll,
        onEvent(listener) {
          listeners.add(listener);
          return () => listeners.delete(listener);
        },
      },
      async dispose() {
        lifetime.abort();
        await stopAll();
        await Promise.allSettled(cleanups);
        listeners.clear();
      },
    };
  },
};
