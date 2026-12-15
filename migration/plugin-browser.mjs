// 在首次工程师工作交付后使用同一个浏览器和会话。扩展写请求都由页面发起。
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { promisify } from "node:util";

const execute = promisify(execFile);
const digest = value => createHash("sha256").update(value).digest("hex");
const out = resolve("evidence/plugin-browser");
const id = "studio-brief";
const shortcut = "project-brief";
const tone = "清晰严谨";
const topic = "新版本验收";
const expected = "请用" + tone + "的语气整理" + topic + "的进展。";

async function prepare(dir) {
  const source = join(dir, "source.json");
  const catalog = join(dir, "catalog");
  const cli = (...args) => execute(process.execPath, ["tools/plugin.mjs", ...args], {
    env: { PATH: process.env.PATH, HOME: dir, TMPDIR: dir, LANG: "C.UTF-8" }, timeout: 20_000,
  });
  await cli("init", id, "--out", source);
  const template = JSON.parse(await readFile(source, "utf8"));
  assert.equal(template.id, id);
  assert.equal(template.settings[0].key, "tone");
  for (const upgrade of [false, true]) {
    const field = upgrade ? "style" : "tone";
    const plugin = {
      ...template, name: "项目简报", description: "按指定语气和主题准备项目简报草稿。",
      author: "交付组", license: "Apache-2.0", version: upgrade ? "1.1.0" : "1.0.0",
      settings: [{ ...template.settings[0], key: field }],
      commands: [{
        ...template.commands[0], slash: shortcut, form: [{ key: "topic", label: "简报主题", initial: "项目交接" }],
        template: "请用{{" + field + "}}的语气整理{{topic}}的进展。",
      }],
      ...(upgrade ? { changes: "调整设置项名称，保留原有语气。", migrations: [{ from: "tone", to: "style" }] } : {}),
    };
    await writeFile(source, JSON.stringify(plugin, null, 2) + "\n");
    await cli("check", source);
    await cli("test", source);
    await cli("publish", source, "--out", catalog);
  }
  await cli("review", catalog);
  const index = JSON.parse(await readFile(join(catalog, "index.json"), "utf8"));
  assert.equal(index.plugins.length, 2);
  const versions = {};
  for (const release of index.plugins) {
    assert.equal(release.file, "releases/" + id + "-" + release.version + ".json");
    const file = join(catalog, release.file);
    const data = await readFile(file);
    assert.equal(release.bytes, data.byteLength);
    assert.equal(release.sha256, digest(data));
    versions[release.version] = { file, sha256: release.sha256 };
  }
  return versions;
}

