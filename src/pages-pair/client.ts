import { readPairingInput } from "../../shared/pairing-code";
import { setRelayLink, type ServerLink } from "../lib/relay-server";
import { canStorePairing, dropPairing, loadTicket, readPairing, serviceOrigin, storePairing, validPairing, validTicket, type Pairing } from "./storage";

export type { Pairing };
export const isPagesBuild = () => import.meta.env.VITE_DEEPSEEK_PAGES === "1";
export const pairingEvent = "deepseek-pair-required";
export const openPagesPairing = () => window.dispatchEvent(new Event(pairingEvent));
const lostKey = "deepseek-bot.pages-pair-ended." + import.meta.env.BASE_URL;
const requestOptions = {
  credentials: "omit", mode: "cors", cache: "no-store", redirect: "error", referrerPolicy: "no-referrer",
} as const;
const sessionPath = "/api/pages/session";
const interrupted = () => new DOMException("设备授权已变化，请刷新页面。", "AbortError");
const invalid = () => new Response(JSON.stringify({ error: "此操作需要在个人服务上完成。" }), {
  status: 403, headers: { "content-type": "application/json" },
});

let active: Pairing | undefined;
let connection: "checking" | "online" | "offline" = "checking";
const listeners = new Set<() => void>();
export const pagesConnection = () => connection;
export const onPagesConnection = (listener: () => void) => {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
};
function updateConnection(value: typeof connection) {
  if (value === connection) return;
  connection = value;
  for (const notify of listeners) notify();
}

export const pairedPage = () => active;
export const isLocalPages = () => isPagesBuild() && !active;

export function takeEndedPairing(): boolean {
  try {
    if (!sessionStorage.getItem(lostKey)) return false;
    sessionStorage.removeItem(lostKey);
    return true;
  } catch {
    return false;
  }
}

export function parsePairingPaste(text: string) {
  const match = /^(https:\/\/[^\s]+)\s+([a-zA-Z0-9\s-]+)$/i.exec(text.trim());
  if (!match) return;
  const server = serviceOrigin(match[1]);
  const code = readPairingInput(match[2]);
  if (server && code.kind === "code") return { server, code: code.code };
}

function reload() {
  setRelayLink(null);
  location.reload();
}

// 服务端仍逐个核对设备、来源、工作区和请求体。浏览器也只把当前会话需要的请求送出，
// 例如设置中误填的模型密钥、网页私有插件、其他会话草稿都不会被转发。
function route(row: Pairing, url: URL, method: string, bytes?: Uint8Array | null): Response | Uint8Array | undefined {
  const { pathname: path } = url;
  const bot = "/api/bots/" + row.botId;
  const thread = "/api/threads/" + row.threadId;
  const work = "/api/work/bots/" + row.botId + "/threads/" + row.threadId;
  const query = path === "/api/bots" ? ["messages", "tail", "open"] :
    path === "/api/instances" ? ["fresh"] :
    path === "/api/events" ? ["since", "screens", "window", "frames"] :
      path === thread + "/messages" ? ["limit", "before"] :
        path === "/api/routines" ? ["since"] : [];
  if (Array.from(url.searchParams.keys()).some(name => !query.includes(name))) return invalid();
  if (method === "GET") {
    if (path === "/api/routines") return Response.json({ routines: [], runs: [] });
    if (path === "/api/webhooks") return Response.json({ webhooks: [], attempts: [], ingress: null });
    if (path === "/api/notifications") return Response.json({ notifications: [] });
    if (path === "/api/live/call") return Response.json(null);
    if (path === "/api/bots" && url.searchParams.has("open")) url.searchParams.set("open", row.threadId);
    if ([
      "/api/auth/session", sessionPath, "/api/bots", bot, thread + "/messages", "/api/events",
      "/api/instances", "/api/config", "/api/work/engines", work,
    ].includes(path)) return;
  }
  if (method === "POST") {
    const file = /^\/api\/threads\/([\w-]+)\/messages\/([\w-]{1,128})\/file$/.exec(path);
    if (file && file[1] === row.threadId) {
      try {
        const body = JSON.parse(new TextDecoder().decode(bytes ?? undefined));
        if (typeof body?.path !== "string" || body.path.length > 4096 ||
            Object.keys(body).some(key => key !== "path" && key !== "listFolder") ||
            (body.listFolder !== undefined && body.listFolder !== true)) return invalid();
        const prefix = "work-result/" + file[2] + "/";
        const name = decodeURIComponent(body.path.slice(prefix.length));
        if (!name || name === "." || name === ".." || /[\p{Cc}\\/]/u.test(name) ||
            body.path !== prefix + encodeURIComponent(name)) return invalid();
        // 原版保存控件默认同时探测文件夹，配对仅转发这条消息里的成果引用。
        return new TextEncoder().encode(JSON.stringify({ path: body.path }));
      } catch { return invalid(); }
    }
    if (path === bot + "/read") return Response.json({ ok: true });
    if (path === thread + "/respond" || (row.view && path === work + "/preview")) return;
    if (path === bot + "/messages" || path === bot + "/interrupt") {
      try {
        const body = JSON.parse(new TextDecoder().decode(bytes ?? undefined));
        if (body?.threadId === row.threadId && !Object.hasOwn(body, "attachments") &&
            !(typeof body.text === "string" && /<attached-(?:image|file|audio)\b/i.test(body.text))) return;
      } catch {
        return invalid();
      }
    }
  }
  if (method === "DELETE" && path === sessionPath) return;
  return invalid();
}

