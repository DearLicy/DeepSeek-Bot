/** Bot plugins are data. No JS entrypoint, app objects, environment or network access. */
export type Plugin = {
  format: 1
  id: string
  name: string
  version: string
  description: string
  author: string
  license?: string
  category?: string
  changes?: string
  team?: { name: string; instructions: string }[]
  settings?: { key: string; label: string; initial: string; choices?: string[] }[]
  requires?: { id: string; minVersion: string }[]
  commands: { label: string; target: 'draft' | 'work'; template: string; steps?: string[] }[]
}

export type Source = { index: string; sha256: string }
type Release = {
  plugin: Plugin
  config: Record<string, string>
  source?: Source
}
export type Scope = { bot?: string; workspace?: string }
export type Installation = Release & {
  enabled: boolean
  scope?: Scope
  pinned?: boolean
  previous?: Release
}

export type Registry = Installation[]
export type Shortcut = {
  id: string
  pluginId: string
  label: string
  target: 'draft' | 'work'
  text: string
}

export const MAX_BYTES = 64 * 1024
const MAX_REGISTRY_BYTES = 4 * 1024 * 1024
const MAX_PLUGINS = 64
const versionPattern = /^(?:0|[1-9]\d{0,5})(?:\.(?:0|[1-9]\d{0,5})){2}$/
const identifier = /^[a-z][a-z0-9-]{0,39}$/
const placeholders = /\{\{([a-z][a-z0-9-]*)\}\}/g

function check(condition: unknown, message: string): asserts condition {
  if (!condition) {
    throw new Error(message)
  }
}

function record(value: unknown, fields: string[]): asserts value is Record<string, unknown> {
  check(value && typeof value === 'object' && !Array.isArray(value), '清单需要 JSON 对象')
  for (const key of Object.keys(value)) {
    check(fields.includes(key), '不支持的字段「' + key.slice(0, 40) + '」')
  }
}

function text(value: unknown, label: string, limit: number, multiline = false): asserts value is string {
  check(
    typeof value === 'string' && value.trim() && value.length <= limit &&
      // oxlint-disable-next-line no-control-regex -- Untrusted manifests cannot include control characters.
      !/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f\u202a-\u202e\u2066-\u2069]/u.test(value) &&
      (multiline || !/[\t\n\r]/u.test(value)),
    label + ' 应为 1–' + limit + ' 个可见字符'
  )
}

function validateId(value: unknown): asserts value is string {
  check(typeof value === 'string' && identifier.test(value) && value !== 'constructor',
    '标识限 40 位小写字母、数字和短横线，以字母开头')
}

function validateVersion(value: unknown): asserts value is string {
  check(typeof value === 'string' && versionPattern.test(value), '需要形如 1.0.0 的版本号')
}

