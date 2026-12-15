// 仅供 Actions 验收，复用真实 DSH 交付后的会话、原前端与宿主进程。
import assert from "node:assert/strict";

export async function verifyPreview({ page, workPath, sessionId, capture }) {
  assert.equal(process.env.GITHUB_ACTIONS, "true");
  const route = workPath + "/preview";
  const events = [];
  const observe = request => {
    if (new URL(request.url()).pathname === route) events.push(request.postDataJSON().action);
  };
  page.on("request", observe);
  const action = name => page.waitForResponse(response => new URL(response.url()).pathname === route &&
    response.request().postDataJSON().action === name, { timeout: 55_000 });
  const panel = page.locator("[data-computer-panel]:visible");
  const toggle = panel.locator("[data-work-preview-toggle]");
  const before = await panel.isVisible();
  try {
    if (!before) await page.locator('[data-tour="computer"]:visible').first().click();
    await toggle.click();
    assert.deepEqual(events, []);
    await panel.getByRole("button", { name: "取消", exact: true }).click();
    assert.deepEqual(events, []);
    await toggle.click();
    const [opened, frame] = await Promise.all([
      action("open"), action("frame"), panel.locator("[data-work-preview-confirm]").click(),
    ]);
    console.log("查看请求状态", opened.status(), "画面响应状态", frame.status(), frame.headers()["x-dsb-view-check"] ?? "");
    if (frame.headers()["x-dsb-view-counts"]) console.log("查看网络事件数", frame.headers()["x-dsb-view-counts"]);
    assert.equal(opened.status(), 200);
    const info = await opened.json();
    assert.deepEqual(Object.keys(info).sort(), ["lifetimeMs", "previewId"]);
    assert.equal(info.lifetimeMs, 300_000);
    assert.ok(!opened.url().includes("?") && !frame.url().includes("?"));
    if (frame.status() === 409) {
      const { error } = await frame.json();
      // 外层工作流程不记录普通异常原文。这里只记录预定义的判断分支，不输出地址、会话和返回正文。
      const check = /^未能核对原生对话的(页面地址|会话选择|会话容器|组件载入|会话编号|主会话区域|就绪状态|聊天内容|独立范围|隐藏侧栏|隔离样式|区域可见性|对话文字|区域尺寸|页面读取|画面稳定性)。/.exec(error);
      const label = check?.[1] ?? (error?.startsWith("个人服务缺少") ? "缺少浏览器" :
        error?.startsWith("个人服务的隔离浏览器") ? "浏览器启动" :
        error?.startsWith("查看已结束") ? "授权变化" : "宿主环境");
      console.error("原生只读查看未通过，需核对" + label);
    }
    assert.equal(frame.status(), 200);
    assert.equal(frame.headers()["content-type"], "image/png");
    assert.ok(frame.headers()["cache-control"].includes("no-store"));
    assert.ok(!frame.headers()["set-cookie"]);
    const image = panel.locator("img[data-work-preview]");
    await image.waitFor();
    const visible = await image.evaluate(async node => {
      await node.decode();
      if (!node.currentSrc.startsWith("blob:") || node.naturalWidth < 220 || node.naturalHeight < 120) return false;
      const canvas = document.createElement("canvas");
      canvas.width = node.naturalWidth;
      canvas.height = node.naturalHeight;
      const context = canvas.getContext("2d");
      context.drawImage(node, 0, 0);
      const bytes = context.getImageData(0, 0, canvas.width, canvas.height).data;
      let dark = 0, light = 0;
      for (let i = 0; i < bytes.length; i += 4) {
        const sum = bytes[i] + bytes[i + 1] + bytes[i + 2];
        if (sum < 450) dark++;
        if (sum > 650) light++;
      }
      return dark > 400 && light > 400;
    });
    assert.ok(visible, "当前 DSH 的只读画面没有正确绘制。");
    assert.equal(await panel.locator("iframe").count(), 0);
    assert.equal(await panel.getByRole("button", { name: "接管 DSH" }).count(), 0);
    await capture("dsh-readonly");
    const [closed] = await Promise.all([action("close"), toggle.click()]);
    assert.equal(closed.status(), 200);
    await image.waitFor({ state: "detached" });
    const retired = await page.evaluate(async ({ route, previewId, sessionId }) => {
      const response = await fetch(route, {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ action: "frame", previewId, sessionId }),
      });
      return response.status;
    }, { route, previewId: info.previewId, sessionId });
    assert.equal(retired, 409);
    if (!before) await page.locator('[data-tour="computer"]:visible').first().click();
  } finally {
    page.off("request", observe);
  }
}
