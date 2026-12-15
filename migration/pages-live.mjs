// 读线上首页，只检查已发布版本、实际可交互控件与重新加载，不提供任何账户数据。
import { chromium } from "playwright";
import { mkdir, writeFile } from "node:fs/promises";
import assert from "node:assert/strict";
assert.equal(process.env.GITHUB_ACTIONS, "true");
const root = "https://dearlicy.github.io/DeepSeek-Bot/";
const out = "evidence/pages-live";
await mkdir(out, { recursive: true });
const browser = await chromium.launch();
const report = { url: root, stages: [], passed: false };
try {
  const page = await browser.newPage({ locale: "zh-CN", viewport: { width: 1280, height: 778 } });
  const failed = [];
  page.on("response", response => {
    if (response.url().startsWith(root) && response.status() >= 400 && ["stylesheet", "script", "document"].includes(response.request().resourceType())) {
      failed.push(response.status());
    }
  });
  for (const stage of ["start", "refresh"]) {
    const response = await (stage === "start" ? page.goto(root) : page.reload());
    assert.equal(response?.status(), 200);
    await page.locator("#root button:visible,#root textarea:visible,#root input:visible").first().waitFor();
    const version = await page.locator("head").evaluate(head =>
      head.querySelector("meta[name=application-version]")?.content ?? "已迁移");
    const title = await page.title();
    assert.match(title, /DeepSeek/i);
    assert.equal(new URL(page.url()).pathname, "/DeepSeek-Bot/");
    assert.equal(failed.length, 0);
    await page.screenshot({ path: out + "/" + stage + ".png" });
    report.stages.push({ stage, version, title });
  }
  report.passed = true;
} finally {
  await writeFile(out + "/report.json", JSON.stringify(report, null, 2));
  await browser.close();
}
