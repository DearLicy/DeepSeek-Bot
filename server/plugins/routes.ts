import { createHash } from "node:crypto";
import { realpathSync, statSync } from "node:fs";
import { MAX_INDEX_BYTES } from "../../packages/plugin-sdk/index.ts";
import { createPluginStore } from "../../shared/plugins/store.ts";
import { PluginFailure, pluginPath, type SecretCheck } from "../../shared/plugins/validation.ts";
import type { RequestAuth } from "../request-auth.ts";
import { PASS, type RouteHandler } from "../routes/pass.ts";
import { fetchPublicPage } from "../wait-probes.ts";
import { createPluginStorage } from "./storage.ts";

export interface PluginRouteDeps {
  dataDir: string;
  platform?: "desktop" | "server";
  allowed(auth: RequestAuth): boolean;
  canEdit(auth: RequestAuth, botId: string, threadId: string): boolean;
  workspace(botId: string, threadId: string): string | undefined;
  secret?: SecretCheck;
}

function workspaceIdentity(folder?: string) {
  if (!folder) return;
  try {
    const path = realpathSync.native(folder);
    const info = statSync(path, { bigint: true });
    if (!info.isDirectory()) return;
    return createHash("sha256").update(JSON.stringify([path, String(info.dev), String(info.ino), String(info.birthtimeNs)])).digest("hex");
  } catch { return; }
}

// 走原应用的公网校验和固定地址连接，不转发上行请求头、登录信息和环境变量。
export const publicPluginRequest: typeof fetch = async (input, init) => {
  const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
  if (url.protocol !== "https:" || url.username || url.password || url.search || url.hash) {
    throw new PluginFailure(400, "仅允许不带凭据的 HTTPS 目录。");
  }
  init?.signal?.throwIfAborted();
  const page = await fetchPublicPage(url.href, { maxRedirects: 0, timeoutMs: 12_000, maxBytes: MAX_INDEX_BYTES + 1 });
  init?.signal?.throwIfAborted();
  if (!page.ok || page.url.href !== url.href || page.body.length > MAX_INDEX_BYTES) {
    throw new PluginFailure(502, "无法读取该目录，请检查公网地址和内容大小。");
  }
  return new Response(new Uint8Array(page.body), { headers: { "content-type": "application/json" } });
};

export function createPluginRoutes(deps: PluginRouteDeps): RouteHandler {
  const store = createPluginStore({
    storage: createPluginStorage(deps.dataDir),
    host: deps.platform ?? "server",
    secret: deps.secret,
    request: publicPluginRequest,
  });
  return async ({ path, method, req, res, auth, json, readBody }) => {
    const match = path.match(pluginPath);
    if (!match) return PASS;
    const [, botId, threadId] = match;
    res.setHeader("cache-control", "private, no-store");
    const authorized = () => deps.allowed(auth) && deps.canEdit(auth, botId, threadId);
    if (!authorized()) return json(res, 403, { error: "当前设备或会话没有扩展管理权限。" });
    if (method !== "GET" && method !== "POST") return json(res, 405, { error: "仅支持通过原生应用读取或提交扩展操作。" });
    const workspace = workspaceIdentity(deps.workspace(botId, threadId));
    const ctx = {
      owner: auth.kind === "session" ? "session/" + auth.session.id : "device/" + (auth.companionDevice ?? "owner"),
      botId, threadId, workspace,
      authorized: () => authorized() && workspaceIdentity(deps.workspace(botId, threadId)) === workspace,
    };
    try {
      if (method === "GET") return json(res, 200, await store.read(ctx));
      const body = await readBody(req, 160 * 1024).catch((error: unknown) => {
        if ((error as { status?: number })?.status === 413) throw new PluginFailure(413, "扩展请求过大。");
        throw new PluginFailure(400, "请提交有效的扩展操作。");
      });
      return json(res, 200, await store.submit(ctx, body));
    } catch (error) {
      if (error instanceof PluginFailure) return json(res, error.status, { error: error.message });
      return json(res, 500, { error: "扩展操作未能完成，请重新加载后重试。" });
    }
  };
}
