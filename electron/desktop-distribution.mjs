import { mkdirSync } from "node:fs";
import path from "node:path";

export const DESKTOP_APP_ID = "com.dearlicy.deepseekbot";
export const DESKTOP_RELEASES = Object.freeze({ provider: "github", owner: "DearLicy", repo: "DeepSeek-Bot" });
export const UPSTREAM_CLOUD_OFFERS = false;

/** Set the Electron profile before the compile cache, session, credentials or single-instance lock are opened. */
export function configureDesktop(app, env = process.env, platform = process.platform) {
  app.setName("DeepSeek Bot");
  if (platform === "win32") app.setAppUserModelId(DESKTOP_APP_ID);
  const profile = app.commandLine.getSwitchValue("user-data-dir") || path.join(app.getPath("appData"), "deepseek-bot");
  mkdirSync(profile, { recursive: true, mode: 0o700 });
  app.setPath("userData", profile);
  app.setPath("sessionData", profile);

  // The original desktop records launches and daily presence under independent switches.
  env.OMB_TELEMETRY = "0";
  env.OMB_DAILY_CHECKIN = "0";
  env.OMB_USAGE_DATA_OPTED_OUT = "1";
  if (!env.OMB_COMPOSIO_BROKER_URL?.trim()) env.OMB_COMPOSIO_BROKER = "off";
}
