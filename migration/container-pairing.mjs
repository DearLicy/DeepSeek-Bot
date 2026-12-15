// 使用真实 HTTPS 网关和真实原生路由测试跨站设备配对。所有令牌仅保存在本进程内。
import assert from "node:assert/strict";

export async function verifyPages({ request, admin, botId, threadId, restart, begin, done }) {
  const pages = "https://dearlicy.github.io";
  const self = "https://bot.localhost";
  const parent = { origin: self, authorization: "Bearer " + admin };
  begin("配置的 Pages 来源通过 HTTPS 预检，个人服务为指定会话签发短码");
  const options = await request("/api/pages/exchange", {
    method: "OPTIONS",
    headers: { origin: pages, "access-control-request-method": "POST", "access-control-request-headers": "content-type" },
  });
  assert.equal(options.status, 204);
  assert.equal(options.headers["access-control-allow-origin"], pages);
  assert.equal(options.headers["access-control-allow-credentials"], undefined);
  const issued = await request("/api/pages/codes", {
    method: "POST", headers: { ...parent, "content-type": "application/json" },
    body: JSON.stringify({ botId, threadId, view: false }),
  });
  assert.equal(issued.status, 200);
  const { code, expiresAt } = JSON.parse(issued.text);
  assert.ok(typeof code === "string" && code.length >= 12 && expiresAt > Date.now());
  done();
  begin("设备短码仅本来源可兑换一次，已配对浏览器仅能读取获准会话");
  const exchange = origin => request("/api/pages/exchange", {
    method: "POST", headers: { origin, "content-type": "application/json" },
    body: JSON.stringify({ code, label: "容器网页设备" }),
  });
  const blocked = await exchange("https://other.example");
  assert.equal(blocked.status, 403);
  assert.equal(blocked.headers["access-control-allow-origin"], undefined);
  const result = await exchange(pages);
  assert.equal(result.status, 200);
  assert.equal(result.headers["set-cookie"], undefined);
  assert.equal(result.headers["access-control-allow-origin"], pages);
  const { id, token, view } = JSON.parse(result.text);
  assert.ok(id && token && view === false);
  const retry = await exchange(pages);
  assert.ok(retry.status >= 400 && retry.status < 500);
  const device = { origin: pages, authorization: "Bearer " + token };
  const state = await request("/api/bots", { headers: device });
  assert.equal(state.status, 200);
  const { bots } = JSON.parse(state.text);
  assert.ok(bots.length === 1 && bots[0].id === botId && bots[0].threadId === threadId);
  assert.ok(!state.text.includes(token) && !state.text.includes(admin));
  const devices = await request("/api/pages/devices", { headers: device });
  assert.equal(devices.status, 403);
  const preview = await request("/api/work/bots/" + botId + "/threads/" + threadId + "/preview", {
    method: "POST", headers: { ...device, "content-type": "application/json" }, body: "{}",
  });
  assert.equal(preview.status, 403);
  done();
  begin("重启后获准设备仍可连接，撤销后同一设备立即失效");
  const session = () => request("/api/pages/session", { headers: device });
  assert.equal((await session()).status, 200);
  await restart();
  const restored = await session();
  assert.equal(restored.status, 200);
  assert.ok(JSON.parse(restored.text).id === id);
  const revoke = await request("/api/pages/devices/" + id, { headers: parent, method: "DELETE" });
  assert.equal(revoke.status, 200);
  assert.equal((await session()).status, 401);
  assert.equal((await request("/api/bots", { headers: device })).status, 401);
  done();
}
