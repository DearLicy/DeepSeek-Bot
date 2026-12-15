import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { sha256 } from "../../packages/plugin-sdk/index.ts";
import { createPluginStore, type PluginContext } from "../../shared/plugins/store.ts";
import type { PluginAction, PluginResponse } from "../../shared/plugins/types.ts";
import { createPluginStorage } from "./storage.ts";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const local = {
  format: 1, id: "weekly-x", version: "1.0.0", name: "小组周报", author: "开发组", description: "生成周报草稿",
  settings: [{ key: "who", label: "收件人", initial: "组长" }],
  commands: [{ target: "draft", label: "写周报", template: "给{{who}}写周报。" }],
};
const upgrade = {
  ...local, format: 2, version: "2.0.0", permissions: ["draft"], platforms: ["desktop", "server", "pages"],
  commands: [{ target: "draft", label: "写周报", template: "向{{recipient}}汇报。" }],
  settings: [{ key: "recipient", label: "汇报对象", initial: "组长", choices: ["组长", "负责人"] }],
  migrations: [{ from: "who", to: "recipient", values: { 经理: "负责人" } }],
};
const importAction = (manifest: unknown) => ({ type: "import", manifest: JSON.stringify(manifest) } as const);
const index = "https://plugins.example.org/catalog.json";
const other = "https://mirror.example.org/catalog.json";

function fixture(options: Partial<Parameters<typeof createPluginStore>[0]> = {}) {
  const dir = mkdtempSync(join(tmpdir(), "bot-plugins-"));
  dirs.push(dir);
  const storage = createPluginStorage(dir);
  const ctx: PluginContext = { owner: "owner", botId: "bot", threadId: "thread", authorized: () => true };
  const store = createPluginStore({ storage, host: "server", request: vi.fn(), ...options });
  const read = () => store.read(ctx);
  async function submit(action: PluginAction, revision?: number) {
    return store.submit(ctx, { revision: revision ?? (await read()).revision, action });
  }
  async function confirm(preview: PluginResponse) {
    expect(preview.preview).toBeDefined();
    expect(preview.result).toBeUndefined();
    return submit({ type: "confirm", token: preview.preview!.token }, preview.snapshot.revision);
  }
  async function install(id: string, workspace = false) {
    return confirm(await submit({ type: "install", id, workspace }));
  }
  return { storage, ctx, store, read, submit, confirm, install, dir };
}

it("跨端沿用内置目录，批准预览后才写入 SQLite，重新打开仍按原助手和工作区生效", async () => {
  const { ctx, submit, read, dir, confirm } = fixture();
  const initial = await read();
  expect(initial.builtin.filter(plugin => plugin.team)).toHaveLength(3);
  expect(initial.builtin.filter(plugin => !plugin.team).length).toBeGreaterThanOrEqual(12);
  const action = { type: "install", id: "bot-review", workspace: true } as const;
  await expect(submit(action)).rejects.toMatchObject({ status: 409 });
  ctx.workspace = "1".repeat(64);
  const preview = await submit(action);
  expect(preview.preview).toMatchObject({ source: "内置目录", permissions: ["work"], sha256: expect.stringMatching(/^[a-f0-9]{64}$/) });
  expect(await read()).toMatchObject({ revision: 0, installed: [] });
  const saved = await confirm(preview);
  expect(saved.snapshot).toMatchObject({ revision: 1, available: [action.id] });
  const reopened = createPluginStore({ storage: createPluginStorage(dir), host: "desktop", request: vi.fn() });
  expect(await reopened.read(ctx)).toMatchObject({ host: "desktop", available: [action.id] });
  ctx.workspace = "2".repeat(64);
  expect((await reopened.read(ctx)).available).toEqual([]);
  const command = { type: "run", id: action.id, command: 0 } as const;
  await expect(submit(command)).rejects.toMatchObject({ status: 403 });
  ctx.botId = "new-bot";
  await submit({ type: "bind", id: action.id, workspace: false });
  expect((await confirm(await submit(command))).result).toMatchObject({ kind: "work" });
  ctx.botId = "bot";
  expect((await read()).available).toEqual([]);
});

