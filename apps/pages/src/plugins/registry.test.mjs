import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import test from 'node:test'
import {
  change, install, isNewer, MAX_BYTES, parsePlugin, restore, shortcuts,
} from './registry.ts'

const sample = JSON.parse(await readFile(new URL('../../../../examples/plugins/weekly-review.json', import.meta.url), 'utf8'))

function plugin(overrides = {}) {
  const value = structuredClone({
    format: 1,
    id: 'test-plugin',
    name: '测试插件',
    version: '1.0.0',
    description: '用于插件核心规则测试。',
    author: 'Test Author',
    settings: [{ key: 'tone', label: '语气', initial: '清晰' }],
    commands: [{ label: '处理文本', target: 'draft', template: '请用{{tone}}处理以下内容。\n\n' }],
    ...overrides,
  })
  if (!value.settings) {
    value.commands = value.commands.map((command) => ({
      ...command, template: command.template.replaceAll('{{tone}}', '清晰'),
    }))
  }
  return value
}

function registry(...plugins) {
  return plugins.reduce((items, item) => install(items, item), [])
}

test('samples satisfy runtime schema and version comparisons are numeric', () => {
  assert.equal(parsePlugin(JSON.stringify(sample)).id, 'studio-weekly-review')
  assert.equal(isNewer('1.10.0', '1.9.9'), true)
  assert.equal(isNewer('2.0.0', '2.0.0'), false)
  assert.equal(isNewer('1.0.9', '1.1.0'), false)
})

test('strict schema rejects unknown fields, bidi controls, controls and bad templates', () => {
  for (const patch of [
    { extra: true },
    { name: 'bad\u202evalue' },
    { description: 'hidden\u0000' },
    { version: '01.0.0' },
    { id: 'constructor' },
    { commands: [{ label: 'go', target: 'work', template: '{{missing}}' }] },
    { commands: [{ label: 'go', target: 'work', template: '{{tone' }] },
    { settings: [{ key: 'tone', label: 'a', initial: 'x' }, { key: 'tone', label: 'b', initial: 'y' }] },
    { commands: [{ label: 'go', target: 'draft', template: 'x' }, { label: 'go', target: 'work', template: 'y' }] },
  ]) {
    assert.throws(() => parsePlugin(JSON.stringify(plugin(patch))))
  }
  assert.throws(() => parsePlugin('{'))
  assert.throws(() => parsePlugin(' '.repeat(MAX_BYTES + 1)))
  assert.equal(parsePlugin('\uFEFF' + JSON.stringify(plugin())).id, 'test-plugin')
})

test('limits command count, dependency count, nested fields and identity formats', () => {
  assert.throws(() => parsePlugin(JSON.stringify(plugin({ commands: [] }))))
  assert.throws(() => parsePlugin(JSON.stringify(plugin({ commands: Array.from({ length: 9 }, (_, i) =>
    ({ label: 'x' + i, target: 'draft', template: 'x' })) }))))
  assert.throws(() => parsePlugin(JSON.stringify(plugin({
    requires: [{ id: 'test-plugin', minVersion: '1.0.0' }],
  }))))
  assert.throws(() => parsePlugin(JSON.stringify(plugin({
    settings: [{ key: 'x', label: 'x', initial: 'y', secret: 'z' }],
  }))))
  assert.throws(() => parsePlugin(JSON.stringify(plugin({
    requires: [{ id: 'bad_id', minVersion: '1.0.0' }],
  }))))
})

test('install resolves dependencies and preserves config and enabled state on update', () => {
  const dep = plugin({ id: 'dep', name: '依赖', settings: undefined })
  const consumer = plugin({
    id: 'consumer', requires: [{ id: 'dep', minVersion: '1.0.0' }],
  })
  let items = registry(dep, consumer)
  items = change(items, 'consumer', 'disable')
  items = change(items, 'consumer', { tone: '沉稳' })
  const updated = plugin({ id: 'consumer', version: '1.1.0', requires: [{ id: 'dep', minVersion: '1.0.0' }], settings: [
    { key: 'tone', label: '风格', initial: '默认' },
    { key: 'new-setting', label: '新选项', initial: '保守' },
  ] })
  items = install(items, updated)
  const installed = items.find((item) => item.plugin.id === 'consumer')
  assert.equal(installed.enabled, false)
  assert.deepEqual(installed.config, { tone: '沉稳', 'new-setting': '保守' })
  assert.throws(() => install(items, plugin({ id: 'consumer', version: '1.1.0' })), /相同或更新/)
  assert.throws(() => install(items, plugin({ id: 'consumer', version: '1.2.0', author: 'Other' })), /作者/)
})

