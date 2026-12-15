import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { configureDesktop, DESKTOP_APP_ID, DESKTOP_RELEASES, UPSTREAM_CLOUD_OFFERS } from "./desktop-distribution.mjs";
import { desktopPrivacy } from "./desktop-privacy.mjs";
import { analyticsSilenced, launchAnalyticsVerdict } from "./launch-analytics.mjs";
import { chatLinkFrom } from "./chat-link.mjs";
import { packageUrlFromDeepLink } from "./package-link.mjs";
import { parseServerInput } from "./server-address.mjs";
import { HOST_BUNDLE_ID, launcherLink } from "./app-install/names.mjs";

function fixture(t, custom = "") {
  const directory = mkdtempSync(path.join(tmpdir(), "deepseek-bot-identity-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const paths = { appData: directory };
  const app = {
    setName(name) { this.name = name; },
    setAppUserModelId(id) { this.appId = id; },
    getPath(key) { return paths[key]; },
    setPath(key, value) { paths[key] = value; },
    commandLine: { getSwitchValue: (key) => key === "user-data-dir" && custom ? path.join(directory, custom) : "" },
  };
  return { app, paths, directory };
}

test("the installed app, Chromium session, helper identity and local launchers use the same distribution", (t) => {
  const { app, paths, directory } = fixture(t);
  const legacy = path.join(directory, "openmausbot");
  mkdirSync(legacy);
  writeFileSync(path.join(legacy, "preferences.json"), "{}");
  configureDesktop(app, {}, "win32");
  assert.equal(app.name, "DeepSeek Bot");
  assert.equal(app.appId, "com.dearlicy.deepseekbot");
  assert.equal(HOST_BUNDLE_ID, DESKTOP_APP_ID);
  assert.equal(paths.userData, path.join(directory, "deepseek-bot"));
  assert.equal(paths.sessionData, paths.userData);
  assert.ok(existsSync(paths.userData));
  assert.equal(existsSync(path.join(paths.userData, "preferences.json")), false);
  assert.equal(readFileSync(path.join(legacy, "preferences.json"), "utf8"), "{}");
  assert.equal(launcherLink("la_1234567890123456"), "deepseek-bot://app/la_1234567890123456?window=1");
});

test("the desktop never opts into upstream telemetry or broker registration at boot", (t) => {
  const { app, paths, directory } = fixture(t, "alternate-profile");
  const env = { OMB_TELEMETRY: "1", OMB_DAILY_CHECKIN: "1" };
  configureDesktop(app, env, "linux");
  assert.equal(paths.userData, path.join(directory, "alternate-profile"));
  assert.equal(UPSTREAM_CLOUD_OFFERS, false);
  assert.equal(env.OMB_COMPOSIO_BROKER, "off");
  assert.equal(env.OMB_USAGE_DATA_OPTED_OUT, "1");
  assert.equal(analyticsSilenced({ packaged: true, env }), true);
  assert.equal(launchAnalyticsVerdict({ packaged: true, env, choice: true, onboarded: true }), "drop");
  const privacy = desktopPrivacy(() => ({ privacy: { usageData: true, dailyCheckin: true } }), env);
  assert.deepEqual([privacy.usageData, privacy.dailyCheckin], [false, false]);
  const personal = { OMB_COMPOSIO_BROKER_URL: "https://broker.example" };
  configureDesktop(app, personal, "linux");
  assert.equal(personal.OMB_COMPOSIO_BROKER, undefined);
});

test("packager metadata agrees with runtime and the release feed belongs to this repository", () => {
  const builder = readFileSync(new URL("../electron-builder.yml", import.meta.url), "utf8");
  const manifest = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
  assert.equal(manifest.name, "deepseek-bot");
  assert.equal(manifest.desktopName, DESKTOP_APP_ID + ".desktop");
  assert.equal(manifest.main, "electron/boot.mjs");
  assert.deepEqual(DESKTOP_RELEASES, { provider: "github", owner: "DearLicy", repo: "DeepSeek-Bot" });
  for (const line of ["appId: " + DESKTOP_APP_ID, "productName: DeepSeek Bot", "schemes: [deepseek-bot]",
    "owner: " + DESKTOP_RELEASES.owner, "repo: " + DESKTOP_RELEASES.repo, "executableName: deepseek-bot"]) {
    assert.ok(builder.split(/\r?\n/).some(value => value.trim() === line), line);
  }
  assert.doesNotMatch(builder, /owner: milind-soni|schemes: \[openmausbot\]/);
});

test("the desktop handles its own links and leaves old app links to the old installation", () => {
  const target = "https://github.com/DearLicy/DeepSeek-Bot/blob/main/example.json";
  assert.equal(chatLinkFrom("deepseek-bot://thread/one?bot=a"), "deepseek-bot://thread/one?bot=a");
  assert.equal(chatLinkFrom("openmausbot://thread/one?bot=a"), null);
  assert.equal(packageUrlFromDeepLink("deepseek-bot://install?url=" + encodeURIComponent(target)), target);
  assert.equal(packageUrlFromDeepLink("openmausbot://install?url=" + encodeURIComponent(target)), null);
  assert.equal(parseServerInput("openmausbot://pair?address=https%3A%2F%2Fexample.org").ok, false);
});