it("格式 1 设置升级时先显示迁移值，保留旧版本配置，锁定和非法映射均不覆盖原记录", async () => {
  const { submit, confirm, read } = fixture();
  const id = local.id;
  await confirm(await submit(importAction(local)));
  await submit({ type: "configure", id, config: { who: "经理" } });
  await submit({ type: "pin", id, pinned: true });
  await expect(submit(importAction(upgrade))).rejects.toThrow(/锁定/);
  await submit({ type: "pin", id, pinned: false });
  const before = await read();
  // 新增字段而未声明迁移规则时，只预览新字段默认值，旧设置在确认前保持不变。
  const defaults = await submit(importAction({ ...upgrade, migrations: undefined }));
  expect(defaults.preview?.config).toEqual({ recipient: "组长" });
  expect(await read()).toEqual(before);
  // 显式迁移却未转换旧值，旧的“经理”不在新版的选项中，必须拒绝。
  await expect(submit(importAction({ ...upgrade, migrations: [{ from: "who", to: "recipient" }] }))).rejects.toMatchObject({ status: 400 });
  await expect(submit({ type: "configure", id, config: { other: "多余字段" } })).rejects.toMatchObject({ status: 400 });
  const update = await submit(importAction(upgrade));
  expect(update.preview?.config).toEqual({ recipient: "负责人" });
  expect(await read()).toEqual(before);
  const after = (await confirm(update)).snapshot.installed[0];
  expect(after).toMatchObject({ plugin: { version: "2.0.0" }, previous: { config: { who: "经理" } } });
  await submit({ type: "configure", id, config: { recipient: "组长" } });
  const previous = await submit({ type: "rollback", id });
  expect(previous.preview?.config).toEqual({ who: "经理" });
  expect((await confirm(previous)).snapshot.installed[0]).toMatchObject({ plugin: local, config: { who: "经理" } });
  const command = { type: "run", id, command: 0 } as const;
  expect((await confirm(await submit(command))).result?.text).toBe("给经理写周报。");
  await submit({ type: "enable", id, enabled: false });
  await expect(submit(command)).rejects.toMatchObject({ status: 403 });
  await submit({ type: "enable", id, enabled: true });
  expect((await submit({ type: "remove", id })).snapshot.installed).toEqual([]);
});

it("依赖的版本、启停和适用范围必须满足，冲突时不能强行安装或移除", async () => {
  const { ctx, install, submit, read } = fixture();
  const id = "bot-review";
  await expect(install("bot-release")).rejects.toThrow(/需要安装/);
  ctx.workspace = "a".repeat(64);
  await install(id, true);
  await expect(install("bot-release")).rejects.toThrow(/范围/);
  await install("bot-release", true);
  await expect(submit({ type: "remove", id })).rejects.toThrow(/卸载/);
  await expect(submit({ type: "enable", id, enabled: false })).rejects.toThrow(/停用/);
  await expect(submit(importAction({ ...upgrade, conflicts: [id] }))).rejects.toThrow(/冲突/);
  expect((await read()).revision).toBe(2);
});

it("表单、预设、卡片、主题、团队及触发器仅在确认后返回对应声明，操作不写注册表", async () => {
  const { install, read, submit, confirm } = fixture({ host: "browser" });
  for (const id of ["bot-writer", "bot-notes", "bot-reading", "team-engineering", "bot-weekly"]) await install(id);
  const before = await read();
  const cases: [PluginAction, object][] = [
    [{ type: "run", id: "bot-writer", command: 1, values: { reader: "老师" } }, { kind: "draft", text: expect.stringContaining("老师") }],
    [{ type: "preset", id: "bot-writer", preset: 1 }, { kind: "draft", text: expect.stringContaining("客户") }],
    [{ type: "card", id: "bot-notes", card: 0 }, { kind: "card", command: 0 }],
    [{ type: "theme", id: "bot-reading" }, { kind: "theme", theme: { mode: "system" } }],
    [{ type: "team", id: "team-engineering" }, { kind: "team", team: expect.any(Array) }],
    [{ type: "routine", id: "bot-weekly", trigger: 0 }, { kind: "routine", target: "work", trigger: { type: "event" }, steps: expect.any(Array) }],
  ];
  for (const [action, expected] of cases) {
    const preview = await submit(action);
    expect(preview.preview?.result).toMatchObject(expected);
    expect((await confirm(preview)).result).toEqual(preview.preview?.result);
  }
  await expect(submit({ type: "team", id: "bot-writer" })).rejects.toMatchObject({ status: 403 });
  await expect(submit({ type: "card", id: "bot-notes", card: 7 })).rejects.toMatchObject({ status: 400 });
  expect(await read()).toEqual(before);
});

