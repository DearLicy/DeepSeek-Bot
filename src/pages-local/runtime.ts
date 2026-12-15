import type { ConfigStatus } from "../state/store";
import type { ServerLink } from "../lib/relay-server";
import { createPagesDatabase, type PageData, type PagesDatabase } from "./database";
import { pageEvents } from "./events";
import { pageFiles } from "./files";
import { createPageModels, type PageModels } from "./model";
import { cancelled, json, ModelProblem, object } from "./model/types";
import { pageThreads } from "./threads";
import { pageTurns } from "./turns";

const pair = "请先配对个人服务，再使用这项功能。";
const featureKeys = ["showToolCalls", "threadTabs", "suggestedReplies", "promotions", "savedSteps"] as const;

function configuration(settings: PageData["settings"], models: PageModels): ConfigStatus {
  return {
    edition: { edition: "oss", features: [] },
    language: "zh-CN", composio: { configured: false, mode: "unavailable" }, box: { configured: false },
    rooms: { turnTimeoutMinutes: 10 }, vps: { configured: false, sshAlias: "" },
    localVm: { mode: "shared", maxInstances: 0 },
    browserEngine: { kind: "unavailable", reason: pair, installable: false },
    privacy: { offTheGrid: true, usageData: false, dailyCheckin: false },
    ...settings, features: { ...settings.features, skillAuthoring: false, browser: false, sharedComputers: false },
    ...models.config(),
  };
}

function updateSettings(settings: PageData["settings"], input: Record<string, unknown>, models: PageModels) {
  const onboarding = object(input.onboarding);
  if (input.onboarding) {
    const previous = settings.onboarding ?? { completedAt: "", version: 0, reelSeen: false, hintsSeen: [] };
    settings.onboarding = {
      completedAt: typeof onboarding.completedAt === "string" ? onboarding.completedAt : previous.completedAt,
      version: typeof onboarding.version === "number" ? onboarding.version : previous.version,
      reelSeen: typeof onboarding.reelSeen === "boolean" ? onboarding.reelSeen : previous.reelSeen,
      hintsSeen: Array.isArray(onboarding.hintsSeen)
        ? [...new Set([...previous.hintsSeen, ...onboarding.hintsSeen.filter(row => typeof row === "string")])]
        : previous.hintsSeen,
      ...(typeof onboarding.firstTurnAt === "string" ? { firstTurnAt: onboarding.firstTurnAt }
        : previous.firstTurnAt ? { firstTurnAt: previous.firstTurnAt } : {}),
    };
  }
  if (input.profile) {
    const profile = object(input.profile);
    const current: NonNullable<ConfigStatus["profile"]> = settings.profile ??= { name: "", email: "" };
    for (const key of ["name", "email", "aboutMe", "avatarUrl"] as const) {
      if (typeof profile[key] === "string") current[key] = profile[key];
    }
  }
  if (typeof input.everyBotRules === "string") settings.everyBotRules = input.everyBotRules;
  if (input.features) {
    const source = object(input.features);
    const current: NonNullable<ConfigStatus["features"]> = settings.features ??= { skillAuthoring: false };
    for (const key of featureKeys) if (typeof source[key] === "boolean") current[key] = source[key];
  }
  if (models.secret(JSON.stringify(settings))) throw new ModelProblem("个人资料和设置不能包含密钥。");
}

type BrowserPlugins = ReturnType<typeof import("../../shared/plugins/browser").createBrowserPluginApi>;
type Environment = { db?: PagesDatabase; models?: PageModels; channel?: string | false };
type Init = NonNullable<Parameters<ServerLink["fetch"]>[1]>;

function inputBody(path: string, init: Init, headers: Headers): unknown {
  if (!init.body?.length) return;
  if (path === "/api/files" || path === "/api/attachments") return init.body;
  if (!headers.get("content-type")?.toLowerCase().includes("application/json")) return init.body;
  try { return JSON.parse(new TextDecoder().decode(init.body)); }
  catch { throw new ModelProblem("无法解析请求，请重新提交。"); }
}

function passive(path: string) {
  switch (path) {
    case "/api/auth/session": return json({ kind: "loopback" });
    case "/api/brand": return json({ brand: { name: "DeepSeek Bot" }, source: "default", file: "" });
    case "/.well-known/openmausbot/environment": return json({
      environmentId: "pages", label: "此浏览器", platform: "web", version: "0.1.206",
      capabilities: { remoteSessions: false, selfUpdate: "operator" },
    });
    case "/api/routines": return json({ routines: [], runs: [] });
    case "/api/notifications": return json({ notifications: [] });
    case "/api/webhooks": return json({ webhooks: [], attempts: [], ingress: null });
    case "/api/live/call": return json(null);
    case "/api/themes": return json({ active: null, themes: [] });
    case "/api/skills": return json({ skills: [] });
    case "/api/mcp/servers": return json({ servers: [] });
    case "/api/groups": return json({ groups: [] });
  }
  if (/^\/api\/work\/bots\/[\w-]+\/threads\/[\w-]+$/.test(path)) return json({
    mode: "chat", engine: "dsh", workspace: "", confirmed: false, host: "此浏览器",
  });
  if (/^\/api\/work\/bots\/[\w-]+\/threads\/[\w-]+\/bundles$/.test(path)) {
    return json({ ready: false, reason: pair, profile: "web", bundles: [] });
  }
  if (/^\/api\/bots\/[\w-]+\/skills$/.test(path)) return json({ skills: [] });
}

