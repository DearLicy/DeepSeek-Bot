import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { setTimeout as delay } from "node:timers/promises";

const conversationName = "星图";
const reviewName = "观测助手";
const turns = [
  ["帮我们安排周五的天文台参观。", "建议预约周五傍晚的西侧观测台。团队共有十二名访客和两名讲解员，请在预约单里注明需要无障碍通道。"],
  ["用哪架望远镜合适？", "用口径 20 厘米的反射式望远镜，配低倍目镜。先看月面上的环形山，再尝试寻找附近的亮星。"],
  ["参观路线怎么走？", "1. 大厅签到，领取观测手册。\n2. 去望远镜工坊学习调焦。\n3. 前往西侧观测台轮流观测。"],
  ["几点集合？", "请大家 **18:30** 在大厅入口集合。讲解员会在 **18:45** 开始介绍望远镜，中间留出十五分钟签到。"],
  ["如果当天云很多呢？", "保留原集合时间。若云层遮住月亮，讲解员会带大家改去天象厅，在穹幕上辨认当晚能看到的星座。"],
  ["十二个人怎么分组？", "分成两个六人小组。每位讲解员负责一组，第一组先看月球，第二组先去工坊，二十分钟后交换场地。"],
  ["给讲解员列一份准备清单。", "- 检查望远镜和目镜是否清洁。\n- 准备红光手电，避免强光干扰观测。\n- 确认无障碍通道畅通。"],
  ["写一条发给参加者的提醒。", "周五晚上我们会在露天观测台停留一段时间，记得带件外套。上台后请把手机屏幕调暗，拍照时关闭闪光灯。"],
  ["把时间安排再汇总一下。", "**周五晚间安排**\n\n18:30 在大厅签到，18:45 开始讲解。两组轮流体验望远镜工坊和月面观测，20:00 前结束最后一轮。"],
  ["结束后在哪里集合？", "请在图书馆门前的台阶旁集合。两位讲解员分别清点各自小组的人数，确认大家都已到齐再离开。"],
];
const pendingPrompt = "帮我数一下观测笔记 notes.md 一共有多少行。";

// Uses the pinned upstream verification engine. Only the per-run server receives this configuration.
export async function prepareFixture({ home }) {
  assert.equal(process.env.GITHUB_ACTIONS, "true");
  assert.ok(home && resolve(home) !== resolve(process.cwd()));
  const data = join(home, "data");
  await mkdir(data, { recursive: true });
  const cli = resolve("server/testing/fake-claude-cli.ts");
  const reviewCli = join(home, "approval-fixture.mjs");
  const asks = [{ tool_name: "Bash", input: { command: "wc -l notes.md" } }];
  await writeFile(reviewCli, [
    "#!/usr/bin/env node",
    "process.env.FAKE_CLAUDE_PERMISSION_ASKS=" + JSON.stringify(JSON.stringify(asks)) + ";",
    "await import(" + JSON.stringify(pathToFileURL(cli).href) + ");",
  ].join("\n"), { mode: 0o700, flag: "wx" });
  const markers = join(data, "observatory.json");
  await writeFile(markers, JSON.stringify(Object.fromEntries(turns.toReversed())), { flag: "wx" });
  await writeFile(join(data, "config.json"), JSON.stringify({
    language: "zh",
    features: { smartSetupChoices: false },
    instances: {
      claude: { driver: "claudeAgent", displayName: "观测记录", config: { cli } },
      reviewer: {
        driver: "claudeAgent", displayName: "审批演示", config: { cli: reviewCli },
      },
    },
  }), { flag: "wx" });
  return {
    OMB_TEST_SEALED_PATH: "1", OMB_DISABLE_ANNOUNCEMENTS: "1", OMB_DISABLE_MODEL_MANIFEST_FETCH: "1",
    FAKE_CLAUDE_MODE: "happy", FAKE_CLAUDE_TOOL_CALLS: "[]", FAKE_CLAUDE_MARKER_REPLIES: markers,
    FAKE_CLAUDE_MARKERS_LATEST: "1",
  };
}

async function waitFor(label, read) {
  const deadline = Date.now() + 30_000;
  do {
    const value = await read();
    if (value) return value;
    await delay(150);
  } while (Date.now() < deadline);
  throw new Error("等待超时，未收到" + label);
}

async function history(api, bot) {
  const { messages } = await api("/api/threads/" + encodeURIComponent(bot.threadId) + "/messages?limit=100");
  return messages;
}

function waiting(messages) {
  return messages.filter(({ card }) => card?.requestType === "permission" && card.requestId && !card.answered);
}