async function forget(row: Pairing, lost: boolean) {
  if (row !== active) return;
  active = undefined;
  if (lost) {
    try { sessionStorage.setItem(lostKey, "1"); } catch { /* 已拒绝站点存储。 */ }
  }
  await dropPairing(row);
  reload();
}

export async function forgetThisBrowser() {
  if (active) await forget(active, false);
}

export function pagesPairedLink(): ServerLink | undefined {
  if (!isPagesBuild()) return;
  const current = readPairing();
  if (!current) return;
  const row = active = current;
  const stop = new AbortController();
  updateConnection("checking");
  const changed = () => {
    if (active !== row || stop.signal.aborted || readPairing()?.id === row.id) return;
    void forget(row, true);
  };
  window.addEventListener("storage", changed);
  window.addEventListener("pageshow", changed);
  const credential = loadTicket(row).catch(() => undefined);
  return {
    async fetch(path, request) {
      if (active !== row || stop.signal.aborted) throw interrupted();
      const method = request?.method?.toUpperCase() || "GET";
      if (!path.startsWith("/api/") || /[\p{Cc}\\#]/u.test(path)) return invalid();
      const url = new URL(path, row.server);
      if (url.origin !== row.server) return invalid();
      const result = route(row, url, method, request?.body);
      if (result instanceof Response) return result;
      const body = result ?? request?.body;
      const ticket = await credential;
      if (active !== row || stop.signal.aborted) throw interrupted();
      if (!ticket || row.expiresAt <= Date.now() || readPairing()?.id !== row.id) {
        await forget(row, true);
        throw interrupted();
      }
      const headers = new Headers({ Authorization: "Bearer " + ticket });
      const source = new Headers(request?.headers);
      for (const key of ["accept", "content-type", "last-event-id", "x-omb-background"]) {
        const value = source.get(key);
        if (value) headers.set(key, value);
      }
      const timeout = url.pathname === "/api/events" ? [] :
        [AbortSignal.timeout(url.pathname === "/api/auth/session" ? 10_000 : 45_000)];
      const signal = AbortSignal.any([stop.signal, ...(request?.signal ? [request.signal] : []), ...timeout]);
      let response: Response;
      try {
        response = await fetch(url, {
          ...requestOptions, headers, method, signal,
          body: body ? new Uint8Array(body) : undefined,
        });
      } catch {
        if (request?.signal?.aborted || stop.signal.aborted) throw interrupted();
        if (active === row) updateConnection("offline");
        throw new Error("暂时无法连接个人服务，请检查网络、证书和允许的网页来源。");
      }
      if (active !== row || stop.signal.aborted) {
        void response.body?.cancel().catch(() => {});
        throw interrupted();
      }
      if (response.status === 401) {
        void response.body?.cancel().catch(() => {});
        await forget(row, true);
        throw interrupted();
      }
      if (response.ok) updateConnection("online");
      return response;
    },
    close() {
      stop.abort();
      window.removeEventListener("storage", changed);
      window.removeEventListener("pageshow", changed);
      if (active === row) active = undefined;
    },
  };
}

type Join = { server: string; code: string; label: string; remember: boolean };

export async function joinPages(input: Join, signal: AbortSignal) {
  if (!isLocalPages() || readPairing()) throw new Error("配对状态已变化，请刷新页面。");
  const server = serviceOrigin(input.server);
  const code = readPairingInput(input.code);
  const label = input.label.trim();
  if (!server) throw new Error("请填写个人服务的 HTTPS 地址，不含路径、查询参数或登录信息。");
  if (code.kind !== "code" || !/^[a-zA-Z0-9\s-]+$/.test(input.code)) throw new Error("请填写由个人服务生成的 12 位配对码。");
  if (!label || label.length > 40 || /\p{Cc}/u.test(label)) throw new Error("请填写 1 到 40 个字符的设备名称。");
  if (!canStorePairing(input.remember)) throw new Error("浏览器无法保存配对，请检查站点存储权限。");
  const response = await fetch(server + "/api/pages/exchange", {
    ...requestOptions, method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ code: code.code, label }), signal: AbortSignal.any([signal, AbortSignal.timeout(20_000)]),
  }).catch(() => {
    throw new Error("连接失败，请检查 HTTPS 地址、证书，以及个人服务是否允许此网页来源。");
  });
  if (!response.ok) {
    void response.body?.cancel().catch(() => {});
    if (response.status === 429) throw new Error("尝试过于频繁，请稍后再试。");
    if (response.status === 409) throw new Error("会话授权已变化，请在个人服务上重新确认工作区。");
    throw new Error("配对码无效、已用或过期，请在个人服务上重新生成。");
  }
  const result = await response.json().catch(() => null);
  const row = {
    server, label, remember: input.remember, id: result?.id, expiresAt: result?.expiresAt,
    botId: result?.botId, threadId: result?.threadId, view: result?.view,
  };
  if (!validTicket(result?.token)) throw new Error("个人服务未返回有效的设备凭据。");
  try {
    if (!validPairing(row) || signal.aborted) throw interrupted();
    await storePairing(row, result.token);
    if (signal.aborted) {
      await dropPairing(row);
      throw interrupted();
    }
  } catch {
    // 短码已消耗但未能保留凭据时，尽量在宿主立即撤销。
    await fetch(server + sessionPath, {
      ...requestOptions, method: "DELETE", headers: { Authorization: "Bearer " + result.token }, signal: AbortSignal.timeout(5000),
    }).catch(() => {});
    throw new Error("浏览器未能保存配对，请检查设备列表、站点存储和有效期后重试。");
  }
  reload();
}