export async function verifyPlugins({ page, botId, threadId, workPath, sessionId, key, code, home }) {
  assert.equal(process.env.GITHUB_ACTIONS, "true", "请在 GitHub Actions 中验收扩展。");
  await mkdir(out, { recursive: true });
  await mkdir(".tmp", { recursive: true });
  const dir = await mkdtemp(join(resolve(".tmp"), "plugin-browser-"));
  const path = "/api/plugins/bots/" + encodeURIComponent(botId) + "/threads/" + encodeURIComponent(threadId);
  const bundles = workPath + "/bundles";
  const report = {
    source: "原版应用、真实 Chromium、开源服务端、SQLite 和 DSH 原生网页配置。模型响应来自回环夹具，两个声明式版本经本地目录审核后从文件导入。",
    passed: false, checks: [], captures: [], writes: [], requests: 0, nativeWrites: 0, errors: 0,
  };
  let stage = "从空模板创建、检验、发布和审核两个版本，逐字节复核摘要";
  const save = () => writeFile(join(out, "report.json"), JSON.stringify(report, null, 2) + "\n");
  async function done() {
    report.checks.push(stage);
    console.log("扩展验收通过：" + stage);
    await save();
  }
  const get = selector => page.locator(selector);
  const panel = get('[role="dialog"][data-tour="apps-panel"]');
  const ui = panel.locator("[data-extension-directory]");
  const action = name => ui.locator('[data-extension-action="' + name + '"]:visible');
  const tile = name => ui.locator('[data-extension-tile="' + name + '"]');
  const button = name => ui.getByRole("button", { name, exact: true });
  const input = get('[data-tour="composer"]:visible textarea');
  const review = ui.locator('[data-extension-preview="' + id + '"]');
  const installation = state => state.installed.find(row => row.plugin.id === id);
  const config = field => ui.locator('input[name="' + field + '"]:visible');
  const watch = res => {
    const endpoint = new URL(res.url()).pathname;
    if (endpoint !== path && endpoint !== bundles) return;
    if (!res.ok()) report.errors++;
    if (endpoint === path && res.request().method() === "POST") report.requests++;
    if (endpoint === bundles && res.request().method() === "POST") report.nativeWrites++;
  };
  page.on("response", watch);
  const check = data => {
    const raw = JSON.stringify(data);
    assert.ok(!raw.includes(key) && !raw.includes("?token="));
    return data;
  };
  async function query(endpoint = path) {
    return check(await page.evaluate(async endpoint => {
      const response = await fetch(endpoint, { cache: "no-store", redirect: "error" });
      if (!response.ok) throw new Error("读取会话状态失败");
      return response.json();
    }, endpoint));
  }
  async function capture(name) {
    assert.equal(await get("#pair-code, [data-deepseek-key], [type=password]:visible").count(), 0);
    await page.evaluate(() => document.fonts.ready.then(() => true));
    const text = await get("body").innerText();
    assert.ok(!text.includes(key) && !text.includes(code) && !/[?&]token=|\bsk-[A-Za-z\d_-]{12,}/.test(text));
    const png = await page.screenshot({
      path: join(out, name + ".png"), animations: "disabled", caret: "hide",
      mask: [get('input[type="file"], [autocomplete=one-time-code], [type=password]'), page.getByText(home), page.getByText(/\/(?:home|tmp|Users)\//)],
    });
    report.captures.push({ name, sha256: digest(png) });
  }
  async function open() {
    await get('[data-sidebar-root] [data-sidebar-nav="apps"]:visible').first().click();
    const filter = panel.locator('[data-apps-filter="extensions"]');
    await filter.waitFor();
    if (await filter.getAttribute("aria-pressed") !== "true") await filter.click();
    await action("import").waitFor();
  }
  async function post(type, target) {
    const [response] = await Promise.all([
      page.waitForResponse(res => new URL(res.url()).pathname === path && res.request().method() === "POST"),
      target.click(),
    ]);
    assert.equal(response.request().postDataJSON().action.type, type);
    report.writes.push({ type, status: response.status() });
    assert.equal(response.status(), 200);
    const data = check(await response.json());
    assert.ok(data.snapshot.botId === botId && data.snapshot.threadId === threadId);
    return data;
  }
  const confirm = () => post("confirm", ui.locator("[data-extension-confirm]"));
  async function importFile(release, version) {
    await ui.getByLabel("选择扩展清单").setInputFiles(release.file);
    await page.waitForFunction(raw => document.querySelector('[data-extension-directory] textarea[aria-label="扩展清单"]')?.value === raw,
      await readFile(release.file, "utf8"));
    await ui.locator('[data-extension-action="import-preview"]:enabled').waitFor();
    const { preview } = await post("import", action("import-preview"));
    assert.equal(preview.plugin.version, version);
    assert.equal(preview.sha256, release.sha256);
    assert.deepEqual(preview.permissions, ["draft"]);
    await review.getByText(preview.sha256, { exact: true }).waitFor();
    await review.getByText("填写聊天草稿", { exact: true }).waitFor();
  }
  try {
    const versions = await prepare(dir);
    report.manifests = Object.fromEntries(Object.entries(versions).map(([v, item]) => [v, item.sha256]));
    await done();

    stage = "从原侧栏进入应用和扩展，核对授权助手、工作区和内置目录";
    const previous = (await query(workPath)).current;
    assert.ok(previous.sessionId === sessionId && previous.engine === "dsh" && previous.phase === "completed");
    const original = "补充材料留在原有草稿中。";
    await input.fill(original);
    await open();
    const baseline = await query();
    assert.equal(baseline.host, "server");
    assert.match(baseline.workspace, /^[a-f0-9]{64}$/);
    assert.equal(baseline.installed.length, 0);
    report.tools = await ui.locator('[data-apps-section="extensions-builtin"] [data-extension-tile]').count();
    report.teams = await ui.locator('[data-apps-section="extensions-teams"] [data-extension-tile]').count();
    assert.ok(report.tools >= 12 && report.teams >= 3);
    assert.equal(report.tools + report.teams, baseline.builtin.length);
    await capture("directory");
    await done();

    stage = "打开当前 DSH 原生包目录并检查官方可选模块，保持原生配置不变";
    const [native] = await Promise.all([
      page.waitForResponse(res => new URL(res.url()).pathname === bundles && res.request().method() === "GET"),
      ui.locator('[data-extension-kind="dsh"]').click(),
    ]);
    const state = check(await native.json());
    assert.ok(state.ready && state.profile === "web" && state.sessionId === sessionId);
    assert.ok(state.bundles.some(row => row.source === "builtin"));
    report.native = { runtime: state.runtime, bundles: state.bundles.length };
    const codex = "@deepseek-ai/dsh-subagent-codex";
    for (const name of [codex, "@deepseek-ai/dsh-subagent-claude-code"]) {
      assert.equal(state.bundles.find(row => row.name === name)?.installSpec, name + "@" + state.runtime);
      await tile(name).waitFor();
    }
    await capture("native");
    await tile(codex).click();
    await ui.locator('[data-bundle-action="official"]').waitFor();
    await capture("native-detail");
    await ui.locator('[data-extension-kind="bot"]').click();
    await done();

    stage = "拒绝未知字段，预览清单核对权限与摘要，确认之前不写入";
    await action("import").click();
    const invalid = JSON.parse(await readFile(versions["1.0.0"].file, "utf8"));
    invalid.script = "不允许执行";
    await ui.getByLabel("扩展清单", { exact: true }).fill(JSON.stringify(invalid));
    await action("import-preview").click();
    await ui.getByRole("alert").waitFor();
    assert.equal(report.requests, 0);
    await importFile(versions["1.0.0"], "1.0.0");
    assert.equal((await query()).installed.length, 0);
    await capture("install-preview");
    const initial = installation((await confirm()).snapshot);
    assert.deepEqual(initial.scope, { bot: botId });
    assert.ok(initial.enabled);
    await done();

    stage = "保存设置，绑定当前工作区，验证停用与版本锁定";
    await config("tone").fill(tone);
    const configured = installation((await post("configure", button("保存设置"))).snapshot);
    assert.deepEqual(configured.config, { tone });
    await ui.getByText("已保存设置。", { exact: true }).waitFor();
    await ui.locator("[data-extension-workspace]:visible").check();
    const scope = { bot: botId, workspace: baseline.workspace };
    assert.deepEqual(installation((await post("bind", action("bind"))).snapshot).scope, scope);
    await ui.getByText("已更新绑定。", { exact: true }).waitFor();
    assert.deepEqual((await post("enable", action("enable"))).snapshot.available, []);
    await ui.getByText("扩展已停用。", { exact: true }).first().waitFor();
    assert.deepEqual((await post("enable", action("enable"))).snapshot.available, [id]);
    await ui.getByText("已启用扩展。", { exact: true }).waitFor();
    assert.equal(installation((await post("pin", action("pin"))).snapshot).pinned, true);
    await button("解锁版本").waitFor();
    assert.ok(await action("upgrade").isDisabled());
    await capture("locked");
    assert.equal(installation((await post("pin", action("pin"))).snapshot).pinned, false);
    await button("锁定版本").waitFor();
    await done();

    stage = "预览表单后取消并保留已填内容，再确认并追加至原输入框，禁止自动发送";
    await ui.locator('[data-extension-command="0"]').click();
    await config("topic").fill(topic);
    const command = await post("run", button("预览操作"));
    assert.equal(command.preview.result.text, expected);
    assert.equal(command.result, undefined);
    await review.getByText(expected, { exact: true }).waitFor();
    await capture("command-preview");
    await button("取消").click();
    assert.equal(await config("topic").inputValue(), topic);
    await post("run", button("预览操作"));
    const receipt = await confirm();
    assert.equal(receipt.result.text, expected);
    await ui.locator('[data-plugin-action="draft"]').click();
    await panel.waitFor({ state: "hidden" });
    assert.equal(await input.inputValue(), original + "\n\n" + expected);
    assert.equal(await get('[role="log"] [data-chat-bubble]').filter({ hasText: expected }).count(), 0);
    await capture("draft");
    await done();

    stage = "通过原生斜线菜单重新打开同一扩展，升级时迁移配置并保留绑定";
    await input.fill("/" + shortcut);
    await get("[data-command-index]").filter({ hasText: "/" + shortcut }).click();
    await config("topic").waitFor();
    assert.equal(await config("tone").inputValue(), tone);
    await action("upgrade").click();
    await importFile(versions["1.1.0"], "1.1.0");
    await review.getByText("tone → style", { exact: true }).waitFor();
    assert.equal(installation(await query()).plugin.version, "1.0.0");
    await capture("upgrade");
    const upgraded = installation((await confirm()).snapshot);
    assert.deepEqual(upgraded.config, { style: tone });
    assert.deepEqual(upgraded.scope, scope);
    assert.equal(upgraded.previous.plugin.version, "1.0.0");
    assert.equal(await config("style").inputValue(), tone);
    await done();

    stage = "回滚至初版并恢复原字段，二次确认卸载，刷新目录后检查原工作会话仍可用";
    const reverted = await post("rollback", action("rollback"));
    assert.equal(reverted.preview.plugin.version, "1.0.0");
    assert.equal(installation(await query()).plugin.version, "1.1.0");
    await review.waitFor();
    await capture("rollback");
    const restored = installation((await confirm()).snapshot);
    assert.deepEqual(restored.config, { tone });
    assert.deepEqual(restored.scope, scope);
    assert.equal(await config("tone").inputValue(), tone);
    await action("remove").click();
    assert.equal(installation(await query()).plugin.version, "1.0.0");
    assert.deepEqual((await post("remove", action("remove-confirm"))).snapshot.installed, []);
    await action("import").waitFor();
    await Promise.all([
      page.waitForResponse(res => new URL(res.url()).pathname === path && res.request().method() === "GET"),
      panel.getByRole("button", { name: "刷新扩展" }).click(),
    ]);
    await action("import").waitFor();
    assert.equal(await tile(id).count(), 0);
    assert.deepEqual((await query()).installed, []);
    await page.keyboard.press("Escape");
    await panel.waitFor({ state: "hidden" });
    assert.equal(await input.inputValue(), "");
    assert.deepEqual((await query(workPath)).current, previous);
    assert.equal(report.errors + report.nativeWrites, 0);
    assert.equal(report.requests, report.writes.length);
    await done();
    report.passed = true;
  } catch (error) {
    report.failure = { stage, timeout: error?.name === "TimeoutError", line: Number(error?.stack?.match(/plugin-browser\.mjs:(\d+):/)?.[1]) || null };
    await capture("failure").catch(() => { report.noFailureCapture = true; });
    console.error("插件验收未通过", JSON.stringify(report.failure));
    throw new Error("双层插件验收未通过");
  } finally {
    page.off("response", watch);
    await save();
    await rm(dir, { recursive: true, force: true, maxRetries: 3 });
  }
}
