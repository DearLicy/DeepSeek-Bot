import assert from "node:assert/strict";
import { createHash } from "node:crypto";

// Both builds use the same paired browser and native UI paths. A failed screen
// gets its own diagnostics, then the same authenticated page is reopened.
export async function scenes({ page, origin, capture, api, mobile }) {
  assert.equal(new URL(page.url()).origin, new URL(origin).origin);
  const get = (selector) => page.locator(selector);
  const hidden = (locator) => locator.waitFor({ state: "hidden" });
  const keyboard = (key) => page.keyboard.press(key);
  const side = get("[data-sidebar-root]");
  const drawer = page.getByRole("button", { name: /^(打开机器人列表|Open bot list)$/ });
  const profile = get('aside[aria-labelledby="bot-settings-title"]');
  const migration = get("[data-grok-move-popup]");
  const decline = () => migration.locator("button:not([data-primary]):not([aria-label])").click();
  // This invitation can arrive several seconds after the first messages.
  // Use its own Not now action; never open the import or modify its storage.
  await page.addLocatorHandler(migration, decline);
  const dismiss = async () => {
    if (await migration.isVisible()) {
      // A trial action invokes the handler once, without a second click after
      // the dialog unmounts. This covers captures with no preceding input.
      await page.locator("body").click({ trial: true });
      await hidden(migration);
    }
  };
  const width = () => side.evaluate((node) => node.offsetWidth);
  const list = async () => {
    await dismiss();
    if (mobile && !await side.isVisible()) await drawer.click();
    await side.waitFor();
    if (!mobile && await width() <= 80) {
      await page.mouse.move(600, 450);
      await keyboard("Control+Backslash");
      await page.waitForFunction(() => document.querySelector("[data-sidebar-root]")?.offsetWidth > 160);
    }
  };
  const botRow = (id) => side.locator('[data-sidebar-bot-row="' + id + '"]').first();
  const openBot = async (bot) => {
    await list();
    await botRow(bot.id).click();
    if (mobile) await hidden(side);
    await get('main[data-look="chat"] [data-chathead-identity]').filter({ hasText: bot.name }).waitFor();
  };
  const phoneMenu = async (item) => {
    await get('[data-chathead-controls] [data-testid="chat-more"]').click();
    await get('[role="menu"] [data-menu-key="' + item + '"]').click();
  };
  const closeProfile = async () => {
    await profile.waitFor();
    const back = profile.locator("[data-panel-back]");
    if (await back.isVisible()) await back.click();
    const close = profile.locator("[data-panel-close]");
    if (await close.isVisible()) await close.click();
    else await profile.press("Escape");
    await hidden(profile);
  };
  const section = async (key) => {
    const accordion = profile.locator('[data-bot-settings-section="' + key + '"]');
    const button = accordion.locator(":scope > button[aria-expanded]");
    if (await button.getAttribute("aria-expanded") === "false") await button.click();
    await accordion.locator(':scope > button[aria-expanded="true"]').waitFor();
    return accordion;
  };

  const initial = await api("/api/bots");
  const selected = await get('[data-sidebar-bot-row][aria-current="page"]').evaluateAll(
    (rows) => rows[0]?.getAttribute("data-sidebar-bot-row"));
  const original = initial.bots.find((bot) => bot.id === selected);
  const fixture = async (name, color) => initial.bots.find((bot) => bot.name === name)
    ?? (await api("/api/bots", { name, useDefaults:false, settings:{ color, approvalMode:"ask" } })).bot;
  const first = await fixture("小舟", "teal");
  const second = await fixture("小禾", "purple");
  assert.ok(first.id && second.id && first.id !== second.id);

  const shots = new Map();
  const failures = [];
  let recover = false;
  async function check(name, run) {
    try {
      if (recover) {
        await page.reload({ waitUntil: "domcontentloaded" });
        await get("[data-sidebar-bot-row]").first().waitFor({ state: "attached" });
        await openBot(first);
        recover = false;
      }
      await dismiss();
      const save = async () => {
        await dismiss();
        const png = await capture(name);
        assert.ok(Buffer.isBuffer(png) && png.length > 0, "Missing screenshot");
        assert.equal(await migration.isVisible(), false, "Unexpected migration prompt");
        const digest = createHash("sha256").update(png).digest("hex");
        assert.ok(!shots.has(digest), "Duplicate of " + shots.get(digest));
        shots.set(digest, name);
      };
      await run(save);
      assert.ok([...shots.values()].includes(name), "No rendered evidence");
    } catch (error) {
      const source = error.stack?.match(/pair-scenes\.mjs:(\d+)/)?.[1] ?? "?";
      failures.push(name + "@" + source + " " + error.name);
      await capture("failure-" + name).catch(() => {});
      recover = true;
    }
  }

  await check("sidebar", async (save) => {
    await openBot(first);
    await list();
    await botRow(second.id).waitFor();
    assert.ok(await side.locator("[data-sidebar-bot-row]").count() >= 2);
    await save();
  });

  await check("sidebar-folded", async (save) => {
    await list();
    if (mobile) {
      await keyboard("Escape");
      await hidden(side);
      await drawer.and(get('[aria-expanded="false"]:focus')).waitFor();
      await save();
      await drawer.press("Enter");
      await side.waitFor();
      await openBot(first);
    } else {
      const before = await width();
      assert.ok(before > 160);
      await page.mouse.move(600, 450);
      await keyboard("Control+Backslash");
      // Simple has a 68px rail, Advanced an 80px column of avatars.
      await page.waitForFunction(() => [68, 80].includes(document.querySelector("[data-sidebar-root]")?.offsetWidth));
      await botRow(first.id).waitFor();
      await save();
      await keyboard("Control+Backslash");
      await page.waitForFunction((size) => document.querySelector("[data-sidebar-root]")?.offsetWidth === size, before);
      assert.equal(await width(), before);
    }
  });

  await check("bot-edit", async (save) => {
    if (mobile) await phoneMenu("profile");
    else await get("button[data-chathead-avatar], button[data-chathead-pill]").first().click();
    await profile.waitFor();
    if (await profile.locator("[data-bot-settings-section]").count()) {
      // Advanced saves every change immediately. Select the current name in
      // Identity without committing an intermediate name into another scene.
      const editor = (await section("identity")).locator('input[id^="bot-name-"]');
      assert.equal(await editor.inputValue(), first.name);
      await editor.focus();
      await editor.selectText();
      assert.ok(await editor.evaluate((el) => el.selectionStart === 0 && el.selectionEnd === el.value.length));
      await save();
    } else {
      await profile.locator("[data-panel-rename]").click();
      const editor = profile.locator("[data-panel-rename-input]");
      assert.equal(await editor.inputValue(), first.name);
      await editor.fill("小舟助手");
      assert.equal(await editor.inputValue(), "小舟助手");
      await save();
      await editor.press("Escape");
      await profile.locator("[data-panel-rename]:focus").waitFor();
    }
    assert.equal((await api("/api/bots")).bots.find((bot) => bot.id === first.id)?.name, first.name);
    await closeProfile();
  });

  await check("model-menu", async (save) => {
    let parent = get('main[data-look="chat"]');
    if (mobile) {
      await phoneMenu("model");
      await profile.waitFor();
      parent = await profile.locator("[data-bot-settings-section]").count()
        ? await section("model") : get('[data-setting-popup="model"]');
    }
    const trigger = parent.locator('button[data-tour="model"]:visible').first();
    await trigger.press("ArrowDown");
    const picker = get('[role="dialog"][data-model-picker-content]');
    await picker.locator("[data-menu-row]:visible").first().waitFor();
    assert.equal(await trigger.getAttribute("aria-expanded"), "true");
    assert.equal(await trigger.getAttribute("aria-controls"), await picker.getAttribute("id"));
    await save();
    await keyboard("Escape");
    await hidden(picker);
    if (mobile) {
      const close = get("[data-setting-popup-close]");
      if (await close.isVisible()) await close.click();
      await closeProfile();
    }
  });

  await check("computer", async (save) => {
    const trigger = get('button[data-tour="computer"]');
    if (mobile) await phoneMenu("computer");
    else await trigger.press("Enter");
    const panel = get("[data-computer-panel]");
    await panel.waitFor();
    const tabs = panel.locator('[data-testid="computer-tabs"]');
    if (await tabs.isVisible()) {
      await tabs.locator('[aria-selected="true"]' + (mobile ? "" : ":focus-visible")).waitFor();
      await save();
      await panel.locator("[data-computer-panel-close]").press("Enter");
    } else {
      const back = panel.locator("[data-computer-panel-back]");
      await panel.locator("[data-computer-panel-title]").filter({ hasText: first.name }).waitFor();
      if (!mobile) await panel.locator("[data-computer-panel-back]:focus-visible").waitFor();
      await save();
      if (await back.getAttribute("data-computer-panel-back") === "screen") await back.click();
      await panel.locator('[data-computer-panel-back="panel"]').click();
      await closeProfile();
    }
    await hidden(panel);
  });

  await check("plugins", async (save) => {
    await list();
    if (mobile) {
      await side.locator('[data-sidebar-phone-bar] button[aria-haspopup="menu"]').click();
      await get('[role="menu"] [data-menu-key="apps"]').click();
    } else await side.locator('[data-sidebar-nav="apps"]:visible').first().click();
    const apps = get('[role="dialog"][data-tour="apps-panel"]');
    await apps.locator('[data-apps-filter="all"][aria-pressed="true"]').waitFor();
    await apps.locator("[data-apps-grid]").waitFor();
    await save();
    await apps.locator('[data-apps-filter="mcp"]').click();
    await apps.locator('[data-apps-filter="mcp"][aria-pressed="true"]').waitFor();
    await hidden(apps.locator("[data-apps-grid]"));
    await keyboard("Escape");
    await hidden(apps);
  });

  await check("settings", async (save) => {
    await list();
    const account = mobile ? side.locator('[data-sidebar-top-row] button[aria-haspopup="menu"]').first()
      : side.locator('button:has([data-sidebar-account])').first();
    if (await account.isVisible()) await account.click();
    else await side.locator('button[aria-haspopup="menu"]:visible').last().click();
    await get('[role="menu"] [data-menu-key="settings"]').click();
    const settings = get('[role="dialog"][data-look="settings"]');
    await settings.locator('[data-settings-page="ai"]').click();
    await settings.locator('[data-settings-page-body="ai"] [data-settings-block="providers"]').waitFor();
    assert.equal(await settings.getAttribute("data-settings-page-open"), "ai");
    await save();
    await keyboard("Escape");
    await hidden(settings);
  });

  await check("channel", async (save) => {
    await list();
    const groupName = first.name + " & " + second.name;
    const existing = initial.groups?.find((room) => room.name === groupName);
    if (existing) {
      await side.locator('[data-sidebar-group-row="' + existing.id + '"]').click();
    } else {
      await side.locator('[data-sidebar-top-buttons] div.contents > button[title]').first().click();
      await page.getByRole("menuitem", { name: /^(添加群组聊天|新建群组聊天|新建群聊|New group chat)$/ }).click();
      const dialog = get('[role="dialog"][aria-labelledby="new-room-title"]');
      const create = dialog.locator(":scope > button");
      assert.ok(await create.isDisabled());
      for (const { name } of [first, second]) {
        const check = dialog.getByRole("checkbox", { name, exact: true });
        await check.click();
        assert.equal(await check.getAttribute("aria-checked"), "true");
      }
      assert.ok(await create.isEnabled());
      await create.click();
      await hidden(dialog);
    }
    if (mobile) await hidden(side);
    await get("[data-roomhead-identity]").filter({ hasText: groupName }).waitFor();
    await get("[data-roomhead-controls] button[aria-label]").first().waitFor();
    const saved = (await api("/api/bots")).groups.find((room) => room.name === groupName);
    assert.ok(saved?.setupCompletedAt && saved.memberIds.length === 2, "Incomplete group setup");
    assert.ok(saved.memberIds.includes(first.id) && saved.memberIds.includes(second.id), "Wrong group members");
    await save();
    await openBot(original ?? first);
  });

  if (failures.length) throw new Error("Failed scenes: " + failures.join(", "));
  assert.equal(shots.size, 8, "Expected eight distinct screenshots");
}
