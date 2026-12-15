import { permissionsFor, previewCommand, type Installation, type Permission } from "../../packages/plugin-sdk/index.ts";
import type { PluginAction, PluginResult } from "./types.ts";
import { PluginFailure, sdk } from "./validation.ts";

/** 宿主只接收已知的声明，实际发送、导入或创建日程仍由用户在对应原生入口确认。 */
export function renderAction(row: Installation, action: PluginAction): PluginResult {
  const { plugin } = row;
  const permissions = new Set(permissionsFor(plugin));
  const allow = (permission: Permission) => {
    if (!permissions.has(permission)) throw new PluginFailure(403, "该扩展未声明所需权限。");
  };
  const invalid = () => new PluginFailure(400, "清单中没有这项操作，请刷新后重试。");
  function command(index: number, values?: Record<string, string>): PluginResult {
    if (!plugin.commands[index]) throw invalid();
    const result = sdk(() => previewCommand(row, index, values));
    allow(result.target);
    if (result.steps.length) allow("workflow");
    return {
      kind: result.target, target: result.target, text: result.text, label: result.label, command: index,
      ...(result.steps.length && { steps: result.steps }),
    };
  }

  switch (action.type) {
    case "run": return command(action.command, action.values);
    case "preset": {
      const preset = plugin.presets?.[action.preset];
      if (!preset) throw invalid();
      return { ...command(preset.command, preset.values), label: preset.label };
    }
    case "team": {
      allow("team");
      if (!plugin.team?.length) throw invalid();
      return { kind: "team", label: plugin.name, text: plugin.description, team: plugin.team };
    }
    case "theme": {
      allow("theme");
      if (!plugin.theme) throw invalid();
      return { kind: "theme", label: plugin.name, text: plugin.description, theme: plugin.theme };
    }
    case "card": {
      allow("card");
      const card = plugin.cards?.[action.card];
      if (!card) throw invalid();
      return { kind: "card", label: card.title, text: card.body, command: card.command };
    }
    case "routine": {
      allow("trigger");
      const trigger = plugin.triggers?.[action.trigger];
      if (!trigger) throw invalid();
      return { ...command(trigger.command), kind: "routine", trigger, label: trigger.label };
    }
    default: throw invalid();
  }
}
