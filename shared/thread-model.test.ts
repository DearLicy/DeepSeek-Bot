import { describe, expect, it } from "vitest";
import { followBotModel, sameModelSelection, threadsOnOwnModel } from "./thread-model.ts";

describe("会话联网搜索偏好", () => {
  const model = { instanceId: "deepseekOfficial", model: "deepseek-flash" };
  const search = { ...model, webSearch: true };
  it("旧记录缺省关闭，开启后是独立的会话选择", () => {
    expect(sameModelSelection(model, { ...model, webSearch: false })).toBe(true);
    expect(sameModelSelection(model, search)).toBe(false);
    const custom = { followsBotModel: false, modelSelection: search };
    const follows = { followsBotModel: true, modelSelection: model };
    expect(threadsOnOwnModel(model, [custom, follows])).toEqual([custom]);
    const changed = { ...model, effort: "low" as const };
    expect(followBotModel(changed, [custom, follows])).toEqual([custom, { ...follows, modelSelection: changed }]);
  });
});
