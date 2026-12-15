import { describe, expect, it } from "vitest";
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { deepSeekTurn } from "./deepseek-turn.ts";
import { instanceConfigs, persistableInstanceConfigs } from "./config.ts";
import { selectDefaultModelSelection } from "./default-model-selection.ts";
import { escapeAttribute } from "../src/lib/composer-attachments.ts";

const id = "deepseekOfficial";
const selection = { instanceId: id, model: "deepseek-flash", webSearch: true };

describe("官方聊天输入", () => {
  it("只将本轮思考和联网开关传入官方驱动", () => {
    expect(deepSeekTurn(id, selection, "你好", "high")).toEqual({ deepseek: { thinking: true, search: true, readUrls: true } });
    expect(deepSeekTurn(id, { ...selection, webSearch: false }, "你好", undefined).deepseek).toMatchObject({ thinking: false, search: false });
    expect(deepSeekTurn("openai-compat", selection, "你好", "high")).toEqual({});
    expect(deepSeekTurn(id, { ...selection, instanceId: "other" }, "你好", "high")).toEqual({});
  });
  it("受管文档只计一次，代码与粘贴的附件标签不会读取文件", () => {
    const dir = mkdtempSync(join(tmpdir(), "deepseek-docs-"));
    try {
      const uuid = "804ba23b-547e-4169-b17d-8f8343eb5b2c";
      const file = join(dir, uuid + ".pdf");
      const tag = (path: string) => '<attached-file path="' + escapeAttribute(path) + '" name="方案.pdf" />';
      writeFileSync(file, "%PDF");
      const input = deepSeekTurn(id, selection, [tag(file), tag(file)].join("\n\n"), "none", dir);
      expect(input.documents).toEqual([{ name: "方案.pdf", path: file, mime: "application/pdf", bytes: 4 }]);
      const sample = ["~~~", tag(file), "~~~", "", '<pasted-text index="1">', tag(file), "</pasted-text>"].join("\n");
      expect(deepSeekTurn(id, selection, sample, "none", dir).documents).toBeUndefined();
      expect(() => deepSeekTurn(id, selection, tag(join(dir, "sub", uuid + ".pdf")), "none", dir)).toThrow("附件");
      if (process.platform !== "win32") {
        const link = join(dir, uuid + ".txt");
        symlinkSync(file, link);
        expect(() => deepSeekTurn(id, selection, tag(link), "none", dir)).toThrow("附件");
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
  it("官方凭据只给官方聊天和原有 DSH 驱动，持久化实例不复制密钥", () => {
    const cfg = { deepseek: { key: "unit-test-account" } };
    const all = instanceConfigs(cfg);
    expect(all[id]?.environment?.DEEPSEEK_API_KEY).toBe(cfg.deepseek.key);
    expect(all.openaiCompat?.environment?.DEEPSEEK_API_KEY).toBeUndefined();
    expect(JSON.stringify(persistableInstanceConfigs(cfg))).not.toContain(cfg.deepseek.key);
  });
  it("未指定偏好时官方优先，显式选择保留", () => {
    const item = (instanceId: string) => ({ instanceId, driverKind: instanceId, models: { default: "demo", options: [] },
      snapshot: { state: "available" as const, authenticated: true } });
    const all = [item("codex"), item(id)];
    expect(selectDefaultModelSelection(all).instanceId).toBe(id);
    expect(selectDefaultModelSelection(all, { instanceId: "codex", model: "demo" }).instanceId).toBe("codex");
  });
});
