// 清单是纯 JSON。工具、网络、脚本与原生模块只属于独立的 DSH 扩展层。
import { holdsCredential } from "../../shared/redact.ts";

export type PluginPlatform = "desktop" | "server" | "pages";
export type Permission = "draft" | "work" | "team" | "theme" | "card" | "workflow" | "trigger";
export type Field = { key: string; label: string; initial: string; choices?: string[] };
export type Command = {
  label: string;
  target: "draft" | "work";
  template: string;
  steps?: string[];
  slash?: string;
  form?: Field[];
};
export type Trigger =
  | { label: string; command: number; type: "daily"; time: string }
  | { label: string; command: number; type: "event"; event: string };
export type Card = { title: string; body: string; command?: number };
export type Theme = { mode: "light" | "dark" | "system"; accent?: string };
export type Plugin = {
  format: 1 | 2;
  id: string;
  name: string;
  version: string;
  description: string;
  author: string;
  license?: string;
  category?: string;
  changes?: string;
  team?: { name: string; instructions: string }[];
  settings?: Field[];
  requires?: { id: string; minVersion: string }[];
  commands: Command[];
  platforms?: PluginPlatform[];
  permissions?: Permission[];
  conflicts?: string[];
  cards?: Card[];
  theme?: Theme;
  presets?: { label: string; command: number; values: Record<string, string> }[];
  triggers?: Trigger[];
  migrations?: { from: string; to: string; values?: Record<string, string> }[];
};

export const MAX_BYTES = 64 * 1024;
export const MAX_DRAFT = 16_000;
const identifier = /^[a-z][a-z0-9-]{0,39}$/;
const versionPattern = /^(?:0|[1-9]\d{0,5})(?:\.(?:0|[1-9]\d{0,5})){2}$/;
const reserved = new Set(["goal", "schedule", "setup", "burst", "btw", "byb", "refine", "work", "dsh", "fork", "new", "new-chat", "archive", "delete", "context", "compact", "clear", "stop"]);
const placeholders = /\{\{([a-z][a-z0-9-]*)\}\}/g;
const platforms: PluginPlatform[] = ["desktop", "server", "pages"];

export function check(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

export function record(value: unknown, fields: readonly string[]): asserts value is Record<string, unknown> {
  check(value && typeof value === "object" && !Array.isArray(value) &&
    [Object.prototype, null].includes(Object.getPrototypeOf(value)), "请提供 JSON 对象");
  for (const key of Reflect.ownKeys(value)) {
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    check(typeof key === "string" && fields.includes(key) && descriptor?.enumerable && "value" in descriptor,
      "清单中含有不支持的字段");
  }
}

function array(value: unknown, msg: string, min = 1, max = 8): asserts value is unknown[] {
  check(Array.isArray(value) && value.length >= min && value.length <= max, msg);
  check(Reflect.ownKeys(value).length === value.length + 1 &&
    Array.from({ length: value.length }, (_, i) => Object.getOwnPropertyDescriptor(value, i))
      .every(item => item?.enumerable && "value" in item), "请提供无额外属性的 JSON 数组");
}

export function text(value: unknown, label: string, limit: number, multiline = false): asserts value is string {
  check(typeof value === "string" && value.trim() && value.length <= limit &&
    !/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\u200b\u202a-\u202e\u2066-\u2069\ud800-\udfff]/u.test(value) &&
    (multiline || !/[\t\n\r\u2028\u2029]/u.test(value)), label + "应为 1 至 " + limit + " 个可见字符");
  check(!holdsCredential(value) && !/\b(?:bearer\s+\S{8,}|(?:api[_-]?key|password|access[_-]?token)\s*[=:]\s*\S{6,})/i.test(value),
    "请移除清单或输入中的密钥、令牌和密码");
}

export function validateId(value: unknown): asserts value is string {
  check(typeof value === "string" && identifier.test(value) && value !== "constructor" && value !== "prototype",
    "标识限 40 位小写字母、数字和短横线，以字母开头");
  text(value, "标识", 40);
}

export function validateVersion(value: unknown): asserts value is string {
  check(typeof value === "string" && versionPattern.test(value), "请使用形如 1.0.0 的版本号");
}

export function isNewer(next: string, current: string): boolean {
  validateVersion(next);
  validateVersion(current);
  const a = next.split(".").map(Number), b = current.split(".").map(Number);
  for (let i = 0; i < 3; i++) if (a[i] !== b[i]) return a[i] > b[i];
  return false;
}

