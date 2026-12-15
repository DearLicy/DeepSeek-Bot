import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { postDesktopMutationToken } from "./desktop-mutation-token.mjs";
import { createWorkView } from "./work-view.mjs";

const input = { viewId: "view-1", botId: "desk", threadId: "starter:2", sessionId: "session_1" };
const bounds = { x: 30, y: 60, width: 400, height: 600 };
const grant = { url: "http://127.0.0.1:9091/?token=private-token", sessionId: input.sessionId };
function fixture(options = {}) {
  const f = { partitions: [], views: [], requests: [], logins: [], children: [] };
  f.win = Object.assign(new EventEmitter(), {
    webContents: Object.assign(new EventEmitter(), {
      getZoomFactor: () => 1.25, isDestroyed: () => false,
      send: (channel, id) => { f.event = [channel, id]; },
    }),
    getContentSize: () => [800, 640],
    contentView: {
      addChildView: (view) => f.children.push(view),
      removeChildView: (view) => { f.children = f.children.filter((item) => item !== view); },
    },
  });
  f.manager = createWorkView({
    owner: () => f.win, token: "private-main-only", preload: "/test/work-view-preload.cjs",
    request: async (route, init) => {
      f.requests.push({ route, init });
      return Response.json(grant);
    },
    login: async (url, init) => {
      f.logins.push({ url, init });
      return new Response(null, { status: 303, headers: { "set-cookie": "dsh=private-cookie; Path=/; HttpOnly" } });
    },
    fromPartition(name) {
      const session = Object.assign(new EventEmitter(), {
        name, setPermissionCheckHandler(fn) { this.check = fn; }, setPermissionRequestHandler(fn) { this.request = fn; },
        setDevicePermissionHandler(fn) { this.device = fn; },
        webRequest: { onBeforeRequest: (fn) => { session.allowed = (url, resourceType = "xhr") => {
          let allow = false;
          fn({ resourceType, url }, ({ cancel }) => { allow = !cancel; });
          return allow;
        }; } },
        cookies: { set: async (cookie) => { session.cookie = cookie; } },
        async setProxy(value) { this.proxy = value; },
        async closeAllConnections() { this.closed = true; }, async clearStorageData() { this.cleared = true; },
      });
      f.partitions.push(session);
      return session;
    },
    createView({ webPreferences }) {
      const webContents = Object.assign(new EventEmitter(), {
        setWindowOpenHandler(fn) { this.popup = fn; }, async loadURL(url) { this.url = url; },
        isDestroyed() { return Boolean(this.closed); }, close() { this.closed = true; this.emit("destroyed"); },
        async executeJavaScriptInIsolatedWorld(id, [script]) {
          assert.equal(id, 1002);
          assert.ok(!script.code.includes("private-"));
          return runInNewContext(script.code, {
            localStorage: { getItem() { return JSON.stringify({ sessionId: options.selected ?? input.sessionId }); } },
            document: { querySelector: (selector) => selector.includes("aria-selected") ? null : {} },
          });
        },
      });
      const view = { webPreferences, webContents, setVisible(value) { this.visible = value; }, setBounds(value) { this.bounds = value; } };
      f.views.push(view);
      return view;
    },
    ...options,
  });
  return f;
}

test("私有桌面同步只在有独立工作授权时传送", () => {
  const messages = [];
  const child = { postMessage: (m) => messages.push(m) };
  postDesktopMutationToken(child, "owner", "phone", assert.fail);
  postDesktopMutationToken(child, "owner", "phone", assert.fail, "view");
  assert.equal(Object.hasOwn(messages[0], "workViewToken"), false);
  assert.equal(messages[1].workViewToken, "view");
  assert.equal(messages[1].token, "owner");
});

test("必须由主进程重新获取授权，登录凭据、地址和请求头不进入原生页面", async () => {
  const { manager, requests, logins, partitions, views, children } = fixture();
  assert.equal(await manager.open({ ...input, url: "https://example.invalid", token: "forged" }), true);
  assert.equal(requests[0].route, "/api/work/bots/desk/threads/starter%3A2/view");
  assert.equal(requests[0].init.method, "POST");
  assert.equal(requests[0].init.headers["x-deepseek-work-view"], "private-main-only");
  assert.equal(logins[0].url.href, grant.url);
  assert.equal(logins[0].init.redirect, "manual");
  assert.equal(partitions[0].name.startsWith("persist:"), false);
  assert.deepEqual(partitions[0].proxy, { mode: "direct" });
  assert.equal(partitions[0].cookie.httpOnly, true);
  assert.equal(partitions[0].cookie.sameSite, "strict");
  assert.equal(children.length, 1);
  assert.equal(views[0].webContents.url, "http://127.0.0.1:9091/");
  const { session, ...prefs } = views[0].webPreferences;
  assert.equal(session, partitions[0]);
  assert.equal(prefs.sandbox && prefs.contextIsolation && prefs.webSecurity, true);
  assert.equal(prefs.nodeIntegration || prefs.webviewTag || prefs.devTools, false);
  assert.equal(JSON.stringify(prefs).includes("private-"), false);
  assert.equal(views[0].visible, false);
  assert.equal(manager.layout({ viewId: input.viewId, bounds }), true);
  assert.deepEqual(views[0].bounds, { x: 38, y: 75, width: 500, height: 565 });
  assert.equal(views[0].visible, true);
  manager.layout({ viewId: input.viewId, bounds: null });
  assert.equal(views[0].visible, false);
  assert.equal(views[0].webContents.isDestroyed(), false);
  manager.close();
  assert.equal(views[0].webContents.isDestroyed(), true);
  assert.ok(partitions[0].cleared && partitions[0].closed);
});