it("预览令牌只能由同一设备、助手、线程和工作区确认一次，过期或切换服务时失效", async () => {
  let now = 1_000;
  const { ctx, store, submit, confirm, install } = fixture({ now: () => now });
  await install("bot-notes");
  const action = { type: "run", id: "bot-notes", command: 0 } as const;
  const preview = await submit(action);
  const body = { revision: 1, action: { type: "confirm", token: preview.preview!.token } };
  for (const change of [{ owner: "other" }, { botId: "other" }, { threadId: "other" }, { workspace: "b".repeat(64) }]) {
    await expect(store.submit({ ...ctx, ...change }, body)).rejects.toMatchObject({ status: 409 });
  }
  const original = preview.preview!.result!.text;
  preview.preview!.result!.text = "伪造的内容";
  expect((await confirm(preview)).result?.text).toBe(original);
  await expect(confirm(preview)).rejects.toMatchObject({ status: 409 });
  const expired = await submit(action);
  now += 300_000;
  await expect(confirm(expired)).rejects.toMatchObject({ status: 409 });
  const beforeClear = await submit(action);
  store.clear();
  await expect(confirm(beforeClear)).rejects.toMatchObject({ status: 409 });
});

it("拒绝可执行声明、保留标识、伪造来源、跨端越权和宿主凭据", async () => {
  const marker = "宿主的测试凭据";
  const { ctx, store, submit, read, storage } = fixture({ secret: text => text.includes(marker) });
  const manifests = [
    { ...local, id: "bot-review" },
    { ...local, code: "不允许加载脚本" },
    { ...local, source: { index, sha256: "1".repeat(64) } },
    { ...local, description: marker },
    { ...local, description: "Bearer " + "a".repeat(18) },
    { ...local, description: "https://user:sample@example.org/" },
    { ...upgrade, permissions: ["draft", "work"] },
  ];
  for (const manifest of manifests) await expect(submit(importAction(manifest))).rejects.toMatchObject({ status: 400 });
  await expect(submit(importAction({ ...upgrade, platforms: ["desktop"] }))).rejects.toMatchObject({ status: 409 });
  await expect(submit({ type: "source", index: "https://example.org/" + encodeURIComponent(marker) + "/index.json" }))
    .rejects.toMatchObject({ status: 400 });
  await expect(store.submit(ctx, { revision: 0, action: { type: "install", id: "bot-review", botId: "other" } }))
    .rejects.toMatchObject({ status: 400 });
  await expect(store.submit(ctx, { revision: 0, action: { type: "shell" } })).rejects.toMatchObject({ status: 400 });
  expect(await storage.read()).toBeNull();
  ctx.authorized = () => false;
  await expect(read()).rejects.toMatchObject({ status: 403 });
  await expect(submit(importAction(local), 0)).rejects.toMatchObject({ status: 403 });
});

it("服务器不会执行依赖仅在桌面可用的声明", async () => {
  const { storage, ctx, submit, confirm, read } = fixture({ host: "desktop" });
  await confirm(await submit(importAction({ ...upgrade, platforms: ["desktop"] })));
  const id = "dependent";
  await confirm(await submit(importAction({ ...local, id, requires: [{ id: local.id, minVersion: "1.0.0" }] })));
  expect((await read()).available).toContain(id);
  const server = createPluginStore({ storage, host: "server", request: vi.fn() });
  expect((await server.read(ctx)).available).toEqual([]);
  await expect(server.submit(ctx, { revision: 2, action: { type: "run", id, command: 0 } })).rejects.toMatchObject({ status: 403 });
});

it("两个窗口并发提交同一修订时只写入一份，损坏的数据保留原样", async () => {
  const { ctx, store, storage, read, dir } = fixture();
  const second = createPluginStore({ storage: createPluginStorage(dir), host: "server", request: vi.fn() });
  const attempts = await Promise.allSettled([store, second].map((window, i) =>
    window.submit(ctx, { revision: 0, action: { type: "source", index: i ? other : index } })));
  expect(attempts.filter(result => result.status === "fulfilled")).toHaveLength(1);
  expect(attempts.find(result => result.status === "rejected")).toMatchObject({ reason: { status: 409 } });
  expect((await read()).sources).toHaveLength(1);
  const old = await storage.read();
  const corrupted = '{"format":1,';
  expect(await storage.replace(old, corrupted, () => false)).toBe(false);
  expect(await storage.replace(old, corrupted, () => true)).toBe(true);
  await expect(read()).rejects.toMatchObject({ status: 503 });
  await expect(store.submit(ctx, { revision: 1, action: { type: "source", index } })).rejects.toMatchObject({ status: 503 });
  expect(await storage.read()).toBe(corrupted);
});

