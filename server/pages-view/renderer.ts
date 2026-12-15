// 凭据与原生 DSH 页面只在服务端使用。浏览器端没有 DSH 的请求代理，也没有键盘、鼠标或脚本转发。
import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { CdpConnection, type CdpSession } from "../browser/cdp/connection.ts";
import { launchChrome, type ChromeProcess } from "../browser/chrome/launch.ts";
import { sandboxDisabled } from "../browser/chrome/host-setup.ts";
import { openGate, type GateOptions, type GateTarget, type EgressGate } from "../browser/egress/gate.ts";
import { redactSecretsInText } from "../redact.ts";

export type ReadonlyView = { frame(): Promise<Buffer>; close(): Promise<void> };
export type ViewOptions = {
  login: string;
  sessionId: string;
  signal: AbortSignal;
  secret: (text: string) => boolean;
};

export class PreviewError extends Error {
  readonly stage?: keyof typeof waiting;
  counts?: string;
  constructor(message: string, stage?: keyof typeof waiting) {
    super(message);
    this.stage = stage;
  }
}
const invalid = () => new PreviewError("当前 DSH 会话暂时无法安全显示。");
export const validSession = (id: string) => /^[a-zA-Z0-9_.:-]{1,256}$/.test(id) && id !== "." && id !== "..";

export function loginEndpoint(login: string) {
  const url = URL.parse(login);
  if (!url || url.protocol !== "http:" || url.hostname !== "127.0.0.1" || !url.port || url.port === "0" ||
      url.username || url.password || url.pathname !== "/" || url.hash || url.searchParams.size !== 1 ||
      !url.searchParams.get("token") || login.length > 4096) throw invalid();
  return url;
}

// 在 DNS 查询前即拒绝其他目标。包括宿主内网、其他 DSH 环境、模型服务和外网。
export function viewGate(port: number): GateOptions {
  const refuse = (target: GateTarget) => target.host === "127.0.0.1" && target.port === port ? null : "仅限当前会话";
  return {
    refuseName: refuse,
    resolve: async host => host === "127.0.0.1" ? [{ address: host, family: 4 }] : [],
    decide: async (target, addresses) => addresses.length === 1 && addresses[0]?.address === "127.0.0.1"
      ? refuse(target) : "地址已变化",
  };
}

function browserBinary() {
  const named = process.env.OMB_CHROME_PATH?.trim() || process.env.AGENT_BROWSER_EXECUTABLE_PATH?.trim();
  const installed = process.platform === "darwin" ? ["/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"]
    : process.platform === "win32" ? [join(process.env.ProgramFiles ?? "", "Google", "Chrome", "Application", "chrome.exe")]
    : ["/usr/bin/google-chrome", "/usr/bin/chromium", "/usr/lib/chromium/chromium"];
  const executable = (named ? [named] : installed).find(path => isAbsolute(path) && existsSync(path));
  if (!executable) throw new PreviewError("个人服务缺少可用的浏览器。");
  return executable;
}

function browserEnv() {
  const env: NodeJS.ProcessEnv = { LANG: "zh_CN.UTF-8", DO_NOT_TRACK: "1" };
  for (const key of ["PATH", "TMP", "TEMP", "TMPDIR", "SystemRoot", "WINDIR", "ComSpec", "PROGRAMFILES"]) {
    if (process.env[key]) env[key] = process.env[key];
  }
  return env;
}

async function loginCookie(endpoint: URL, signal: AbortSignal) {
  const response = await fetch(endpoint, { redirect: "manual", signal: AbortSignal.any([signal, AbortSignal.timeout(8_000)]) });
  await response.body?.cancel();
  const cookie = response.headers.get("set-cookie")?.split(";", 1)[0] ?? "";
  if (response.status !== 303 || !/^[A-Za-z0-9._-]+=\S+$/.test(cookie) || /[,;]/.test(cookie)) throw invalid();
  const split = cookie.indexOf("=");
  return { name: cookie.slice(0, split), value: cookie.slice(split + 1), url: endpoint.origin + "/",
    path: "/", sameSite: "Strict", httpOnly: true };
}

