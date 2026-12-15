import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import desktopWorkspace from "./desktop-workspace.cjs";

const { normalizeDesktopWorkspaceBounds } = desktopWorkspace;
const identity = (value) => typeof value === "string" && /^[a-zA-Z0-9_.:-]{1,256}$/.test(value)
  && value !== "." && value !== "..";

function loginEndpoint(value) {
  if (typeof value !== "string" || value.length > 4096) return null;
  const url = URL.parse(value);
  if (!url || url.protocol !== "http:" || url.hostname !== "127.0.0.1" || !url.port || url.port === "0"
    || url.username || url.password || url.pathname !== "/" || url.hash
    || url.searchParams.size !== 1 || !url.searchParams.get("token")) return null;
  return url;
}

// 登录请求由主进程发起。WebContents 从无参数首页启动，地址栏、历史和导航错误都不含令牌。
async function signIn(login, endpoint, partition, signal) {
  const result = await login(endpoint, { redirect: "manual", credentials: "omit", signal });
  const cookie = result.headers.get("set-cookie")?.split(";", 1)[0] ?? "";
  await result.body?.cancel();
  if (result.status !== 303 || !/^[A-Za-z0-9._-]+=[^\s;,]+$/.test(cookie)) return false;
  const split = cookie.indexOf("=");
  await partition.cookies.set({
    url: endpoint.origin + "/", name: cookie.slice(0, split), value: cookie.slice(split + 1),
    path: "/", httpOnly: true, sameSite: "strict",
  });
  return true;
}

function allowedRequest(details, origin) {
  const url = URL.parse(details.url);
  if (!url || url.username || url.password) return false;
  if (details.resourceType === "mainFrame") return url.href === origin + "/";
  if (url.protocol === "ws:") return "http://" + url.host === origin;
  if (url.protocol === "http:" || url.protocol === "blob:") return url.origin === origin;
  if (url.protocol === "data:") return details.resourceType === "image" || details.resourceType === "font";
  return url.href === "about:blank" && details.resourceType === "subFrame";
}

function isolate(partition, origin) {
  partition.setPermissionCheckHandler(() => false);
  partition.setPermissionRequestHandler((_page, _permission, answer) => answer(false));
  partition.setDevicePermissionHandler(() => false);
  partition.on("will-download", (event) => event.preventDefault());
  partition.webRequest.onBeforeRequest((details, answer) => answer({ cancel: !allowedRequest(details, origin) }));
}

function guard(contents, origin, failed) {
  contents.setWindowOpenHandler(() => ({ action: "deny" }));
  contents.on("will-attach-webview", (event) => event.preventDefault());
  contents.on("will-navigate", (event) => event.preventDefault());
  contents.on("will-redirect", (event) => event.preventDefault());
  contents.on("will-frame-navigate", (event) => {
    if (event.isMainFrame || !allowedRequest({ url: event.url, resourceType: "subFrame" }, origin)) event.preventDefault();
  });
  contents.on("render-process-gone", failed);
  contents.on("destroyed", failed);
  contents.on("did-fail-load", (_event, code, _reason, _url, main) => {
    if (main && code !== -3) failed();
  });
}

// 先等控制器恢复原生对话，再核对当前选中会话，避免显示默认空白对话。
// 窄屏侧栏收起时树节点可能还没渲染，仍可用 DSH 自己记录的主会话核对。
async function selected(contents, sessionId, signal) {
  for (;;) {
    signal.throwIfAborted();
    const result = await contents.executeJavaScriptInIsolatedWorld(1002, [{
      code: "(() => {" +
        "if (!document.querySelector('[data-composer-input], [data-conversation-scroll]')) return null;" +
        "const id = JSON.parse(localStorage.getItem('dsh.sessions.current') || '{}').sessionId;" +
        "const row = document.querySelector('[data-row-key^=\"session:\"][aria-selected=\"true\"]');" +
        "return id && (!row || row.dataset.rowKey === 'session:' + id) ? id : false;" +
        "})()",
    }]);
    if (result !== null) return result === sessionId;
    await delay(150, undefined, { signal });
  }
}

