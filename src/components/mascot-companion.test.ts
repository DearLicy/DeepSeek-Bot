import { describe, expect, it } from "vitest";
import { CURSOR_STATES, EXPRESSION_COUNT, POOLS } from "./CursorAvatar";
import { companionEyes, companionMouths, companionPose, type CompanionFrame } from "./mascot-companion";

const sample: CompanionFrame = { state: "idle", phase: 0, elapsed: 0, strength: 1, lookX: 0, lookY: 0, compact: false };

describe("小伙伴的表情和动作", () => {
  it("原有表情编号全部可用，每只眼睛都能逐点平滑过渡", () => {
    expect(companionEyes).toHaveLength(EXPRESSION_COUNT);
    expect(companionMouths).toHaveLength(EXPRESSION_COUNT);
    for (const state of CURSOR_STATES) {
      for (const index of POOLS[state]) {
        const [left, right] = companionEyes[index];
        expect(left).toHaveLength(48);
        expect(right).toHaveLength(48);
        expect(Math.max(...left.map(([x]) => x))).toBeLessThan(Math.min(...right.map(([x]) => x)));
      }
    }
  });

  it("点头、探头、举手和弹跳对应不同状态", () => {
    const work = companionPose({ ...sample, state: "working", elapsed: 115 });
    expect(work.left).toBeGreaterThan(work.right);
    expect(work.offset).toBeGreaterThan(0);
    const thinking = companionPose({ ...sample, state: "thinking" });
    expect(thinking.turn).toBeLessThan(0);
    expect(thinking.left).toBeGreaterThan(thinking.right);
    const search = companionPose({ ...sample, state: "searching" });
    expect(search.right).toBeGreaterThan(search.left);
    const success = companionPose({ ...sample, state: "celebrate", elapsed: 160 });
    expect(success.left).toBeGreaterThan(40);
    expect(success.stride).toBeGreaterThan(0);
    expect(success.squash).toBeGreaterThan(1);
  });

  it("视线带动头部朝左右两侧偏转", () => {
    expect(companionPose({ ...sample, lookX: -1 }).turn).toBeLessThan(0);
    expect(companionPose({ ...sample, lookX: 1 }).turn).toBeGreaterThan(0);
  });

  it("减少动态效果时各状态没有随时间漂移", () => {
    for (const state of CURSOR_STATES) {
      const still = { ...sample, state, strength: 0 };
      const before = companionPose(still);
      const after = companionPose({ ...still, elapsed: 5937, phase: 0.3 });
      for (const key of Object.keys(before) as Array<keyof typeof before>) {
        expect(after[key]).toBeCloseTo(before[key], 7);
      }
    }
  });
});