// 通过 Chromium 的私有管道及隔离环境读取锁定版 ConversationContent 的真实会话标记。
// 固定尺寸禁止任意截图坐标。裁剪范围之外的工作区、目录、面板、输入框、弹窗全部隐藏。
function snapshotExpression(endpoint: URL, sessionId: string) {
  const content = '[data-conversation-content][data-conversation-region="chat"][data-conversation-variant="main"]' +
    '[data-content-phase="active"][data-conversation-session="' + sessionId + '"]';
  const scope = content + ' [data-conversation-scroll]';
  // :has() 相对当前节点求值，若放入「会话容器 滚动区域」，容器自身及其中的祖先就会被一起隐藏。
  // 先核对完整会话，再只标记它的滚动区，祖先节点无需知道滚动区是第几层子节点。
  const marker = "[data-dsb-view-region]";
  const css = [
    'body *:not(:has(' + marker + ')):not(' + marker + '):not(' + marker + ' *) { opacity: 0 !important; }',
    '[data-conversation-content]:not(' + content + '), [data-composer-seat], [role="dialog"], [role="menu"],',
    'iframe, object, embed, img, canvas, video, input, textarea, [contenteditable=true] { opacity: 0 !important; }',
  ].join("\n");
  return `(() => {
    if (location.href !== ${JSON.stringify(endpoint.origin + "/")}) return "location";
    const expected = ${JSON.stringify(sessionId)};
    if (JSON.parse(localStorage.getItem("dsh.sessions.current") || "{}").sessionId !== expected) return "selection";
    const bodies = document.querySelectorAll(${JSON.stringify(scope)});
    if (bodies.length !== 1) {
      const contents = [...document.querySelectorAll("[data-conversation-content]")];
      if (!contents.length) return "loading";
      const selected = contents.filter(node => node.getAttribute("data-conversation-session") === expected);
      if (!selected.length) return "session";
      const main = selected.find(node => node.dataset.conversationVariant === "main");
      if (!main) return "variant";
      if (main.dataset.contentPhase !== "active") return "phase";
      return "container";
    }
    const body = bodies[0];
    // 原版滚动区会同时挂载多个视图。聊天视图可以带有多个子流程，不能靠内部列的数量定位会话。
    if (body.closest("[data-conversation-content]")?.dataset.conversationSession !== expected ||
        body.querySelector("[data-conversation-content], [data-conversation-session]")) return "conversation";
    if (!body.hasAttribute("data-dsb-view-region")) {
      for (const node of document.querySelectorAll("[data-dsb-view-region]")) node.removeAttribute("data-dsb-view-region");
      body.setAttribute("data-dsb-view-region", "");
    }
    if (document.querySelectorAll("[data-dsb-view-region]").length !== 1) return "isolation";
    if (!globalThis.sheet || !globalThis.sheet.isConnected) {
      globalThis.sheet = document.createElement("style");
      globalThis.sheet.textContent = ${JSON.stringify(css)};
      document.head.appendChild(globalThis.sheet);
      return "prepare";
    }
    if (!globalThis.sheet.sheet || globalThis.sheet.sheet.cssRules.length !== 2) return "style";
    if (!body.checkVisibility({ opacityProperty: true })) return "visibility";
    const rect = body.getBoundingClientRect();
    const x = Math.ceil(Math.max(0,rect.x)), y = Math.ceil(Math.max(0,rect.y));
    const width = Math.floor(Math.min(innerWidth,rect.right))-x, height = Math.floor(Math.min(innerHeight,rect.bottom))-y;
    const views = [...body.children].filter(node => !node.matches("[data-composer-seat]"));
    if (document.hidden) return "hidden";
    if (!views.length) return "absent";
    // display: contents 本身不生成布局框。此时只检验其中实际可见的内容。
    const readable = views.some(node => [node, ...node.querySelectorAll("*")].some(child =>
      child.checkVisibility({ opacityProperty: true, visibilityProperty: true }) && child.innerText?.trim()));
    if (!readable) return body.querySelector("[data-chat-flow]") ? "empty" : "blank";
    const text = body.innerText.trim();
    if (!text || text.length > 250000 || width < 220 || height < 120 || width > 900 || height > 1200) return "bounds";
    return { text, clip: { x, y, width, height, scale: 1 } };
  })()`;
}