/** 单一主窗口同一时刻只有一个工作面板。切换会话或退出工作区后立即收回浏览器权限。 */
export function createWorkView({ owner, request, token, fromPartition, createView, preload, login = fetch }) {
  let current = null;

  function close(entry = current) {
    if (!entry || current !== entry) return;
    current = null;
    entry.controller.abort();
    entry.page.off("did-start-navigation", entry.navigation);
    entry.page.off("render-process-gone", entry.lost);
    entry.window.off("closed", entry.lost);
    if (entry.view) {
      const { webContents } = entry.view;
      try { entry.view.setVisible(false); } catch {}
      try { entry.window.contentView.removeChildView(entry.view); } catch {}
      try { if (!webContents.isDestroyed()) webContents.close({ waitForBeforeUnload: false }); } catch {}
    }
    if (entry.partition) {
      void entry.partition.closeAllConnections().catch(() => {});
      void entry.partition.clearStorageData().catch(() => {});
    }
  }

  function place(entry) {
    if (!entry.ready) return;
    if (entry.bounds) entry.view.setBounds(entry.bounds);
    entry.view.setVisible(Boolean(entry.bounds));
  }

  function layout(input) {
    const entry = current;
    if (!entry || input?.viewId !== entry.viewId) return false;
    try {
      if (entry.window !== owner()) {
        close(entry);
        return false;
      }
      entry.bounds = null;
      if (input.bounds !== null) {
        const zoom = entry.window.webContents.getZoomFactor();
        const { x, y, width, height } = input.bounds;
        if (![x, y, width, height].every(Number.isFinite)) throw new Error();
        entry.bounds = normalizeDesktopWorkspaceBounds({
          x: x * zoom, y: y * zoom, width: width * zoom, height: height * zoom,
        }, entry.window.getContentSize());
      }
      place(entry);
      return true;
    } catch {
      close(entry);
      return false;
    }
  }

  async function open(input) {
    const win = owner();
    if (!win || ![input?.botId, input?.threadId, input?.sessionId, input?.viewId].every(identity)) return false;
    const { botId, threadId, sessionId, viewId } = input;
    close();
    const controller = new AbortController();
    const entry = { controller, window: win, page: win.webContents, viewId, bounds: null, ready: false };
    current = entry;
    entry.lost = () => close(entry);
    entry.navigation = (event, _url, same, main) => {
      if ((event.isMainFrame ?? main) && !(event.isSameDocument ?? same)) close(entry);
    };
    win.webContents.on("did-start-navigation", entry.navigation);
    win.webContents.on("render-process-gone", entry.lost);
    win.once("closed", entry.lost);
    const timer = setTimeout(entry.lost, 120_000);
    const live = () => entry === current && owner() === win && !controller.signal.aborted;
    try {
      const route = "/api/work/bots/" + encodeURIComponent(botId) + "/threads/" + encodeURIComponent(threadId) + "/view";
      const response = await request(route, {
        method: "POST", body: "{}", signal: controller.signal, redirect: "error",
        headers: { "content-type": "application/json", "x-deepseek-work-view": token },
      });
      if (!response.ok || !live()) {
        await response.body?.cancel();
        return false;
      }
      const grant = await response.json();
      const endpoint = loginEndpoint(grant?.url);
      if (!live() || !endpoint || grant.sessionId !== sessionId) return false;
      const partition = entry.partition = fromPartition("deepseek-work-" + randomUUID());
      isolate(partition, endpoint.origin);
      await partition.setProxy({ mode: "direct" });
      if (!live() || !await signIn(login, endpoint, partition, controller.signal) || !live()) return false;
      const view = entry.view = createView({
        webPreferences: {
          session: partition, preload, additionalArguments: ["--deepseek-work-session=" + sessionId],
          sandbox: true, nodeIntegration: false, contextIsolation: true, webSecurity: true,
          webviewTag: false, devTools: false, allowRunningInsecureContent: false, disableDialogs: true,
          navigateOnDragDrop: false,
        },
      });
      guard(view.webContents, endpoint.origin, () => {
        if (entry !== current) return;
        if (entry.ready && live() && !entry.page.isDestroyed()) {
          try { entry.page.send("work-view:lost", entry.viewId); } catch { /* 主窗口正在关闭 */ }
        }
        close(entry);
      });
      view.setVisible(false);
      view.setBounds(entry.bounds ?? { x: 0, y: 0, width: 440, height: 600 });
      win.contentView.addChildView(view);
      await view.webContents.loadURL(endpoint.origin + "/");
      if (!live() || !await selected(view.webContents, sessionId, controller.signal) || !live()) return false;
      entry.ready = true;
      place(entry);
      return true;
    } catch {
      // 网络、宿主、Cookie 及导航异常均可能携带凭据，IPC 只返回成功状态。
      close(entry);
      return false;
    } finally {
      clearTimeout(timer);
      if (!entry.ready) close(entry);
    }
  }

  function hide(input) {
    if (!current || input?.viewId !== current.viewId) return false;
    close();
    return true;
  }

  return { open, layout, hide, close: () => close() };
}
