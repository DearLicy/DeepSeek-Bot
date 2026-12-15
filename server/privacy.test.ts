import { afterEach, describe, expect, it } from "vitest";

import { privacyStatus } from "../shared/privacy.ts";
import { boxEnvironment } from "./bot-box/env.ts";
import { bindPrivacy, carriedOptOut, currentPrivacy, ENGINE_TELEMETRY_OPT_OUT, usageDataOn, withEngineTelemetryChoice } from "./privacy.ts";

afterEach(() => bindPrivacy(() => ({})));

describe("the privacy switches in force", () => {
  it("leaves both outgoing data switches off unless individually enabled", () => {
    expect(privacyStatus(undefined, {})).toMatchObject({ usageData: false, dailyCheckin: false, usageDataChoice: false, dailyCheckinChoice: false });
    expect(privacyStatus({ usageData: true }, {})).toMatchObject({ usageData: true, dailyCheckin: false });
    expect(privacyStatus({ dailyCheckin: true }, {})).toMatchObject({ usageData: false, dailyCheckin: true });
  });

  it("honours environment opt-outs even for a saved opt-in", () => {
    const optIn = { usageData: true, dailyCheckin: true };
    for (const value of ["0", "false", "off", "no"]) {
      expect(privacyStatus(optIn, { OMB_TELEMETRY: value })).toMatchObject({ usageData: false, usageDataForcedBy: "OMB_TELEMETRY", dailyCheckin: true });
    }
    expect(privacyStatus(optIn, { DO_NOT_TRACK: "1" })).toMatchObject({ usageData: false, usageDataForcedBy: "DO_NOT_TRACK", dailyCheckin: true });
    for (const env of [{ OMB_TELEMETRY: "1" }, { DO_NOT_TRACK: "0" }, { DO_NOT_TRACK: "" }, { DO_NOT_TRACK: "false" }]) {
      expect(privacyStatus(undefined, env)).toMatchObject({ usageData: false, dailyCheckin: false });
      expect(privacyStatus(optIn, env)).toMatchObject(optIn);
    }
    expect(privacyStatus(optIn, { OMB_DAILY_CHECKIN: "0" })).toMatchObject({ usageData: true, dailyCheckin: false, dailyCheckinForcedBy: "OMB_DAILY_CHECKIN" });
  });

  it("reads the live config on every use", () => {
    const cfg: { privacy?: { usageData?: boolean } } = {};
    bindPrivacy(() => cfg);
    expect(usageDataOn({})).toBe(false);
    cfg.privacy = { usageData: true };
    expect(usageDataOn({})).toBe(true);
    expect(currentPrivacy({})).toMatchObject({ usageData: true, dailyCheckin: false });
  });
});

describe("Off the grid", () => {
  it("is off by default, and on, holds both detailed switches off while keeping their own choices to come back", () => {
    expect(privacyStatus(undefined, {})).toMatchObject({ offTheGrid: false, usageData: false, dailyCheckin: false });
    const on = privacyStatus({ offTheGrid: true, usageData: true, dailyCheckin: false }, {});
    expect(on).toEqual({ offTheGrid: true, usageDataChoice: true, dailyCheckinChoice: false, usageData: false, dailyCheckin: false });
    // Turned off again, the detailed choices are back as they were.
    expect(privacyStatus({ offTheGrid: false, usageData: true, dailyCheckin: false }, {})).toMatchObject({ usageData: true, dailyCheckin: false });
  });

  it("OMB_OFF_THE_GRID=1 forces it on for the server and every page, whatever config.json says; DO_NOT_TRACK still means usage data only", () => {
    expect(privacyStatus({ offTheGrid: false }, { OMB_OFF_THE_GRID: "1" })).toMatchObject({ offTheGrid: true, offTheGridForcedBy: "OMB_OFF_THE_GRID", usageData: false, dailyCheckin: false });
    expect(privacyStatus(undefined, { OMB_OFF_THE_GRID: "0" })).toMatchObject({ offTheGrid: false, usageData: false });
    expect(privacyStatus({ usageData: true, dailyCheckin: true }, { DO_NOT_TRACK: "1" })).toMatchObject({ offTheGrid: false, usageData: false, dailyCheckin: true });
  });

  it("turns @devs off and gives the engines their opt-outs, through usage data", () => {
    const cfg = { privacy: { offTheGrid: true, usageData: true } };
    bindPrivacy(() => cfg);
    expect(usageDataOn({})).toBe(false);
    expect(withEngineTelemetryChoice({ PATH: "/bin" }, usageDataOn({}))).toMatchObject(ENGINE_TELEMETRY_OPT_OUT);
    cfg.privacy.offTheGrid = false;
    expect(usageDataOn({})).toBe(true);
  });
});

describe("an opt-out the desktop app kept before the server had a switch", () => {
  it("is kept by the desktop's server once, while the server has no choice of its own", () => {
    const off = { OMB_USAGE_DATA_OPTED_OUT: "1" };
    expect(carriedOptOut(undefined, off)).toEqual({ privacy: { usageData: false } });
    expect(carriedOptOut({ dailyCheckin: false }, off)).toEqual({ privacy: { dailyCheckin: false, usageData: false } });
    expect(carriedOptOut({ usageData: true }, off), "a choice the server kept stands").toBeNull();
    expect(carriedOptOut(undefined, {})).toBeNull();
  });
});

describe("the engines' own telemetry", () => {
  it("gets Gemini CLI's, Qwen Code's and Kimi CLI's documented opt-outs only while usage data is off, and nothing of Claude Code's", () => {
    expect(withEngineTelemetryChoice({ PATH: "/bin" }, true)).toEqual({ PATH: "/bin" });
    expect(withEngineTelemetryChoice({ PATH: "/bin" }, false)).toEqual({ PATH: "/bin", GEMINI_TELEMETRY_ENABLED: "false", QWEN_TELEMETRY_ENABLED: "false",
      QWEN_USAGE_STATISTICS_ENABLED: "false", KIMI_DISABLE_TELEMETRY: "1" });
    for (const claude of ["DISABLE_TELEMETRY", "DISABLE_ERROR_REPORTING", "CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC"]) expect(ENGINE_TELEMETRY_OPT_OUT).not.toHaveProperty(claude);
  });

  it("reaches an engine inside the bot box", () => {
    expect(boxEnvironment({ ...ENGINE_TELEMETRY_OPT_OUT })).toEqual(ENGINE_TELEMETRY_OPT_OUT);
  });
});