test("不允许外站、其他回环端口、额外顶层导航、弹窗、下载、设备或嵌入 WebView", async () => {
  const f = fixture();
  assert.equal(await f.manager.open(input), true);
  const p = f.partitions[0];
  assert.equal(p.allowed("ws://127.0.0.1:9091/api/remote.mux", "webSocket"), true);
  assert.equal(p.allowed("http://127.0.0.1:9091/api/session/page"), true);
  for (const url of ["file:///abc", "ws://127.0.0.1:9090", "http://localhost:9091/",
    "https://example.invalid/", "http://localhost@127.0.0.1:9091/"]) {
    assert.equal(p.allowed(url), false);
  }
  assert.equal(p.allowed("http://127.0.0.1:9091/other", "mainFrame"), false);
  assert.equal(p.check(), false);
  assert.equal(p.device(), false);
  p.request(null, "camera", (allowed) => assert.equal(allowed, false));
  const page = f.views[0].webContents;
  assert.deepEqual(page.popup(), { action: "deny" });
  for (const name of ["will-attach-webview", "will-navigate", "will-redirect", "will-frame-navigate", "will-download"]) {
    let blocked = false;
    (name === "will-download" ? p : page).emit(name, { url: "https://example.invalid", preventDefault() { blocked = true; } });
    assert.equal(blocked, true);
  }
  f.manager.close();
});

test("会话不匹配、访问拒绝、登录异常或非回环入口均不展示窗口", async () => {
  const grants = [{ ...grant, sessionId: "different" },
    ...["https://example.invalid/?token=x", "http://127.0.0.1:5000/path?token=z",
      "http://127.0.0.1:5000/?token=z&flag=1", "http://127.0.0.1:5000/#token=z",
      "http://name@127.0.0.1:5000/?token=z", "http://[::1]:5000/?token=z",
    ].map((url) => ({ url, sessionId: input.sessionId }))];
  for (const item of grants) {
    const f = fixture({ request: async () => Response.json(item) });
    assert.equal(await f.manager.open(input), false);
    assert.equal(f.logins.length, 0);
    assert.equal(f.children.length, 0);
  }
  for (const opts of [
    { selected: "different" },
    { request: async () => new Response(null, { status: 403 }) },
    { login: async () => { throw new Error(grant.url); } },
    { login: async () => new Response(null, { status: 303 }) },
  ]) {
    const f = fixture(opts);
    assert.equal(await f.manager.open(input), false);
    assert.equal(f.children.length, 0);
  }
});

test("输入中的路径片段、空身份、无效布局均拒绝", async () => {
  for (const key of ["botId", "threadId", "sessionId", "viewId"]) {
    for (const value of ["", "..", "../other", "a/b", "a?b", null, [], false, "x".repeat(257)]) {
      const f = fixture();
      assert.equal(await f.manager.open({ ...input, [key]: value }), false);
      assert.equal(f.requests.length, 0);
    }
  }
  const f = fixture();
  await f.manager.open(input);
  assert.equal(f.manager.layout({ viewId: input.viewId, bounds: { ...bounds, x: NaN } }), false);
  assert.equal(f.children.length, 0);
});

test("异步打开期间切换面板不能覆盖新会话，隐藏后重新进入使用全新分区", async () => {
  const pending = Promise.withResolvers();
  let calls = 0;
  const f = fixture({ request: () => ++calls === 1 ? pending.promise : Promise.resolve(Response.json(grant)) });
  const first = f.manager.open(input);
  const second = { ...input, viewId: "view-2" };
  assert.equal(await f.manager.open(second), true);
  pending.resolve(Response.json(grant));
  assert.equal(await first, false);
  assert.equal(f.manager.hide(input), false);
  assert.equal(f.manager.layout({ viewId: input.viewId, bounds }), false);
  assert.equal(f.children.length, 1);
  assert.equal(f.manager.hide(second), true);
  assert.equal(await f.manager.open(input), true);
  assert.notEqual(f.partitions[0].name, f.partitions[1].name);
  f.win.webContents.emit("did-start-navigation", { isMainFrame: true, isSameDocument: false });
  assert.equal(f.children.length, 0);
  assert.ok(f.partitions[1].cleared);
});

test("原生预加载仅绑定本机主页面的指定会话，中文设置与 DSH 约定一致", () => {
  const code = readFileSync(new URL("./work-view-preload.cjs", import.meta.url), "utf8");
  for (const [url, isMainFrame, success] of [
    ["http://127.0.0.1:9091/", true, true], ["http://127.0.0.1:9091/", false, false],
    ["https://example.invalid/", true, false], ["http://127.0.0.1:9091/two", true, false],
  ]) {
    const values = {};
    runInNewContext(code, {
      location: new URL(url), process: { isMainFrame, argv: ["--deepseek-work-session=" + input.sessionId] },
      localStorage: { setItem: (key, value) => { values[key] = value; } },
    });
    assert.deepEqual(values, success ? { "dsh.locale": "zh", "dsh.sessions.current": JSON.stringify({ sessionId: input.sessionId }) } : {});
  }
});

test("原生界面进程退出只通知当前面板，正常隐藏不会触发失败提示", async () => {
  const f = fixture();
  assert.equal(await f.manager.open(input), true);
  f.manager.hide(input);
  assert.equal(f.event, undefined);
  const next = { ...input, viewId: "view-2" };
  assert.equal(await f.manager.open(next), true);
  f.views[1].webContents.emit("render-process-gone");
  assert.deepEqual(f.event, ["work-view:lost", next.viewId]);
  assert.equal(f.children.length, 0);
  assert.ok(f.partitions[1].cleared);
});
