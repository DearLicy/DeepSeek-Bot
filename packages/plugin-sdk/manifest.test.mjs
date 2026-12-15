import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import test from 'node:test'
import Ajv2020 from 'ajv/dist/2020.js'
import {
  catalog, change, definePlugin, install, installFrom, isBuiltin, parseIndex, parsePlugin, permissionsFor,
  pin, previewCommand, readJson, restore, rollback, setScope, shortcuts, supportsPlatform,
} from './index.ts'

const read = async path => JSON.parse(await readFile(path, 'utf8'))
const schema = await read('packages/plugin-sdk/plugin.schema.json')
const validate = new Ajv2020({ strict: true }).compile(schema)
const sample = await read('examples/plugins/handover.json')
const legacy = await read('examples/plugins/weekly-review.json')
const command = sample.commands[0]
const patchCommand = patch => ({ ...sample, commands: [{ ...command, ...patch }] })
const release = (item, patch = {}) => ({ ...item, version: '1.0.1', ...patch })
const index = 'https://example.org/community/index.json'
const theme = { mode: 'system', accent: '#135aBC' }

test('两版清单和所有内置扩展都符合公开规范和运行时要求', async () => {
  const entries = parseIndex(await readFile('marketplace/index.json', 'utf8'))
  const extra = { ...sample, theme, permissions: [...sample.permissions, 'theme'],
    migrations: [{ from: 'reader', to: 'audience', values: { 旧岗位: '新岗位' } }] }
  for (const plugin of [...catalog, sample, extra, ...await Promise.all(entries.map(row => read('marketplace/' + row.file)))]) {
    assert.equal(validate(plugin), true, JSON.stringify(validate.errors))
    assert.deepEqual(parsePlugin(JSON.stringify(plugin)), plugin)
    assert.equal(supportsPlatform(plugin, 'pages'), true)
  }
  assert.deepEqual(permissionsFor(legacy), ['draft'])
  assert.deepEqual(new Set(permissionsFor(sample)), new Set(sample.permissions))
  assert.equal(supportsPlatform(definePlugin({ ...sample, platforms: ['desktop'] }), 'pages'), false)
})

test('结构规范与宿主均拒绝越界声明，旧版禁止借用新版字段', () => {
  for (const invalid of [
    { ...sample, format: 3 },
    { ...sample, format: 1 },
    { ...legacy, commands: [{ ...legacy.commands[0], slash: 'legacy' }] },
    { ...sample, permissions: undefined },
    { ...sample, permissions: ['script'] },
    { ...sample, platforms: undefined },
    { ...sample, platforms: ['pages', 'pages'] },
    { ...sample, platforms: ['mobile'] },
    { ...sample, script: '运行' },
    { ...sample, id: 'prototype' },
    { ...sample, name: '隐\u200b藏' },
    { ...sample, theme: { ...theme, css: '样式' } },
    { ...sample, theme: { ...theme, accent: '#234' } },
    { ...sample, cards: [{ ...sample.cards[0], html: '标记' }] },
    { ...sample, team: [{ name: '作者', instructions: '整理资料', model: '未授权模型' }] },
    { ...sample, triggers: [{ ...sample.triggers[0], time: '24:00' }] },
    { ...sample, triggers: [{ ...sample.triggers[0], event: 'extra' }] },
    { ...sample, triggers: [{ label: '事件', command: 0, type: 'event', event: '工作' }] },
    { ...sample, migrations: [{ from: 'old', to: 'audience', values: { constructor: '新' } }] },
    { ...sample, presets: [{ ...sample.presets[0], values: {} }] },
    patchCommand({ slash: 'new-chat' }),
    patchCommand({ target: 'shell' }),
    patchCommand({ steps: [] }),
    patchCommand({ form: [{ ...command.form[0], choices: ['重复', '重复'] }] }),
  ]) {
    const json = JSON.stringify(invalid)
    assert.equal(validate(JSON.parse(json)), false, json)
    assert.throws(() => parsePlugin(json))
  }
})

