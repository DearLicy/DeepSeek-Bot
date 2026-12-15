// @vitest-environment happy-dom
import { createElement } from "react";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";
import { MASCOT_GRADIENTS, mascotGradient } from "@/lib/mascot";
import { MASCOT_GRADIENT_IDS } from "../../shared/bot-avatar";
import { BotAvatar, MausAvatar } from "./Avatar";
import { MascotBodyColorSwatch } from "./MascotBodyColorSwatch";

it("所有渐变都能从原有色板选择和回显，只修改头像本身", () => {
  const host = document.createElement("div");
  const root = createRoot(host);
  const onPatch = vi.fn();
  const show = (value: string | null, disabled = false) => flushSync(() => root.render(
    createElement(MascotBodyColorSwatch, {
      bot: { color: "blue", mascotBodyColor: value }, disabled, onPatch,
      className: "size-6", selectedClassName: "ring-2", holeClassName: "bg-menu",
    }),
  ));
  try {
    show("#ffcc00");
    expect(host.querySelectorAll("[data-avatar-gradient]")).toHaveLength(MASCOT_GRADIENT_IDS.length);
    for (const id of MASCOT_GRADIENT_IDS) {
      const button = host.querySelector<HTMLButtonElement>(`[data-avatar-gradient="${id}"]`)!;
      button.click();
      expect(onPatch).toHaveBeenLastCalledWith({ mascotBodyColor: id });
      show(id);
      expect(button.getAttribute("aria-pressed")).toBe("true");
      expect(host.querySelectorAll('[aria-pressed="true"]')).toHaveLength(1);
      expect(host.querySelector("input")?.value).toBe(MASCOT_GRADIENTS[id].stops[1]);
    }
    show(null, true);
    host.querySelector<HTMLButtonElement>("[data-avatar-gradient]")!.click();
    expect(onPatch).toHaveBeenCalledTimes(MASCOT_GRADIENT_IDS.length);
  } finally {
    flushSync(() => root.unmount());
  }
});

it.each(MASCOT_GRADIENT_IDS)("预览和聊天头像以同一组三色渲染 %s", (id) => {
  const stops = MASCOT_GRADIENTS[id].stops;
  expect(new Set(stops).size).toBe(3);
  const previews = [
    renderToStaticMarkup(createElement(MausAvatar, { color: "chrome", bodyColor: id, size: 112, animated: false })),
    renderToStaticMarkup(createElement(MausAvatar, { color: "blue", bodyId: "pumpkin", bodyColor: id, size: 34, animated: false })),
    renderToStaticMarkup(createElement(BotAvatar, {
      bot: { color: "chrome", mascotBody: "cursor", mascotBodyColor: id, mascotMaterial: "matte" },
      readable: true, animated: false, size: 24,
    })),
  ];
  for (const markup of previews) {
    for (const stop of stops) expect(markup).toContain(`stop-color="${stop}"`);
  }
});

it("外部传入的任意 CSS 和对象属性都不能作为渐变使用", () => {
  for (const value of ["constructor", "__proto__", "gradient-unknown", "url(#x)", "linear-gradient(red,blue)"]) {
    expect(mascotGradient(value)).toBeUndefined();
  }
});