export function createPagesLocalLink(options: Environment = {}): ServerLink {
  const events = pageEvents();
  let closed = false;
  let editable = new Map<string, Set<string>>();
  let plugins: BrowserPlugins | undefined;
  let channel: BroadcastChannel | undefined;
  let models: PageModels;
  const refreshCatalog = (data: PageData) => {
    editable = new Map(data.bots.filter(bot => !bot.hidden)
      .map(bot => [bot.id, new Set(bot.tasks?.map(task => task.threadId))]));
  };
  const db = options.db ?? createPagesDatabase(() => models.selection(), {
    committed(data) {
      refreshCatalog(data);
      channel?.postMessage("updated");
    },
  });
  const files = pageFiles(db);
  const config = async () => configuration((await db.read()).settings, models);
  const changed = () => {
    if (!closed) void config().then(data => events.emit({ kind: "config", ...data })).catch(() => events.invalidate());
  };
  models = options.models ?? createPageModels({ changed, attachment: files.attachment });
  const turns = pageTurns(db, events, models, files);
  const threads = pageThreads(db, events, models, turns, files);
  if (options.channel !== false && typeof BroadcastChannel === "function") {
    try {
      channel = new BroadcastChannel(options.channel ?? "deepseek-bot.pages.updated.v1");
      channel.onmessage = event => {
        if (closed || event.data !== "updated") return;
        editable.clear();
        events.invalidate();
      };
    } catch { /* 浏览器禁用跨窗口通知时，事务仍在 IndexedDB 中串行提交。 */ }
  }

  async function route(url: URL, method: string, init: Init) {
    const { pathname: path } = url;
    const headers = new Headers(init.headers);
    const raw = path + url.search;
    const body = inputBody(path, init, headers);
    if (method === "GET") {
      if (path === "/api/events") return events.subscribe(url.searchParams.get("since"), init.signal);
      if (path === "/api/config") return json(await config());
      if (path === "/api/themes/active") {
        const { wornTheme } = await import("../lib/theme/runtime");
        const current = wornTheme();
        return json(current?.id === "browser-extension" ? current : { id: null, theme: null });
      }
      const basic = passive(path);
      if (basic) return basic;
    }
    const vendor = await models.dispatch(raw, method, body, init.signal, headers);
    if (vendor && (path !== "/api/config" || !vendor.ok)) return vendor;
    if (path === "/api/config" && (method === "PUT" || method === "PATCH")) {
      const input = object(body);
      if (["onboarding", "profile", "everyBotRules", "features"].some(key => Object.hasOwn(input, key))) {
        await db.update(data => updateSettings(data.settings, input, models));
      } else if (!vendor && input.language === undefined) {
        throw new ModelProblem(pair, 409);
      }
      const result = await config();
      events.emit({ kind: "config", ...result });
      return json(result);
    }
    if (closed || init.signal?.aborted) throw cancelled();
    if (path.startsWith("/api/plugins/")) {
      const { createBrowserPluginApi } = await import("../../shared/plugins/browser");
      refreshCatalog(await db.read());
      if (closed) throw cancelled();
      plugins ??= createBrowserPluginApi({
        canEdit: (botId, threadId) => !closed && editable.get(botId)?.has(threadId) === true,
        secret: models.secret,
      });
      const answer = await plugins.dispatch(path, method, body);
      if (answer !== undefined) return json(answer);
    }
    if (path === "/api/chat-transfer") {
      const { handleTransfer } = await import("./transfer");
      if (closed) throw cancelled();
      const result = await handleTransfer(path, method, body, db, models);
      return json(result);
    }

    const file = await files.dispatch(url, method, body, headers);
    if (file) return file;
    const message = await turns.dispatch(url, method, body);
    if (message) return message;
    const chat = await threads.dispatch(url, method, body);
    if (chat) return chat;
    if (path === "/api/themes/active" && method === "PUT" && object(body).id === null) return json({ ok: true });
    const needsHost = /^\/api\/(?:work|routines|webhooks|mcp|computers|live|groups|bots\/[\w-]+\/(?:browser|computer|memory|skills))(?:\/|$)/.test(path);
    if (needsHost && method !== "GET" && !headers.has("x-omb-background") && typeof window !== "undefined") {
      window.dispatchEvent(new Event("deepseek-pair-required"));
    }
    return json({ error: pair, code: "pair_required" }, 409);
  }

  return {
    staticSite: true,
    localPages: true,
    localMediaUrl: files.localMediaUrl,
    async fetch(path, init = {}) {
      if (closed || init.signal?.aborted) throw cancelled();
      try {
        const url = new URL(path, "https://pages.invalid");
        if (url.origin !== "https://pages.invalid") throw new ModelProblem("请求地址不属于当前应用。");
        const result = await route(url, init.method?.toUpperCase() ?? "GET", init);
        if (closed || init.signal?.aborted) throw cancelled();
        return result;
      } catch (error) {
        if (closed || init.signal?.aborted) throw cancelled();
        const status = object(error).status;
        const code = typeof status === "number" && status >= 400 && status <= 599 ? status : 500;
        const message = code !== 500 && error instanceof Error && !models.secret(error.message)
          ? error.message : "浏览器未能完成本次操作，请重试。";
        // 本地插件授权或厂商鉴权被拒绝不影响原应用的会话。
        return json({ error: message }, code === 401 || code === 403 ? 422 : code);
      }
    },
    close() {
      if (closed) return;
      closed = true;
      editable.clear();
      channel?.close();
      turns.close();
      models.clear();
      plugins?.clear();
      files.close();
      events.close();
      db.close();
    },
  };
}