// 配置和表单会写入预览、草稿或磁盘。拒绝明显索要凭据的字段，保留词元数量等正常参数。
function requestsCredential(value: string): boolean {
  const name = value.normalize("NFKC").toLowerCase().replace(/[^\p{L}\p{N}]/gu, "");
  return /(?:apikey|accesskey|privatekey|secretkey|apisecret|clientsecret|password|passwd|密钥|秘钥|私钥|密码|口令)/.test(name) ||
    /^(?:secret|passphrase)$/.test(name) ||
    /(?:token|令牌)(?:$|必填|选填|可选|required|optional)/.test(name);
}

function fields(value: unknown, keys: Set<string>): asserts value is Field[] | undefined {
  if (value === undefined) return;
  array(value, "最多设置 8 个选项", 0);
  for (const item of value) {
    record(item, ["key", "label", "initial", "choices"]);
    validateId(item.key);
    check(!keys.has(item.key), "存在重复设置项");
    keys.add(item.key);
    text(item.label, "设置名", 32);
    check(!requestsCredential(item.key) && !requestsCredential(item.label),
      "插件设置和表单不能要求输入密钥、密码或令牌");
    text(item.initial, "默认值", 128);
    if (item.choices !== undefined) {
      array(item.choices, "每项最多 12 个选项", 1, 12);
      check(item.choices.includes(item.initial) && new Set(item.choices).size === item.choices.length,
        "选项须包含默认值且不能重复");
      for (const choice of item.choices) text(choice, "可选值", 128);
    }
  }
}

export function configure(fields: readonly Field[] = [], values: Record<string, string> = {}): Record<string, string> {
  record(values, fields.map(f => f.key));
  return Object.fromEntries(fields.map(({ key, initial, label, choices }) => {
    const value = Object.hasOwn(values, key) ? values[key] : initial;
    text(value, label, 128);
    check(!choices || choices.includes(value), label + "不在可选范围内");
    return [key, value];
  }));
}

export function render(command: Command, config: Record<string, string>, values: Record<string, string> = {}) {
  const combined = { ...config, ...configure(command.form, values) };
  const replace = (template: string) => {
    const result = template.replace(placeholders, (_match, key: string) => {
      check(Object.hasOwn(combined, key), "模板引用了无效的设置项");
      return combined[key];
    });
    check(result.length <= MAX_DRAFT, "展开后的草稿过长，请缩短输入");
    return result;
  };
  const steps = command.steps?.map(replace) ?? [];
  const draft = [replace(command.template), ...steps.map((step, index) => (index + 1) + ". " + step)].join("\n");
  text(draft, "展开后的草稿", MAX_DRAFT, true);
  check(!/^\s*\/[a-z][\w-]*(?:\s|$)/i.test(draft), "请勿在草稿开头调用其他命令");
  return { text: draft, steps };
}

export function permissionsFor(plugin: Plugin): Permission[] {
  const permissions = new Set<Permission>();
  for (const cmd of plugin.commands) {
    permissions.add(cmd.target);
    if (cmd.steps) permissions.add("workflow");
  }
  if (plugin.team) permissions.add("team");
  if (plugin.theme) permissions.add("theme");
  if (plugin.cards) permissions.add("card");
  if (plugin.triggers) permissions.add("trigger");
  return [...permissions];
}

export function supportsPlatform(plugin: Plugin, platform: PluginPlatform): boolean {
  return (plugin.platforms ?? platforms).includes(platform);
}

function commandIndex(value: unknown, commands: Command[]): asserts value is number {
  check(typeof value === "number" && Number.isInteger(value) && value >= 0 && value < commands.length, "请引用有效的指令编号");
}