export async function seed({ api, origin }) {
  assert.equal(new URL(origin).hostname, "127.0.0.1");
  const create = async (name, instanceId) => {
    const { bot } = await api("/api/bots", {
      name, useDefaults: false,
      settings: { approvalMode: "ask", color: instanceId === "claude" ? "teal" : "purple" },
      modelSelection: { instanceId, model: "claude-sonnet-5" },
    });
    assert.ok(bot.id && bot.threadId);
    assert.equal(bot.approvalMode, "ask", "机器人应在每次操作前询问");
    assert.equal(bot.modelSelection.instanceId, instanceId);
    const task = bot.tasks?.find((row) => row.threadId === bot.threadId);
    assert.equal(task?.approvalMode ?? bot.approvalMode, "ask", "会话未启用审批");
    return bot;
  };
  const send = (bot, text) => api("/api/bots/" + bot.id + "/messages", { text, threadId: bot.threadId });
  const atlas = await create(conversationName, "claude");
  for (const [index, [question, answer]] of turns.entries()) {
    await send(atlas, question);
    await waitFor("第 " + (index + 1) + " 轮回复", async () => {
      const bot = (await api("/api/bots?messages=0")).bots.find(({ id }) => id === atlas.id);
      return !bot.busy && (await history(api, atlas)).some(({ text }) => text === answer);
    });
  }
  const harbor = await create(reviewName, "reviewer");
  await send(harbor, pendingPrompt);
  await waitFor("工具审批", async () => {
    const messages = await history(api, harbor);
    const question = messages.findIndex((row) => row.role === "user" && row.text === pendingPrompt);
    if (question < 0) return false;
    const followup = messages.slice(question + 1);
    if (waiting(followup).length === 1) return true;
    if (followup.some((row) => row.role === "bot" && row.kind === "text" && row.text && !row.helperIntro)) {
      const current = (await api("/api/bots?messages=0")).bots.find((row) => row.id === harbor.id);
      if (!current?.busy) {
        const context = followup.map(({ kind, role, card }) => [role, kind, card?.requestType, card?.tool]);
        throw new Error("本轮已结束但未收到待审请求 " + JSON.stringify({ mode: current?.approvalMode, context }));
      }
    }
    return false;
  });
}

export async function transcript({ page, api, capture, mobile }) {
  const { bots } = await api("/api/bots?messages=0");
  const open = async (name) => {
    const bot = bots.find((candidate) => candidate.name === name);
    assert.ok(bot, "找不到机器人 " + name);
    const sidebar = page.locator("[data-sidebar-root]");
    if (mobile && !(await sidebar.isVisible())) {
      await page.getByRole("button", { name: /^(打开机器人列表|打开 Bot 列表|Open bot list)$/ }).click();
    }
    await sidebar.locator('[data-sidebar-bot-row="' + bot.id + '"]').click();
    if (mobile) await sidebar.waitFor({ state: "hidden" });
    return bot;
  };

  const atlas = await open(conversationName);
  const messages = await history(api, atlas);
  const text = messages.map((row) => row.text);
  for (const [question, answer] of turns) {
    assert.ok(text.includes(question) && text.includes(answer), "观测对话保存不完整");
  }
  const last = page.locator('[role="log"] [data-chat-bubble]').filter({ hasText: turns.at(-1)[1] }).last();
  await last.waitFor();
  const log = last.locator("xpath=ancestor::*[contains(concat(' ', normalize-space(@class), ' '), ' glass-scroller ')][1]");
  const scroller = await log.elementHandle();
  try {
    await page.waitForFunction((el) => el.scrollHeight > el.clientHeight * 1.5, scroller);
    await scroller.evaluate((el) => el.scrollTo({ top: 0, behavior: "instant" }));
    await page.waitForFunction((el) => el.scrollTop < 3, scroller);
    const first = page.locator('[role="log"] [data-chat-bubble]').filter({ hasText: turns[0][0] }).first();
    await first.waitFor();
    assert.ok(await first.evaluate((el) => el.getBoundingClientRect().top < innerHeight), "第一轮不在视口内");
    await scroller.evaluate((el) => el.scrollTo({ top: el.scrollHeight, behavior: "instant" }));
    await page.waitForFunction((el) => el.scrollTop > 0 && el.scrollHeight - el.clientHeight - el.scrollTop < 3, scroller);
    await last.waitFor();
    assert.ok(await last.evaluate((el) => el.getBoundingClientRect().bottom > 0), "最后一轮不在视口内");
    await capture("long-chat");
  } finally {
    await scroller.dispose();
  }

  const harbor = await open(reviewName);
  const requests = waiting(await history(api, harbor));
  assert.equal(requests.length, 1);
  assert.match(requests[0].card.tool, /bash|shell|command/i);
  await page.locator('[role="log"] [data-chat-bubble]').filter({ hasText: pendingPrompt }).first().waitFor();
  const approval = page.locator('[data-ask-card="approval"]:visible');
  await approval.waitFor();
  assert.equal(await approval.count(), 1);
  await approval.locator("[data-approval-title]").waitFor();
  for (const name of [/^(批准|同意|允许|允许一次|仅允许本次|Approve)$/, /^(拒绝|不允许|驳回|Decline)$/]) {
    const button = approval.getByRole("button", { name });
    await button.waitFor();
    assert.ok(await button.isEnabled(), "审批操作不可用 " + name);
  }
  await capture("approval");
}