function validatePlugin(value: unknown): asserts value is Plugin {
  record(value, ['format', 'id', 'name', 'version', 'description', 'author', 'requires', 'settings',
    'commands', 'license', 'changes', 'category', 'team'])
  check(value.format === 1, '仅支持 Bot 插件格式 1')
  validateId(value.id)
  validateVersion(value.version)
  text(value.name, '名称', 40)
  text(value.description, '简介', 240)
  text(value.author, '作者', 60)
  if (value.license !== undefined) {text(value.license, '许可证', 64)}
  if (value.category !== undefined) {text(value.category, '分类', 20)}
  if (value.changes !== undefined) {text(value.changes, '更新记录', 1000, true)}
  if (value.team !== undefined) {
    check(Array.isArray(value.team) && value.team.length > 0 && value.team.length <= 8, '团队需要 1–8 位成员')
    const names = new Set<string>()
    for (const member of value.team) {
      record(member, ['name', 'instructions'])
      text(member.name, 'Bot 名称', 28)
      text(member.instructions, 'Bot 职责', 2000, true)
      check(!names.has(member.name), '请移除重名成员')
      names.add(member.name)
    }
  }
  const keys = new Set<string>()
  if (value.settings !== undefined) {
    check(Array.isArray(value.settings) && value.settings.length <= 8, '最多设置 8 个选项')
    for (const field of value.settings) {
      record(field, ['key', 'label', 'initial', 'choices'])
      validateId(field.key)
      check(!keys.has(field.key), '重复设置项 ' + field.key)
      keys.add(field.key)
      text(field.label, '设置名', 32)
      text(field.initial, '默认值', 128)
      if (field.choices !== undefined) {
        check(Array.isArray(field.choices) && field.choices.length <= 12 &&
          field.choices.includes(field.initial) && new Set(field.choices).size === field.choices.length,
        '选项须包含默认值，不重复且不超过 12 个')
        for (const choice of field.choices) {text(choice, '可选值', 128)}
      }
    }
  }
  if (value.requires !== undefined) {
    check(Array.isArray(value.requires) && value.requires.length <= 8, '最多依赖 8 个插件')
    const dependencies = new Set<string>()
    for (const requirement of value.requires) {
      record(requirement, ['id', 'minVersion'])
      validateId(requirement.id)
      validateVersion(requirement.minVersion)
      check(requirement.id !== value.id && !dependencies.has(requirement.id), '请移除重复或自身依赖')
      dependencies.add(requirement.id)
    }
  }
  check(Array.isArray(value.commands) && value.commands.length > 0 && value.commands.length <= 8,
    '每个插件需要 1–8 条指令')
  const labels = new Set<string>()
  for (const command of value.commands) {
    record(command, ['label', 'target', 'template', 'steps'])
    text(command.label, '指令名', 32)
    check(!labels.has(command.label), '重复指令名 ' + command.label)
    labels.add(command.label)
    check(command.target === 'draft' || command.target === 'work', '仅支持聊天和工作草稿')
    if (command.steps !== undefined) {
      check(Array.isArray(command.steps) && command.steps.length > 0 && command.steps.length <= 8,
        '工作流需要 1–8 个步骤')
    }
    for (const template of [command.template, ...(command.steps ?? [])]) {
      text(template, '模板', 2000, true)
      for (const [, key] of template.matchAll(placeholders)) {
        check(keys.has(key), '模板引用了未定义的设置项 ' + key)
      }
      check(!/\{\{|\}\}/.test(template.replace(placeholders, '')), '模板变量需使用 {{key}} 格式')
    }
  }
}

export function parsePlugin(json: string): Plugin {
  check(new TextEncoder().encode(json).length <= MAX_BYTES, '插件文件不能超过 64 KiB')
  let value: unknown
  try {
    value = JSON.parse(json.replace(/^\uFEFF/u, ''))
  } catch {
    throw new Error('无法读取插件文件，请检查 JSON 格式')
  }
  validatePlugin(value)
  return value
}

export function isNewer(next: string, current: string): boolean {
  const a = next.split('.').map(Number)
  const b = current.split('.').map(Number)
  for (let i = 0; i < 3; i++) {
    if (a[i] !== b[i]) {
      return a[i] > b[i]
    }
  }
  return false
}

function validateGraph(registry: Registry) {
  check(registry.length <= MAX_PLUGINS, '最多安装 64 个插件')
  const byId = new Map(registry.map((item) => [item.plugin.id, item]))
  check(byId.size === registry.length, '已安装的插件 ID 重复')
  const visiting = new Set<string>()
  const checked = new Set<string>()
  const visit = ({ plugin, enabled, scope }: Installation) => {
    check(!visiting.has(plugin.id), '循环依赖涉及 ' + plugin.id)
    if (checked.has(plugin.id)) {
      return
    }
    visiting.add(plugin.id)
    for (const { id, minVersion } of plugin.requires ?? []) {
      const dep = byId.get(id)
      check(dep && !isNewer(minVersion, dep.plugin.version),
        plugin.name + ' 需要安装 ' + id + ' ≥ ' + minVersion)
      check(!enabled || dep.enabled, plugin.name + ' 需要启用 ' + dep.plugin.name)
      check(!enabled || ((!dep.scope?.bot || dep.scope.bot === scope?.bot) &&
        (!dep.scope?.workspace || dep.scope.workspace === scope?.workspace)),
      plugin.name + ' 的启用范围超出了依赖「' + dep.plugin.name + '」的范围')
      visit(dep)
    }
    visiting.delete(plugin.id)
    checked.add(plugin.id)
  }
  registry.forEach(visit)
  return registry
}