test('failed dependency updates leave input unchanged and reject dependent breakage', () => {
  const base = plugin({ id: 'base', name: '基础', version: '2.0.0', settings: undefined })
  const child = plugin({ id: 'child', requires: [{ id: 'base', minVersion: '2.0.0' }] })
  const items = registry(base, child)
  assert.throws(() => install(items, plugin({
    id: 'base', name: '基础', version: '1.9.0', settings: undefined,
  })), /相同或更新/)
  const next = plugin({ id: 'base', name: '基础', version: '2.1.0', settings: undefined })
  assert.equal(install(items, next).find((item) => item.plugin.id === 'base').plugin.version, '2.1.0')
  assert.equal(items[0].plugin.version, '2.0.0')
  assert.throws(() => install(items, plugin({
    id: 'child', version: '1.1.0', requires: [{ id: 'missing', minVersion: '1.0.0' }],
  })), /需要安装/)
})

test('disable and remove protect direct enabled dependents while allowing safe removal', () => {
  const dep = plugin({ id: 'dep', name: '依赖', settings: undefined })
  const child = plugin({ id: 'child', requires: [{ id: 'dep', minVersion: '1.0.0' }] })
  const items = registry(dep, child)
  assert.throws(() => change(items, 'dep', 'disable'), /先停用/)
  assert.throws(() => change(items, 'dep', 'remove'), /先卸载/)
  const childDisabled = change(items, 'child', 'disable')
  assert.throws(() => change(childDisabled, 'dep', 'remove'), /先卸载/)
  assert.deepEqual(change(childDisabled, 'child', 'remove').map((row) => row.plugin.id), ['dep'])
})

test('restore rejects malformed state, duplicates, invalid dependencies and unknown config', () => {
  const valid = registry(plugin())
  assert.throws(() => restore('{'))
  assert.throws(() => restore(' '.repeat(4 * 1024 * 1024 + 1)), /存储限制/)
  assert.throws(() => restore(JSON.stringify([{ ...valid[0], config: { tone: 'ok', extra: 'bad' } }])))
  assert.throws(() => restore(JSON.stringify([...valid, valid[0]])), /重复/)
  assert.throws(() => restore(JSON.stringify([{ ...valid[0], enabled: 0 }])))
  const unresolved = [{ plugin: plugin({ requires: [{ id: 'missing', minVersion: '1.0.0' }] }), enabled: true, config: { tone: '清晰' } }]
  assert.throws(() => restore(JSON.stringify(unresolved)), /需要安装/)
  const cycleA = plugin({ id: 'cycle-a', requires: [{ id: 'cycle-b', minVersion: '1.0.0' }] })
  const cycleB = plugin({ id: 'cycle-b', requires: [{ id: 'cycle-a', minVersion: '1.0.0' }] })
  const circular = [
    { plugin: cycleA, enabled: true, config: { tone: '清晰' } },
    { plugin: cycleB, enabled: true, config: { tone: '清晰' } },
  ]
  assert.throws(() => restore(JSON.stringify(circular)), /循环依赖/)
})

test('shortcut output substitutes current config and excludes disabled plugins', () => {
  const first = registry(plugin())
  const configured = change(first, 'test-plugin', { tone: '严谨、简短' })
  const result = shortcuts(configured)
  assert.equal(result.length, 1)
  assert.deepEqual(result[0], {
    id: 'test-plugin:0',
    pluginId: 'test-plugin',
    label: '处理文本',
    target: 'draft',
    text: '请用严谨、简短处理以下内容。\n\n',
  })
  assert.deepEqual(shortcuts(change(configured, 'test-plugin', 'disable')), [])
})

test('public state actions reject unsupported runtime values', () => {
  const items = registry(plugin())
  assert.throws(() => change(items, 'test-plugin', 'destroy'), /无效/)
  assert.throws(() => change(items, 'test-plugin', []), /无效/)
})
