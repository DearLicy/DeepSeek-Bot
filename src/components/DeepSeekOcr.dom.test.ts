// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { DeepSeekOcr, useDeepSeekOcrMenuItem } from "./DeepSeekOcr";

const state = vi.hoisted(() => ({ enabled: true, admin: true, configured: true, revision: "first", request: vi.fn() }));
vi.mock("@/lib/use-owner-or-admin", () => ({ useOwnerOrAdmin: () => state.admin }));
vi.mock("@/state/store-select", () => ({
  useStoreSelector: (select: (data: unknown) => unknown) => select({ config: { deepseek: { configured: state.configured, revision: state.revision } } }),
}));
vi.mock("@/state/api", () => ({ api: state.request, ApiError: class extends Error {} }));

let root: Root, host: HTMLDivElement;
const onText = vi.fn();
function Menu() {
  const item = useDeepSeekOcrMenuItem();
  return item && createElement("button", { "data-menu-key": item.key, disabled: item.disabled, onClick: item.onSelect }, item.label);
}
async function draw(draftId = "draft-1", append: (value: string) => void = onText) {
  await act(async () => {
    root.render(createElement(DeepSeekOcr, { enabled: state.enabled, draftId, onText: append }, createElement(Menu)));
  });
}
const picker = () => host.querySelector<HTMLInputElement>('input[type="file"]');
async function select(file: File) {
  const field = picker()!;
  Object.defineProperty(field, "files", { configurable: true, value: [file] });
  await act(async () => { field.dispatchEvent(new Event("change", { bubbles: true })); });
}

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  Object.assign(state, { enabled: true, admin: true, configured: true, revision: "first" });
  state.request.mockReset();
  onText.mockReset();
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

it("只有已配置的官方渠道和管理员看到入口，打开菜单不发起识别", async () => {
  for (const key of ["enabled", "admin", "configured"] as const) {
    state[key] = false;
    await draw();
    expect(picker()).toBeNull();
    expect(host.querySelector("button")).toBeNull();
    state[key] = true;
  }
  await draw();
  const choose = vi.spyOn(picker()!, "click").mockImplementation(() => {});
  host.querySelector<HTMLButtonElement>('[data-menu-key="deepseek-ocr"]')!.click();
  expect(choose).toHaveBeenCalledOnce();
  expect(state.request).not.toHaveBeenCalled();
});

it("主动选择后原样传送字节，避免传送本地文件名，识别结果只写进草稿", async () => {
  await draw();
  const file = new File(["文档"], "私密名.PDF");
  state.request.mockResolvedValue({ text: "中文正文", truncated: true, revision: "first" });
  await select(file);
  expect(state.request).toHaveBeenCalledOnce();
  const [url, options] = state.request.mock.calls[0]!;
  expect(url).toBe("/api/deepseek/ocr");
  expect(options.body).toBe(file);
  expect(options.headers).toEqual({ "content-type": "application/octet-stream", "x-omb-ocr-format": "pdf", "x-omb-deepseek-revision": "first" });
  expect(onText).toHaveBeenCalledExactlyOnceWith("中文正文");
  expect(host.textContent).toContain("已截断");
});

it("正在识别时沿用最新草稿，避免覆盖后来输入的文字", async () => {
  await draw();
  let resolve!: (value: unknown) => void;
  state.request.mockImplementation(() => new Promise((done) => { resolve = done; }));
  await select(new File(["图片"], "图.png"));
  const latest = vi.fn();
  await draw("draft-1", latest);
  await act(async () => { resolve({ text: "识别完成", truncated: false, revision: "first" }); });
  expect(onText).not.toHaveBeenCalled();
  expect(latest).toHaveBeenCalledExactlyOnceWith("识别完成");
});

it.each(["取消识别", "切换会话", "更换密钥", "切换渠道"])("%s 时中断文件请求，忽略旧结果", async (action) => {
  await draw();
  let resolve!: (value: unknown) => void;
  state.request.mockImplementation(() => new Promise((done) => { resolve = done; }));
  await select(new File(["文档"], "文档.pdf"));
  expect(host.textContent).toContain("正在识别");
  if (action === "取消识别") {
    await act(async () => { host.querySelector<HTMLButtonElement>('[aria-label="取消识别"]')!.click(); });
  } else {
    if (action === "更换密钥") state.revision = "other";
    if (action === "切换渠道") state.enabled = false;
    await draw(action === "切换会话" ? "draft-2" : "draft-1");
  }
  expect(state.request.mock.calls[0]![1].signal.aborted).toBe(true);
  await act(async () => { resolve({ text: "旧结果", truncated: false, revision: "first" }); });
  expect(onText).not.toHaveBeenCalled();
  expect(host.textContent).not.toContain("正在识别");
});

it("提前拦截空文件与不支持格式，旧版本结果和原始错误不会显示", async () => {
  await draw();
  await select(new File([], "空.doc"));
  await select(new File(["其他"], "文件.txt"));
  expect(state.request).not.toHaveBeenCalled();
  state.request.mockResolvedValueOnce({ text: "旧附件", truncated: false, revision: "old" }).mockRejectedValueOnce(new Error("sensitive"));
  await select(new File(["图片"], "图片.jpg"));
  expect(onText).not.toHaveBeenCalled();
  await select(new File(["图片"], "图片.jpg"));
  expect(host.textContent).not.toContain("sensitive");
  expect(state.request).toHaveBeenCalledTimes(2);
});