type Snapshot = { text: string; clip: { x: number; y: number; width: number; height: number; scale: number } };
const waiting = {
  location: "页面地址", selection: "会话选择", container: "会话容器", conversation: "聊天内容",
  loading: "组件载入", session: "会话编号", variant: "主会话区域", phase: "就绪状态",
  hidden: "前台状态", absent: "内容视图", blank: "内容载入",
  isolation: "独立范围", prepare: "隐藏侧栏", style: "隔离样式", visibility: "区域可见性",
  empty: "对话文字", bounds: "区域尺寸", execution: "页面读取", stable: "画面稳定性",
};
async function capture(page: CdpSession, contextId: number, expression: string, check: (text: string) => boolean, signal: AbortSignal) {
  let pending: keyof typeof waiting = "execution";
  const inspect = async () => {
    signal.throwIfAborted();
    const answer = await page.send<{ result: { value?: Snapshot | keyof typeof waiting } }>("Runtime.evaluate",
      { expression, contextId, returnByValue: true }, { readOnly: true });
    const row = answer.result.value;
    if (!row || typeof row === "string") {
      pending = row && Object.hasOwn(waiting, row) ? row : "execution";
      return;
    }
    if (check(row.text) || redactSecretsInText(row.text) !== row.text ||
        /(?:127\.0\.0\.1|\[::1\]|localhost):\d+|[?&](?:token|access_token)=|\bbearer\s+\S{6,}/i.test(row.text)) throw invalid();
    return row;
  };
  const until = Date.now() + 18_000;
  while (Date.now() < until) {
    const before = await inspect();
    if (before) {
      pending = "stable";
      const { data } = await page.send<{ data: string }>("Page.captureScreenshot",
        { format: "png", clip: before.clip, fromSurface: true, captureBeyondViewport: false }, { readOnly: true });
      // 仅在截图前后显示同一会话、内容和位置时发出，切换中的半帧一律丢弃。
      const after = await inspect();
      if (after && before.text === after.text && JSON.stringify(before.clip) === JSON.stringify(after.clip) &&
          data.startsWith("iVBORw0KGgo") && data.length < 4_000_000) return Buffer.from(data, "base64");
    }
    await delay(125, undefined, { signal });
  }
  throw new PreviewError("未能核对原生对话的" + waiting[pending] + "。", pending);
}

