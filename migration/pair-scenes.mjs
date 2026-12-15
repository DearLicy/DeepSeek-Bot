import assert from "node:assert/strict";

// Drive the built application in Simple mode. The session and the server's
// temporary data directory belong to this one comparison, never to a user.
export async function scenes({ page, origin, capture, api, mobile }) {
  assert.equal(new URL(page.url()).origin, new URL(origin).origin);
  const get = (selector) => page.locator(selector);
  const hidden = (locator) => locator.waitFor({ state: "hidden" });
  const keyboard = (key) => page.keyboard.press(key);
  const side = get("[data-sidebar-root]");
  const drawer = page.getByRole("button", { name: "Open bot list", exact: true });
  const list = async () => {
    if (mobile && !await side.isVisible()) await drawer.click();
    await side.waitFor();
  };
  const openBot = async (id) => {
    await list();
    await side.locator('[data-sidebar-bot-row="' + id + '"]').first().click();
    if (mobile) await hidden(side);
    await get('main[data-look="chat"] [data-chathead-identity]').waitFor();
  };
  const phoneMenu = async (item) => {
    await get('[data-chathead-controls] [data-testid="chat-more"]').click();
    await get('[role="menu"] [data-menu-key="' + item + '"]').click();
  };
  const closeProfile = async () => {
    await get("[data-panel-back]:visible, [data-panel-close]:visible").first().waitFor();
    const back = get("[data-panel-back]");
    if (await back.isVisible()) await back.click();
    await get("[data-panel-close]").click();
    await hidden(get('[aria-labelledby="bot-settings-title"]'));
  };

  const initial = await api("/api/bots");
  const original = await page.locator('[data-sidebar-bot-row][aria-current="page"]').first()
    .evaluateAll((rows) => rows[0]?.getAttribute("data-sidebar-bot-row"));
  // Same names and colour choices as upstream new-group-chat-ui.e2e.test.ts.
  const fixture = async (name, color) => initial.bots.find((bot) => bot.name === name)
    ?? (await api("/api/bots", { name, color })).bot;
  const otto = await fixture("Otto", "teal");
  const juniper = await fixture("Juniper", "purple");
  assert.ok(otto.id && juniper.id && otto.id !== juniper.id);
  await openBot(otto.id);
  await get("[data-chathead-identity]").filter({ hasText: "Otto" }).waitFor();

  await list();
  await side.locator('[data-sidebar-bot-row="' + juniper.id + '"]').first().waitFor();
  assert.ok(await side.locator("[data-sidebar-bot-row]").count() >= 2);
  await capture("sidebar");
  if (mobile) {
    await keyboard("Escape");
    await hidden(side);
    await get('button[aria-label="Open bot list"][aria-expanded="false"]:focus').waitFor();
    await capture("sidebar-folded");
    await drawer.press("Enter");
    await side.waitFor();
    await openBot(otto.id);
  } else {
    const width = async () => Math.round((await side.boundingBox()).width);
    const before = await width();
    assert.ok(before > 160, "Expected the expanded roster");
    await page.mouse.move(600, 450);
    await keyboard("Control+Backslash");
    await side.locator("[data-sidebar-rail-footer]").waitFor();
    await page.waitForFunction(() => document.querySelector("[data-sidebar-root]")?.offsetWidth <= 80);
    await capture("sidebar-folded");
    await keyboard("Control+Backslash");
    await page.waitForFunction((size) => document.querySelector("[data-sidebar-root]")?.offsetWidth === size, before);
    assert.equal(await width(), before);
  }

  // Enter the actual editor and cancel a draft. Escape must return focus to
  // the control that opened it and leave the server-side bot unchanged.
  if (mobile) await phoneMenu("profile");
  else await get("button[data-chathead-avatar], button[data-chathead-pill]").first().click();
  const rename = get("[data-panel-rename]");
  await rename.click();
  const editor = get("[data-panel-rename-input]");
  assert.equal(await editor.inputValue(), "Otto");
  await editor.fill("Otto QA");
  assert.equal(await editor.inputValue(), "Otto QA");
  await capture("bot-edit");
  await editor.press("Escape");
  await get("[data-panel-rename]:focus").waitFor();
  assert.equal((await api("/api/bots")).bots.find((bot) => bot.id === otto.id)?.name, "Otto");
  await closeProfile();

  // Phone opens the default model on the bot's Settings page. Desktop opens
  // the conversation picker in the header. Both render the native ModelPicker.
  if (mobile) await phoneMenu("model");
  const trigger = get(mobile ? '[data-setting-popup="model"] [data-tour="model"]' : '[data-chathead-controls] [data-tour="model"]');
  await trigger.press("ArrowDown");
  const picker = get('[role="dialog"][data-model-picker-content]');
  await picker.locator("[data-menu-row]").first().waitFor();
  assert.equal(await trigger.getAttribute("aria-expanded"), "true");
  assert.equal(await trigger.getAttribute("aria-controls"), await picker.getAttribute("id"));
  await capture("model-menu");
  await keyboard("Escape");
  await hidden(picker);
  if (mobile) {
    await get("[data-setting-popup-close]").click();
    await closeProfile();
  }

  if (mobile) await phoneMenu("computer");
  else await get('[data-tour="computer"]').press("Enter");
  const computer = get("[data-computer-panel]");
  const back = computer.locator("[data-computer-panel-back]");
  await computer.locator("[data-computer-panel-title]").filter({ hasText: "Otto" }).waitFor();
  if (!mobile) await computer.locator("[data-computer-panel-back]:focus-visible").waitFor();
  await capture("computer");
  if (await back.getAttribute("data-computer-panel-back") === "screen") await back.click();
  await computer.locator('[data-computer-panel-back="panel"]').click();
  await hidden(computer);
  await closeProfile();

  await list();
  if (mobile) {
    await side.getByRole("button", { name: "Tools", exact: true }).click();
    await get('[role="menu"] [data-menu-key="apps"]').click();
  } else await side.locator('[data-sidebar-nav="apps"]').click();
  const apps = get('[role="dialog"][data-tour="apps-panel"]');
  await apps.locator('[data-apps-filter="all"][aria-pressed="true"]').waitFor();
  await apps.locator("[data-apps-grid]").waitFor();
  await capture("plugins");
  await apps.locator('[data-apps-filter="mcp"]').click();
  await apps.locator('[data-apps-filter="mcp"][aria-pressed="true"]').waitFor();
  await hidden(apps.locator("[data-apps-grid]"));
  await keyboard("Escape");
  await hidden(apps);

  await list();
  const account = mobile ? '[data-sidebar-top-row] button[aria-haspopup="menu"]' : "button:has([data-sidebar-account])";
  await side.locator(account).first().click();
  await get('[role="menu"] [data-menu-key="settings"]').click();
  const settings = get('[role="dialog"][data-look="settings"]');
  await settings.locator('[data-settings-page="ai"]').click();
  await settings.locator('[data-settings-page-body="ai"] [data-settings-block="providers"]').waitFor();
  assert.equal(await settings.getAttribute("data-settings-page-open"), "ai");
  await capture("settings");
  await keyboard("Escape");
  await hidden(settings);

  await list();
  const groupName = "Otto & Juniper";
  const existing = initial.groups?.find((room) => room.name === groupName);
  if (existing) {
    await side.locator('[data-sidebar-group-row="' + existing.id + '"]').click();
  } else {
    await side.getByRole("button", { name: /^New( or share)?$/ }).first().click();
    await page.getByRole("menuitem", { name: "New group chat", exact: true }).click();
    const dialog = get('[role="dialog"][aria-labelledby="new-room-title"]');
    for (const name of ["Otto", "Juniper"]) {
      const check = dialog.getByRole("checkbox", { name, exact: true });
      await check.click();
      assert.equal(await check.getAttribute("aria-checked"), "true");
    }
    await dialog.getByRole("button", { name: /Create group chat.*2 bots/ }).click();
    await hidden(dialog);
  }
  if (mobile) await hidden(side);
  await get("[data-room-name]").filter({ hasText: groupName }).waitFor();
  await get("[data-room-faces]").waitFor();
  const saved = (await api("/api/bots")).groups.find((room) => room.name === groupName);
  assert.ok(saved?.setupCompletedAt && saved.memberIds.length === 2, "Incomplete group setup");
  assert.ok(saved.memberIds.includes(otto.id) && saved.memberIds.includes(juniper.id), "Wrong group members");
  await capture("channel");
  await openBot(original ?? otto.id);
}