test('要求权限精确匹配，校验跨字段引用、冲突、触发器、团队和配置迁移', () => {
  for (const invalid of [
    { ...sample, permissions: ['draft', 'workflow', 'card'] },
    { ...sample, permissions: [...sample.permissions, 'team'] },
    { ...sample, permissions: ['draft', 'card', 'card', 'trigger'] },
    { ...sample, cards: [{ ...sample.cards[0], command: 1 }] },
    { ...sample, triggers: [sample.triggers[0], { ...sample.triggers[0], label: '另一条' }] },
    { ...sample, conflicts: [sample.id] },
    { ...sample, conflicts: ['base'], requires: [{ id: 'base', minVersion: '1.0.0' }] },
    { ...sample, presets: [{ ...sample.presets[0], values: { audience: '新同事' } }] },
    { ...sample, presets: [{ ...sample.presets[0], values: { area: '任意文档' } }] },
    { ...sample, migrations: [{ from: 'prev', to: 'missing' }] },
    { ...sample, migrations: [{ from: 'prev', to: 'audience' }, { from: 'prev2', to: 'audience' }] },
    { ...sample, team: Array(2).fill({ name: '读者', instructions: '检查资料' }), permissions: [...sample.permissions, 'team'] },
    { ...sample, commands: [command, { ...command, label: '重名快捷命令' }] },
    patchCommand({ template: '{{unknown}}' }),
    patchCommand({ steps: ['{{wrong.variable}}'] }),
    patchCommand({ form: [sample.settings[0]] }),
    patchCommand({ form: [{ ...command.form[0], initial: '未知范围' }] }),
  ]) assert.throws(() => definePlugin(invalid))
})

test('配置与表单按输入值展开且不递归替换，预设不写入配置', () => {
  const items = change(install([], sample), sample.id, { audience: '{{area}}' })
  const [row] = items
  const before = JSON.stringify(items)
  const preview = previewCommand(row, 0, sample.presets[0].values)
  assert.equal(preview.id, sample.id + ':0')
  assert.match(preview.text, /为\{\{area\}\}整理本次上线/)
  assert.deepEqual(preview.steps, command.steps)
  assert.ok(preview.text.endsWith('3. ' + command.steps[2]))
  assert.ok(shortcuts(items)[0].text.includes('本周工作'))
  assert.throws(() => previewCommand(row, 1))
  assert.throws(() => previewCommand(row, 0, { unknown: '多余' }))
  assert.throws(() => previewCommand(row, 0, { area: '未授权' }), /可选范围/)
  assert.equal(JSON.stringify(items), before)
})

test('限制展开后的长度，拒绝嵌套命令和常见凭据', () => {
  const item = patchCommand({ template: '{{audience}}'.repeat(140) })
  const items = install([], item)
  assert.throws(() => change(items, sample.id, { audience: '文'.repeat(128) }), /过长/)
  assert.throws(() => change(items, sample.id, { audience: '/clear ' }), /命令/)
  assert.throws(() => definePlugin(patchCommand({ template: ' \n/work 改写' })), /命令/)
  assert.throws(() => definePlugin({ ...sample, author: 'sk-' + 'x'.repeat(32) }), /密钥/)
  assert.throws(() => change(items, sample.id, { audience: 'Bearer ' + 'x'.repeat(16) }), /密钥/)
  assert.throws(() => definePlugin({ ...sample, cards: [{ title: '标题', body: 'password=' + 'x'.repeat(12) }] }), /密钥/)
})

test('拒绝重复键、访问器和非标准数组，保留正文中的引号及花括号', () => {
  const json = JSON.stringify(sample)
  assert.throws(() => parsePlugin(json.replace('"format":2', '"format":1,"\\u0066ormat":2')), /重复/)
  assert.throws(() => parsePlugin(json.replace('"command":0', '"command":7,"command":0')), /重复/)
  assert.throws(() => restore('[{"enabled":false,"enabled":true}]'), /重复/)
  assert.throws(() => readJson('{"快照":{"版本":1,"版本":2}}', '损坏'), /重复/)
  assert.throws(() => readJson('{', '扩展记录损坏'), /扩展记录损坏/)
  assert.deepEqual(readJson('{"版本":1}', '损坏'), { 版本: 1 })
  const changes = '正文列出示例 {"键":1} 和 {"键":2}。'
  assert.equal(parsePlugin(JSON.stringify({ ...sample, changes })).changes, changes)
  const withGetter = Object.defineProperty({ ...sample }, 'name', { get: () => assert.fail('执行了清单访问器') })
  assert.throws(() => definePlugin(withGetter), /字段/)
  assert.throws(() => definePlugin({ ...sample, platforms: Array(1) }), /数组/)
  assert.throws(() => definePlugin({ ...sample, platforms: Object.assign(['pages'], { extra: 1 }) }), /数组/)
})