export async function openReadonlyView(options: ViewOptions): Promise<ReadonlyView> {
  const { login, sessionId, signal } = options;
  if (!validSession(sessionId)) throw invalid();
  signal.throwIfAborted();
  const endpoint = loginEndpoint(login);
  const executablePath = browserBinary();
  const cookie = await loginCookie(endpoint, signal);
  const directory = await mkdtemp(join(tmpdir(), "deepseek-dsh-view-"));
  let chrome: ChromeProcess | undefined;
  let gate: EgressGate | undefined;
  let connection: CdpConnection | undefined;
  let closing: Promise<void> | undefined;
  const close = () => closing ??= (async () => {
    signal.removeEventListener("abort", stop);
    await gate?.close().catch(() => {});
    await connection?.root.send("Browser.close", {}, { timeoutMs: 600 }).catch(() => {});
    connection?.close();
    await chrome?.close(500).catch(() => {});
    await rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }).catch(() => {});
  })();
  const stop = () => { void close(); };
  try {
    signal.throwIfAborted();
    gate = await openGate(viewGate(Number(endpoint.port)));
    signal.throwIfAborted();
    chrome = await launchChrome({
      userDataDir: directory, host: "server", mode: "headless", egressPort: gate.port, locale: "zh-CN",
      viewport: { width: 500, height: 800 }, executablePath, env: browserEnv(), handshakeTimeoutMs: 15_000,
      sandbox: !sandboxDisabled(process.env),
    }).catch(() => { throw new PreviewError("个人服务的隔离浏览器未能启动。"); });
    signal.throwIfAborted();
    signal.addEventListener("abort", stop, { once: true });
    connection = new CdpConnection(chrome.transport, { defaultTimeoutMs: 8_000 });
    const root = connection.root;
    await root.send("Browser.setDownloadBehavior", { behavior: "deny" });
    await root.send("Storage.setCookies", { cookies: [cookie] });
    const { targetId } = await root.send<{ targetId: string }>("Target.createTarget", { url: "about:blank" });
    const attached = await root.send<{ sessionId: string }>("Target.attachToTarget", { targetId, flatten: true });
    const page = connection.session(attached.sessionId);
    if (!page || page.kind !== "page") throw invalid();
    await page.send("Page.enable");
    await page.send("Page.bringToFront");
    await page.send("Emulation.setFocusEmulationEnabled", { enabled: true });
    await page.send("Emulation.setDeviceMetricsOverride", { width: 500, height: 800, deviceScaleFactor: 1, mobile: false });
    const counters = { socket: 0, handshake: 0, messages: 0, closed: 0, rejected: 0, failed: 0 };
    if (process.env.GITHUB_ACTIONS === "true") {
      // 仅统计事件数量。禁止保留或输出请求地址、原文、凭据、会话及浏览器异常。
      page.on("Network.webSocketCreated", () => counters.socket++);
      page.on("Network.webSocketHandshakeResponseReceived", () => counters.handshake++);
      page.on("Network.webSocketFrameReceived", () => counters.messages++);
      page.on("Network.webSocketClosed", () => counters.closed++);
      page.on("Network.responseReceived", ({ response }) => {
        if (Number((response as { status?: number })?.status) >= 400) counters.rejected++;
      });
      page.on("Network.loadingFailed", () => counters.failed++);
      await page.send("Network.enable");
    }
    const worldName = "deepseek-session-preview";
    const source = `if (window === top && location.href === ${JSON.stringify(endpoint.origin + "/")}) {
      localStorage.setItem("dsh.locale", "zh");
      localStorage.setItem("dsh.sessions.current", ${JSON.stringify(JSON.stringify({ sessionId }))});
    }`;
    await page.send("Page.addScriptToEvaluateOnNewDocument", { worldName, source });
    const loaded = page.waitFor("Page.domContentEventFired", { timeoutMs: 16_000 });
    const [{ frameId, errorText }] = await Promise.all([
      page.send<{ frameId: string; errorText?: string }>("Page.navigate", { url: endpoint.origin + "/" }), loaded,
    ]);
    if (!frameId || errorText) throw invalid();
    const { executionContextId } = await page.send<{ executionContextId: number }>("Page.createIsolatedWorld", { frameId, worldName });
    const expression = snapshotExpression(endpoint, sessionId);
    const check = (text: string) => text.includes(cookie.value) || text.includes(endpoint.searchParams.get("token")!) || options.secret(text);
    return { close, frame: async () => {
      try {
        return await capture(page, executionContextId, expression, check, signal);
      } catch (error) {
        if (error instanceof PreviewError && process.env.GITHUB_ACTIONS === "true") error.counts = JSON.stringify(counters);
        throw error;
      }
    } };
  } catch (error) {
    await close();
    throw error instanceof PreviewError ? error : invalid();
  }
}