function extension(value: Record<string, unknown>, commands: Command[], settings: Field[]) {
  array(value.platforms, "请选择支持的平台", 1, platforms.length);
  check(value.platforms.every(p => platforms.includes(p as PluginPlatform)) &&
    new Set(value.platforms).size === value.platforms.length, "平台声明不能重复或包含未知平台");
  if (value.conflicts !== undefined) {
    array(value.conflicts, "最多声明 8 项冲突", 0);
    const dependencies = (value as Plugin).requires ?? [];
    for (const id of value.conflicts) {
      validateId(id);
      check(id !== value.id && !dependencies.some(item => item.id === id), "不能与自身或所需依赖冲突");
    }
    check(new Set(value.conflicts).size === value.conflicts.length, "冲突声明重复");
  }
  if (value.theme !== undefined) {
    record(value.theme, ["mode", "accent"]);
    const { mode, accent } = value.theme;
    check(mode === "light" || mode === "dark" || mode === "system", "主题模式无效");
    check(accent === undefined || (typeof accent === "string" && /^#[0-9a-f]{6}$/i.test(accent)), "主题色需要六位十六进制色值");
  }
  if (value.cards !== undefined) {
    array(value.cards, "卡片需要 1 至 8 项");
    for (const card of value.cards) {
      record(card, ["title", "body", "command"]);
      text(card.title, "卡片标题", 60);
      text(card.body, "卡片内容", 2000, true);
      if (card.command !== undefined) commandIndex(card.command, commands);
    }
  }
  if (value.presets !== undefined) {
    array(value.presets, "预设需要 1 至 8 项");
    const names = new Set<string>();
    for (const item of value.presets) {
      record(item, ["label", "command", "values"]);
      text(item.label, "预设名称", 32);
      check(!names.has(item.label), "预设名称重复");
      names.add(item.label);
      commandIndex(item.command, commands);
      const command = commands[item.command];
      const form = command.form;
      check(form?.length, "预设仅可绑定带表单的指令");
      record(item.values, form.map(item => item.key));
      check(Object.keys(item.values).length, "预设需指定至少一个表单值");
      render(command, configure(settings), item.values as Record<string, string>);
    }
  }
  if (value.triggers !== undefined) {
    array(value.triggers, "触发器需要 1 至 8 项");
    const rules = new Set<string>();
    for (const trigger of value.triggers) {
      record(trigger, ["type", "label", "command", "time", "event"]);
      text(trigger.label, "触发器名称", 32);
      commandIndex(trigger.command, commands);
      if (trigger.type === "daily") {
        check(!Object.hasOwn(trigger, "event") && typeof trigger.time === "string" &&
          /^([01][0-9]|2[0-3]):[0-5][0-9]$/.test(trigger.time), "每日触发时间请使用 24 小时制");
      } else {
        check(trigger.type === "event" && !Object.hasOwn(trigger, "time"), "触发器类型无效");
        validateId(trigger.event);
      }
      const key = [trigger.type, trigger.event ?? trigger.time, trigger.command].join("/");
      check(!rules.has(key), "触发规则重复");
      rules.add(key);
    }
  }
  if (value.migrations !== undefined) {
    array(value.migrations, "配置迁移需要 1 至 8 项");
    const sources = new Set<string>(), destinations = new Set<string>();
    for (const item of value.migrations) {
      record(item, ["from", "to", "values"]);
      validateId(item.from);
      validateId(item.to);
      const target = settings.find(field => field.key === item.to);
      check(target && !sources.has(item.from) && !destinations.has(item.to), "配置迁移存在冲突或目标不存在");
      sources.add(item.from);
      destinations.add(item.to);
      if (item.values !== undefined) {
        check(item.values && typeof item.values === "object", "请提供迁移值映射");
        const keys = Object.keys(item.values);
        record(item.values, keys);
        array(keys, "迁移值映射需要 1 至 12 项", 1, 12);
        for (const key of keys) {
          text(key, "原选项", 128);
          check(!["__proto__", "constructor", "prototype"].includes(key), "迁移值映射含保留名");
          configure([target], { [target.key]: item.values[key] as string });
        }
      }
    }
  }
  array(value.permissions, "格式 2 需要明确权限", 1, 7);
  const required = permissionsFor(value as Plugin);
  check(required.length === value.permissions.length && required.every(p => (value.permissions as unknown[]).includes(p)),
    "权限声明必须与指令、步骤和扩展内容完全对应");
}

export function validatePlugin(value: unknown): asserts value is Plugin {
  const common = ["format", "id", "name", "version", "description", "author", "requires", "settings",
    "commands", "license", "changes", "category", "team"];
  const extra = ["platforms", "permissions", "conflicts", "cards", "theme", "presets", "triggers", "migrations"];
  record(value, [...common, ...extra]);
  check(value.format === 1 || value.format === 2, "仅支持 Bot 插件格式 1 和 2");
  if (value.format === 1) record(value, common);
  validateId(value.id);
  validateVersion(value.version);
  text(value.name, "名称", 40);
  text(value.description, "简介", 240);
  text(value.author, "作者", 60);
  if (value.license !== undefined) text(value.license, "许可证", 64);
  if (value.category !== undefined) text(value.category, "分类", 20);
  if (value.changes !== undefined) text(value.changes, "更新记录", 1000, true);
  if (value.team !== undefined) {
    array(value.team, "团队需要 1 至 8 位成员");
    const names = new Set<string>();
    for (const member of value.team) {
      record(member, ["name", "instructions"]);
      text(member.name, "Bot 名称", 28);
      text(member.instructions, "Bot 职责", 2000, true);
      check(!names.has(member.name), "请移除重名成员");
      names.add(member.name);
    }
  }
  const keys = new Set<string>();
  fields(value.settings, keys);
  if (value.requires !== undefined) {
    array(value.requires, "最多依赖 8 个插件", 0);
    const dependencies = new Set<string>();
    for (const requirement of value.requires) {
      record(requirement, ["id", "minVersion"]);
      validateId(requirement.id);
      validateVersion(requirement.minVersion);
      check(requirement.id !== value.id && !dependencies.has(requirement.id), "请移除重复或自身依赖");
      dependencies.add(requirement.id);
    }
  }
  array(value.commands, "每个插件需要 1 至 8 条指令");
  const labels = new Set<string>(), shortcuts = new Set<string>();
  for (const command of value.commands) {
    const allowed = ["label", "target", "template", "steps"];
    record(command, value.format === 2 ? [...allowed, "slash", "form"] : allowed);
    text(command.label, "指令名", 32);
    check(!labels.has(command.label), "指令名称重复");
    labels.add(command.label);
    check(command.target === "draft" || command.target === "work", "仅支持聊天和工作草稿");
    if (command.steps !== undefined) array(command.steps, "工作流需要 1 至 8 个步骤");
    if (command.slash !== undefined) {
      validateId(command.slash);
      check(!reserved.has(command.slash) && !shortcuts.has(command.slash), "快捷命令重复或已由程序保留");
      shortcuts.add(command.slash);
    }
    const local = new Set(keys);
    fields(command.form, local);
    for (const template of [command.template, ...(command.steps ?? [])]) {
      text(template, "模板", 2000, true);
      for (const [, key] of template.matchAll(placeholders)) check(local.has(key), "模板引用了未定义的设置项");
      check(!/\{\{|\}\}/.test(template.replace(placeholders, "")), "模板变量需使用 {{key}} 格式");
    }
    render(command as Command, configure(value.settings));
  }
  if (value.format === 2) extension(value, value.commands as Command[], value.settings ?? []);
  check(new TextEncoder().encode(JSON.stringify(value)).length <= MAX_BYTES, "插件文件不能超过 64 KiB");
}

// JSON.parse 默认用最后一次赋值覆盖同名字段。按解码后的键检查，避免审核工具和宿主读取不同的声明。
export function readJson(raw: string, message: string): unknown {
  check(typeof raw === "string", message);
  let value: unknown;
  try { value = JSON.parse(raw); } catch { throw new Error(message); }
  const objects: Set<string>[] = [];
  for (const [token, key] of raw.matchAll(/[{}]|("(?:[^"\\]|\\.)*")(?:\s*:)?/g)) {
    if (token === "{") {
      check(objects.length < 12, "JSON 对象嵌套过深");
      objects.push(new Set());
    } else if (token === "}") {
      objects.pop();
    } else if (token.endsWith(":")) {
      const name: string = JSON.parse(key);
      const fields = objects.at(-1);
      check(fields && !fields.has(name), "JSON 对象的字段重复");
      fields.add(name);
    }
  }
  return value;
}

export function parsePlugin(json: string): Plugin {
  check(typeof json === "string" && new TextEncoder().encode(json).length <= MAX_BYTES, "插件文件不能超过 64 KiB");
  const value = readJson(json.replace(/^\uFEFF/u, ""), "无法读取插件文件，请检查 JSON 格式");
  validatePlugin(value);
  return value;
}

export function definePlugin(value: Plugin): Plugin {
  validatePlugin(value);
  return parsePlugin(JSON.stringify(value));
}
