import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { setTimeout as delay } from "node:timers/promises";

const turns = [
  ["Plan our observatory visit.", "Reserve the west deck for Friday. There are twelve visitors and two guides."],
  ["Which telescope will we use?", "Use the 20 cm reflector. Its wide field is ideal for seeing the Moon and nearby stars."],
  ["List the first three stops.", "1. Entrance hall\n2. Telescope workshop\n3. West observation deck"],
  ["When should everyone arrive?", "Meet at the entrance at **18:30**. The tour starts at **18:45**."],
  ["Suggest a weather backup.", "If clouds cover the sky, move to the planetarium. Keep the same meeting time."],
  ["How should we split the group?", "Form two groups of six. One guide takes each group and the groups swap after twenty minutes."],
  ["Draft a checklist for the guides.", "- Check the lens covers.\n- Set out the red lights.\n- Confirm the accessible route."],
  ["Prepare a short note for the group.", "Bring a warm layer. We will spend part of the evening outdoors. Please keep phones dim on the deck."],
  ["Summarize the timing.", "**Friday evening**\n\nMeet at 18:30, start the tour at 18:45 and finish the last rotation by 20:00."],
  ["Where do we meet afterward?", "Meet at the library steps after the tour. Both guides will count their groups before leaving."],
];
const pendingPrompt = "Count the lines in the observatory notes.";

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
  ].join("\n"), {mode:0o700, flag:"wx"});
  const markers = join(data, "observatory.json");
  await writeFile(markers, JSON.stringify(Object.fromEntries(turns.toReversed())), { flag: "wx" });
  await writeFile(join(data, "config.json"), JSON.stringify({
    language: "en",
    features: { smartSetupChoices: false },
    instances: {
      claude: { driver: "claudeAgent", displayName: "Verification fixture", config: { cli } },
      reviewer: {
        driver: "claudeAgent", displayName: "Approval fixture", config: { cli: reviewCli },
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
  throw new Error("Fixture timed out while waiting for " + label);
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
    const { bot } = await api("/api/bots", { name, approvalMode: "ask", color: instanceId === "claude" ? "teal" : "purple", modelSelection: { instanceId, model: "claude-sonnet-5" } });
    assert.ok(bot.id && bot.threadId);
    return bot;
  };
  const send = (bot, text) => api("/api/bots/" + bot.id + "/messages", { text, threadId: bot.threadId });
  const atlas = await create("Atlas", "claude");
  for (const [index, [question, answer]] of turns.entries()) {
    await send(atlas, question);
    await waitFor("Atlas reply " + (index + 1), async () => {
      const bot = (await api("/api/bots?messages=0")).bots.find(({ id }) => id === atlas.id);
      return !bot.busy && (await history(api, atlas)).some(({ text }) => text === answer);
    });
  }
  const harbor = await create("Harbor", "reviewer");
  await send(harbor, pendingPrompt);
  const requests = await waitFor("Harbor approval request", async () => {
    const messages = await history(api, harbor);
    if (waiting(messages).length === 1) return true;
    if (messages.some((row) => row.role === "bot" && row.kind !== "options" && row.text && !row.helperIntro)) {
      const context = messages.map(({kind,role,card}) => [role,kind,card?.requestType,card?.tool]);
      throw new Error("Expected pending approval, got " + JSON.stringify(context));
    }
    return false;
  });
  assert.ok(requests);
}

export async function transcript({ page, api, capture, mobile }) {
  const { bots } = await api("/api/bots?messages=0");
  const open = async (name) => {
    const bot = bots.find((candidate) => candidate.name === name);
    assert.ok(bot, "Missing " + name);
    const sidebar = page.locator("[data-sidebar-root]");
    if (mobile && !(await sidebar.isVisible())) {
      await page.getByRole("button", { name: "Open bot list", exact: true }).click();
    }
    await sidebar.locator('[data-sidebar-bot-row="' + bot.id + '"]').click();
    if (mobile) await sidebar.waitFor({ state: "hidden" });
    return bot;
  };

  const atlas = await open("Atlas");
  const messages = await history(api, atlas);
  const text = messages.map((row) => row.text);
  for (const [question, answer] of turns) {
    assert.ok(text.includes(question) && text.includes(answer), "Missing saved observatory turn");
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
    assert.ok(await first.evaluate((el) => el.getBoundingClientRect().top < innerHeight), "First turn out of view");
    await scroller.evaluate((el) => el.scrollTo({ top: el.scrollHeight, behavior: "instant" }));
    await page.waitForFunction((el) => el.scrollTop > 0 && el.scrollHeight - el.clientHeight - el.scrollTop < 3, scroller);
    await last.waitFor();
    assert.ok(await last.evaluate((el) => el.getBoundingClientRect().bottom > 0), "Last turn out of view");
    await capture("long-chat");
  } finally {
    await scroller.dispose();
  }

  const harbor = await open("Harbor");
  const requests = waiting(await history(api, harbor));
  assert.equal(requests.length, 1);
  assert.match(requests[0].card.tool,/bash|shell|command/i);
  await page.locator('[role="log"] [data-chat-bubble]').filter({ hasText: pendingPrompt }).first().waitFor();
  const approval = page.locator('[data-ask-card="approval"]:visible');
  await approval.waitFor();
  assert.equal(await approval.count(), 1);
  await approval.locator("[data-approval-title]").waitFor();
  for (const name of ["Approve", "Decline"]) {
    const button = approval.getByRole("button", { name, exact: true });
    await button.waitFor();
    assert.ok(await button.isEnabled(), "Pending " + name + " button disabled");
  }
  await capture("approval");
}
