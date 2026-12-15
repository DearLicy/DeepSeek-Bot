import { expect, it } from "vitest";
import { MASCOT_GRADIENT_IDS } from "../shared/bot-avatar.ts";
import { parseBotProfilePatch } from "./bot-profile.ts";
import { resolveBotCreationDefaults } from "./new-bot-defaults.ts";
import { Store } from "./store.ts";

it("新建及编辑头像后重新加载仓库，保留渐变、脸部颜色和原有身份色", () => {
  const selection = () => ({ instanceId: "claude", model: "claude-sonnet-5" });
  const store = new Store(selection);
  const { profile } = resolveBotCreationDefaults(undefined, {
    useDefaults: false,
    settings: { color: "blue", mascotBodyColor: "gradient-aurora", mascotFaceColor: "white" },
  });
  const { id } = store.createBot({
    name: "渐变头像",
    color: profile.color,
    mascotBodyColor: profile.mascotBodyColor,
    mascotFaceColor: profile.mascotFaceColor,
  });
  const restored = new Store(selection);
  expect(restored.bot(id)).toMatchObject({ color: "blue", mascotBodyColor: "gradient-aurora", mascotFaceColor: "white" });
  for (const mascotBodyColor of MASCOT_GRADIENT_IDS) {
    for (const strict of [true, false]) {
      expect(parseBotProfilePatch({ mascotBodyColor }, strict)).toEqual({ ok: true, patch: { mascotBodyColor } });
    }
    restored.patchBot(id, { mascotBodyColor });
    expect(new Store(selection).bot(id)).toMatchObject({ color: "blue", mascotBodyColor, mascotFaceColor: "white" });
  }
  restored.patchBot(id, { mascotBodyColor: null });
  expect(new Store(selection).bot(id)?.mascotBodyColor).toBeNull();
});