it("数据库被替换时，即使修订号相同也拒绝旧预览。重复的持久化字段不自动修复", async () => {
  const { install, submit, confirm, storage, read } = fixture();
  await install("bot-notes");
  const preview = await submit({ type: "run", id: "bot-notes", command: 0 });
  const previous = (await storage.read())!;
  const changed = previous.replace('"enabled":true', '"enabled":false');
  expect(await storage.replace(previous, changed, () => true)).toBe(true);
  await expect(confirm(preview)).rejects.toMatchObject({ status: 409 });
  const duplicate = changed.replace('"revision":1', '"revision":1,"revision":2');
  expect(await storage.replace(changed, duplicate, () => true)).toBe(true);
  await expect(read()).rejects.toMatchObject({ status: 503 });
  expect(await storage.read()).toBe(duplicate);
});

it("额外源须明确添加，验证目录版本和原文件字节，升级时不可偷偷换源", async () => {
  const raw = JSON.stringify(local, null, 2) + "\n";
  const data = new TextEncoder().encode(raw);
  const hash = await sha256(data);
  const { name, id, version, description, author } = local;
  const entry = { name, id, version, description, author, file: "plugins/weekly.json", bytes: data.length, sha256: hash };
  let payload = raw;
  const request = vi.fn(async (url: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
    expect(init).toMatchObject({ credentials: "omit", redirect: "error", referrerPolicy: "no-referrer", cache: "no-store" });
    expect(init?.headers).toBeUndefined();
    if (String(url) === index) return Response.json({ format: 1, plugins: [entry] });
    expect(String(url)).toBe("https://plugins.example.org/plugins/weekly.json");
    return new Response(payload);
  });
  const { submit, confirm, read } = fixture({ request });
  const download = { type: "download", index, id, version, sha256: hash } as const;
  for (const blocked of ["http://example.org/index.json", "https://localhost/index.json", "https://127.0.0.1/i.json",
    "https://private.lan/i.json", "https://username@example.org/i.json", index + "?q=a", index + "#x"]) {
    await expect(submit({ type: "source", index: blocked })).rejects.toMatchObject({ status: 400 });
  }
  await expect(submit(download)).rejects.toMatchObject({ status: 400 });
  expect(request).not.toHaveBeenCalled();
  await submit({ type: "source", index });
  await submit({ type: "source", index: other });
  expect((await read()).sources).toEqual([index, other]);
  await expect(submit({ type: "source", index })).rejects.toMatchObject({ status: 400 });
  expect((await submit({ type: "catalog", index })).releases).toEqual([{ name, id, version, description, author, sha256: hash }]);
  await expect(submit({ ...download, sha256: "0".repeat(64) })).rejects.toMatchObject({ status: 409 });
  payload = raw.replace("小组周报", "虚假周报");
  await expect(submit(download)).rejects.toMatchObject({ status: 502 });
  payload = raw;
  const preview = await submit(download);
  expect(preview.preview).toMatchObject({ source: index, sha256: hash });
  const item = (await confirm(preview)).snapshot.installed[0];
  expect(item.source).toEqual({ index, sha256: hash });
  await expect(submit(importAction(upgrade))).rejects.toThrow(/来源/);
  await expect(submit({ type: "source", index, remove: true })).rejects.toMatchObject({ status: 409 });
  await submit({ type: "remove", id });
  expect((await submit({ type: "source", index, remove: true })).snapshot.sources).toEqual([other]);
});

it("下载期间撤销权限时立即停止后续操作，远端错误不回显异常正文", async () => {
  let allowed = true;
  let fail = false;
  const request: typeof fetch = async () => {
    if (fail) throw new Error("不应回显");
    allowed = false;
    return Response.json({ format: 1, plugins: [] });
  };
  const { ctx, submit } = fixture({ request });
  ctx.authorized = () => allowed;
  await submit({ type: "source", index });
  await expect(submit({ type: "catalog", index })).rejects.toMatchObject({ status: 403 });
  allowed = true;
  fail = true;
  await expect(submit({ type: "catalog", index })).rejects.toMatchObject({ status: 502, message: expect.not.stringContaining("不应回显") });
});
