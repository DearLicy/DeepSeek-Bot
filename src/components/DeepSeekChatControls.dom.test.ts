// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { Bot, InstanceInfo, ModelSelection } from "@/state/store";
import { DeepSeekChatControls } from "./DeepSeekChatControls";

const selection = { instanceId: "deepseekOfficial", model: "deepseek-flash" };
const instance: InstanceInfo = {
  instanceId: selection.instanceId, driverKind: "deepseekOfficial", displayName: "DeepSeek 官方",
  snapshot: { state: "available" }, capabilities: { effortLevels: ["none", "low", "high", "max"] },
  models: { default: selection.model, options: [{ id: selection.model, label: "DeepSeek" }] },
};

let root: Root;
let host: HTMLDivElement;
const onPick = vi.fn();
const render = (modelSelection: ModelSelection = selection, engine = instance, options: Pick<Bot, "toolScope" | "busy"> = { busy: false }) =>
  act(async () => { root.render(createElement(DeepSeekChatControls, { bot: { modelSelection, ...options }, instance: engine, onPick })); });
const thinking = () => host.querySelector<HTMLButtonElement>("[data-deepseek-thinking]")!;
const search = () => host.querySelector<HTMLButtonElement>("[data-deepseek-search]")!;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  onPick.mockReset();
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

it("思考和联网默认关闭，每次操作沿用原会话的另一项设置", async () => {
  await render();
  expect(thinking().getAttribute("aria-pressed")).toBe("false");
  expect(search().getAttribute("aria-pressed")).toBe("false");
  thinking().click();
  expect(onPick).toHaveBeenLastCalledWith({ ...selection, effort: "high" });
  await render({ ...selection, effort: "max" });
  search().click();
  expect(onPick).toHaveBeenLastCalledWith({ ...selection, effort: "max", webSearch: true });
  await render({ ...selection, effort: "max", webSearch: true }, instance, { busy: true });
  expect(thinking().title).toContain("下条消息生效");
  expect(search().getAttribute("aria-pressed")).toBe("true");
  thinking().click();
  expect(onPick).toHaveBeenLastCalledWith({ ...selection, effort: "none", webSearch: true });
  await render({ ...selection, effort: "none", webSearch: true });
  search().click();
  expect(onPick).toHaveBeenLastCalledWith({ ...selection, effort: "none" });
});

it("服从模型自己的档位和工具权限，切换时不会带入其他渠道的变体", async () => {
  const options: InstanceInfo["models"] = {
    default: selection.model, options: [{ id: selection.model, label: "低档", effortLevels: ["none", "low"] }],
  };
  await render({ ...selection, variant: "other" }, { ...instance, models: options }, { busy: false, toolScope: { deny: ["native:deepseek_web_search"] } });
  expect(search().disabled).toBe(true);
  thinking().click();
  expect(onPick).toHaveBeenCalledExactlyOnceWith({ ...selection, effort: "low" });
  await render(selection, { ...instance, capabilities: { effortLevels: ["none"] } });
  expect(thinking().disabled).toBe(true);
});

it("第三方实例、冒用官方标识的实例和工作引擎不出现官方开关", async () => {
  for (const engine of [
    { ...instance, driverKind: "openai-compat" },
    { ...instance, instanceId: "other" },
    { ...instance, driverKind: "deepseekAgent", instanceId: "deepseek" },
  ]) {
    await render({ ...selection, instanceId: engine.instanceId }, engine);
    expect(host.children.length).toBe(0);
  }
});