test('保留内置标识，禁止冒用内置名称空间或改写共享清单', () => {
  const first = catalog[0]
  assert.equal(isBuiltin(first.id), true)
  assert.throws(() => { first.commands[0].label = '改写' }, TypeError)
  assert.throws(() => install([], { ...first, name: '伪装' }), /内置/)
  assert.throws(() => installFrom([], first, { index, sha256: 'f'.repeat(64) }), /内置/)
  const [row] = install([], first)
  assert.throws(() => restore(JSON.stringify([{ ...row, plugin: { ...first, version: '9.0.0' } }])), /内置/)
  assert.deepEqual(restore(JSON.stringify([row]))[0].plugin, first)
})

test('不同范围可复用快捷命令，双向冲突与停用后重新启用都经过依赖检查', () => {
  const scope = { bot: 'one', workspace: 'alpha' }
  const base = installFrom([], sample, undefined, scope)
  const other = { ...sample, id: 'another' }
  assert.throws(() => install(base, other), /快捷命令/)
  const second = installFrom(base, other, undefined, { bot: 'two' })
  assert.throws(() => setScope(second, other.id, { workspace: 'alpha' }), /快捷命令/)
  assert.equal(shortcuts(second, scope).length, 1)
  const conflict = { ...legacy, format: 2, platforms: ['server'], permissions: ['draft'], conflicts: [sample.id] }
  assert.throws(() => install(base, conflict), /冲突/)
  assert.throws(() => install(install([], conflict), sample), /冲突/)
  const parallel = installFrom(base, conflict, undefined, { workspace: 'beta' })
  const disabled = setScope(change(parallel, conflict.id, 'disable'), conflict.id, {})
  assert.throws(() => change(disabled, conflict.id, 'enable'), /冲突/)
  assert.equal(change(change(disabled, sample.id, 'remove'), conflict.id, 'enable')[0].enabled, true)
})

test('升级时重命名配置并映射旧选项，不可迁移时保持旧配置，锁定版本禁止回滚', () => {
  const source = { index, sha256: 'a'.repeat(64) }
  const scope = { bot: 'one', workspace: 'alpha' }
  const base = change(installFrom([], legacy, source, scope), legacy.id, { reader: '运营' })
  const next = release(sample, {
    id: legacy.id, author: legacy.author,
    settings: [{ ...sample.settings[0], choices: ['项目成员', '运营组'] }],
    migrations: [{ from: 'reader', to: 'audience', values: { 运营: '运营组' } }],
  })
  const nextSource = { ...source, sha256: 'b'.repeat(64) }
  const updated = installFrom(base, next, nextSource)
  assert.deepEqual(updated[0].config, { audience: '运营组' })
  const oldRule = { from: 'reader', to: 'audience' }
  assert.throws(() => installFrom(base, { ...next, migrations: [oldRule] }, nextSource), /可选范围/)
  assert.throws(() => rollback(pin(updated, next.id, true), next.id), /锁定/)
  assert.deepEqual(rollback(restore(JSON.stringify(updated)), next.id), base)
  assert.deepEqual(base[0].config, { reader: '运营' })
})

test('两种格式的设置与表单都拒绝显式凭据字段，保留词元数量和预算', () => {
  const base = { ...legacy, commands: [{ ...legacy.commands[0], template: '整理材料。' }] }
  const options = { key: 'limit', label: '上限', initial: '420' }
  const pluginWithField = field => [
    { ...base, settings: [field] },
    { ...sample, settings: [...sample.settings, field] },
    patchCommand({ form: [...command.form, field] }),
  ]
  for (const patch of [
    ...['api-key', 'password', 'token', 'client-secret', 'auth-token', 'access-key'].map(key => ({ key })),
    ...['密钥', '密码', '令牌', '请输入访问令牌（必填）', 'ＡＰＩ Ｋｅｙ', 'api_key', 'Password', 'TOKEN'].map(label => ({ label })),
  ]) {
    for (const plugin of pluginWithField({ ...options, ...patch })) {
      assert.throws(() => parsePlugin(JSON.stringify(plugin)), /密钥、密码或令牌/)
    }
  }
  for (const [key, label] of [['token-count', '词元数量'], ['token-budget', '令牌预算'], ['max-tokens', 'Token 数上限']]) {
    for (const plugin of pluginWithField({ ...options, key, label })) {
      assert.deepEqual(definePlugin(plugin), plugin)
    }
  }
})