function configure(plugin: Plugin, values: Record<string, string>): Record<string, string> {
  return Object.fromEntries((plugin.settings ?? []).map(({ key, initial, label, choices }) => {
    const value = Object.hasOwn(values, key) ? values[key] : initial
    text(value, label, 128)
    check(!choices || choices.includes(value), label + " 不在可选范围内")
    return [key, value]
  }))
}

export function install(registry: Registry, plugin: Plugin): Registry {
  validatePlugin(plugin)
  const previous = registry.find((item) => item.plugin.id === plugin.id)
  if (previous) {
    check(isNewer(plugin.version, previous.plugin.version), '已安装相同或更新的版本')
    check(plugin.author === previous.plugin.author, '新清单的作者与已安装版本不一致')
  }
  const item = { plugin, enabled: previous?.enabled ?? true, config: configure(plugin, previous?.config ?? {}) }
  return validateGraph(previous
    ? registry.map((row) => row === previous ? item : row)
    : [...registry, item])
}

export function change(registry: Registry, id: string, action: 'remove' | 'enable' | 'disable' | Record<string, string>): Registry {
  const current = registry.find((item) => item.plugin.id === id)
  check(current, '插件未安装')
  check(action === 'remove' || action === 'enable' || action === 'disable' ||
    Boolean(action && typeof action === 'object' && !Array.isArray(action)), '无效的插件操作')
  if (action === 'remove' || action === 'disable') {
    const dependent = registry.find((row) =>
      (action === 'remove' || row.enabled) && row.plugin.requires?.some((dep) => dep.id === id)
    )
    check(!dependent, '请先' + (action === 'remove' ? '卸载' : '停用') + '「' + dependent?.plugin.name + '」')
  }
  if (action === 'remove') {
    return validateGraph(registry.filter((item) => item !== current))
  }
  const next = typeof action === 'string'
    ? { ...current, enabled: action === 'enable' }
    : { ...current, config: configure(current.plugin, { ...current.config, ...action }) }
  return validateGraph(registry.map((item) => item === current ? next : item))
}

export function restore(raw: string): Registry {
  check(typeof raw === 'string' && new TextEncoder().encode(raw).length <= MAX_REGISTRY_BYTES,
    '本地插件列表超出存储限制')
  let items: unknown
  try {
    items = JSON.parse(raw)
  } catch {
    throw new Error('本地插件列表格式无效')
  }
  check(Array.isArray(items) && items.length <= MAX_PLUGINS, '无效的本地插件列表')
  return validateGraph(items.map((item) => {
    record(item, ['plugin', 'enabled', 'config'])
    validatePlugin(item.plugin)
    check(typeof item.enabled === 'boolean', '无效的插件启用状态')
    record(item.config, (item.plugin.settings ?? []).map(({ key }) => key))
    return {
      plugin: item.plugin,
      enabled: item.enabled,
      config: configure(item.plugin, item.config as Record<string, string>),
    }
  }))
}

export function shortcuts(registry: Registry): Shortcut[] {
  return registry.filter((item) => item.enabled).flatMap(({ plugin, config }) =>
    plugin.commands.map((command, index) => ({
      id: plugin.id + ':' + index,
      pluginId: plugin.id,
      label: command.label,
      target: command.target,
      text: command.template.replace(placeholders, (_, key: string) => config[key]),
    }))
  )
}
