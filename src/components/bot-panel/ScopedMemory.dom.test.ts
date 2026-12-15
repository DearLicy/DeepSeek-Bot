// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { ScopedNotes, ScopeRequest } from "../../../shared/memory-scopes";
import { memoryScopes } from "../../../shared/memory-scopes";
import { setRelayLink } from "@/lib/relay-server";
import { AUTOSAVE_MS } from "./MemoryText";
import { ScopedMemoryFields } from "./ScopedMemory";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let host: HTMLDivElement, root: Root, notes: ScopedNotes, requests: ScopeRequest[];
const bot = { id: "A", threadId: "T", color: "green" as const, busy: false };
const reply = (status: number, value: unknown) => new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json" } });
let conflict: boolean;

beforeEach(() => {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  requests = [];
  conflict = false;
  notes = {
    project: "文档",
    channels: [{ id: "room", name: "研发", audience: "current", count: 2 }],
    scopes: memoryScopes.map(scope => ({
      scope, enabled: true, revision: "original", changes: [], shares: [],
      doc: { path: scope, text: "仅本人可见，公开说明", hash: "before", exists: true },
    })),
  };
  vi.useFakeTimers({ shouldAdvanceTime: true });
  vi.stubGlobal("fetch", vi.fn(async (_path: string, init?: RequestInit) => {
    if (init?.method === "PATCH") {
      const request = JSON.parse(String(init.body)) as ScopeRequest;
      requests.push(request);
      if (conflict) return reply(409, { error: "已变更" });
      const row = notes.scopes.find(item => item.scope === request.scope)!;
      if (request.action === "share") row.shares = [{ channelId: request.channelId, excerpt: request.excerpt }];
      if (request.action === "revoke") row.shares = [];
      if (request.action === "disable") row.enabled = false;
      if (request.action === "save" || request.action === "erase") {
        row.doc.text = request.action === "save" ? request.text : "";
        row.doc.hash = "updated";
      }
      row.revision += "-next";
      row.changes.unshift({ action: request.action, at: Date.now(), source: "此会话" });
    }
    return reply(200, notes);
  }));
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  setRelayLink(null);
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const settle = () => act(async () => { for (let i = 0; i < 3; i++) await new Promise(resolve => setTimeout(resolve, 0)); });
async function show() {
  await act(async () => { root.render(createElement(ScopedMemoryFields, { bot, children: "原版" })); });
  await settle();
}
const find = (query: string) => host.querySelector<HTMLElement>(query)!;
const click = async (query: string) => { await act(async () => find(query).click()); await settle(); };
const type = (query: string, text: string) => act(() => {
  const node = find(query);
  Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(node, text);
  node.dispatchEvent(new Event("input", { bubbles: true }));
});
const save = async () => { await act(async () => { vi.advanceTimersByTime(AUTOSAVE_MS + 10); }); await settle(); };

it("原生编辑框展示四种范围，按修改版本自动保存，停用保留正文并可追溯", async () => {
  await show();
  expect(host.querySelectorAll("[data-memory-scope]")).toHaveLength(4);
  expect(host.textContent).toContain("文档");
  type('[data-notes-scope="bot"] textarea', "编辑完毕");
  await save();
  expect(requests).toEqual([{ action: "save", scope: "bot", revision: "original", text: "编辑完毕" }]);
  await click('button[aria-label="使用Bot 记忆"]');
  expect(requests[1]).toMatchObject({ action: "disable", scope: "bot", revision: "original-next" });
  expect((find('[data-notes-scope="bot"] textarea') as HTMLTextAreaElement).value).toBe("编辑完毕");
  await click('button[aria-label="Bot 记忆变更记录"]');
  expect(host.textContent).toContain("停用 · 此会话");
});

it("选择频道后只能共享明确指定的原文，能看到并撤销该授权", async () => {
  await show();
  await click('button[aria-label="共享项目记忆"]');
  const select = find('select[aria-label="选择共享频道"]') as HTMLSelectElement;
  act(() => {
    select.value = "room";
    select.dispatchEvent(new Event("change", { bubbles: true }));
  });
  const submit = Array.from(host.querySelectorAll("button")).find(button => button.textContent === "确认共享")!;
  type('textarea[aria-label="要共享的原文"]', "其他文字");
  expect(submit.disabled).toBe(true);
  type('textarea[aria-label="要共享的原文"]', "公开说明");
  expect(submit.disabled).toBe(false);
  await act(async () => submit.click());
  await settle();
  expect(requests).toEqual([{ scope: "project", revision: "original", action: "share", channelId: "room", audience: "current", excerpt: "公开说明" }]);
  const revoke = Array.from(host.querySelectorAll("button")).find(button => button.textContent === "取消共享")!;
  await act(async () => revoke.click());
  await settle();
  expect(requests[1]).toMatchObject({ scope: "project", action: "revoke", channelId: "room" });
});

it("异地编辑冲突时仍保留草稿", async () => {
  await show();
  conflict = true;
  const selector = '[data-notes-scope="thread"] textarea';
  type(selector, "保留此草稿");
  await save();
  expect(host.textContent).toContain("记忆或工作区已变更");
  expect((find(selector) as HTMLTextAreaElement).value).toBe("保留此草稿");
});

it("切换配对宿主后不把旧草稿送给新宿主", async () => {
  await show();
  type('[data-notes-scope="global"] textarea', "旧主机笔记");
  const fetch = vi.fn(async () => reply(200, {}));
  setRelayLink({ fetch, close: vi.fn() });
  await save();
  expect(requests).toHaveLength(0);
  expect(fetch).not.toHaveBeenCalled();
  expect(host.textContent).toContain("未能更新记忆");
});
