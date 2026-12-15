import assert from 'node:assert/strict'
import test from 'node:test'
import { readFile } from 'node:fs/promises'
import { spawnSync } from 'node:child_process'
import { catalog } from './catalog.ts'
import { change, fetchIndex, fetchRelease, install, installFrom, normalizeIndex, parseIndex, parsePlugin,
  pin, restore, rollback, setScope, shortcuts } from './index.ts'
import { definePlugin } from './index.mjs'

const base = 'https://plugins.example.org/community/index.json'
const index = await readFile('marketplace/index.json', 'utf8')
const entries = parseIndex(index)
const versions = entries.filter(entry => entry.id === 'studio-weekly-review')
const request = async (url, options) => {
  assert.equal(options.credentials, 'omit')
  assert.equal(options.referrerPolicy, 'no-referrer')
  assert.equal(options.redirect, 'error')
  if (url === base) {
    return new Response(index)
  }
  const entry = entries.find(item => new URL(item.file, base).href === url)
  assert.ok(entry)
  return new Response(await readFile('marketplace/' + entry.file))
}

test('内置实用插件和三套团队都能生成预览', () => {
  assert.ok(catalog.filter(item => !item.team).length >= 12)
  assert.ok(catalog.filter(item => item.team).length >= 3)
  const installed = catalog.map(definePlugin).reduce(install, [])
  const commands = shortcuts(restore(JSON.stringify(installed)))
  assert.equal(commands.length, catalog.reduce((n, item) => n + item.commands.length, 0))
  assert.ok(commands.every(item => !item.text.includes('{{')))
  const input = catalog.find(item => item.id === 'bot-spreadsheet')
  assert.throws(() => change(installed, input.id, { style: 'other' }), /可选范围/)
  assert.throws(() => definePlugin({ ...input, team: [{ name: 'x', instructions: 'run', apiKey: 'forbidden' }] }))
  assert.throws(() => definePlugin({ ...input, commands: [{ label: 'a', template: 'b', target: 'draft', steps: ['{{bad}}'] }] }))
})

test('通过实际社区清单验证从索引到安装文件的完整流程', async () => {
  assert.deepEqual(await fetchIndex(base, request), entries)
  for (const entry of entries) {
    const plugin = await fetchRelease(base, entry, request)
    assert.equal(plugin.id, entry.id)
    assert.equal(plugin.version, entry.version)
  }
})

test('拒绝带凭据的地址、重定向、越界路径、超大文件和伪造元数据', async () => {
  for (const url of [base + '?key=x', base.replace('https:', 'http:'), base.replace('plugins.', 'u:p@plugins.')]) {
    assert.throws(() => normalizeIndex(url))
  }
  const first = versions[0]
  for (const file of ['../manifest.json', '//cdn.example.org/file.json', 'a/../item.json', '%2e%2e/x.json', 'file.json?text=.json', 'C:/x.json']) {
    assert.throws(() => parseIndex(JSON.stringify({ format: 1, plugins: [{ ...first, file }] })))
  }
  await assert.rejects(fetchRelease(base, first, async () => new Response('a'.repeat(first.bytes + 1))), /大小限制/)
  await assert.rejects(fetchRelease(base, { ...first, sha256: '0'.repeat(64) }, request), /SHA-256/)
  await assert.rejects(fetchRelease(base, { ...first, name: 'forged name' }, request), /信息与目录/)
  await assert.rejects(fetchRelease(base, first, async () => new Response('', { status: 302 })), /302/)
})

test('版本锁定和来源绑定保护更新，回滚恢复原始配置及范围', async () => {
  const [old, next] = await Promise.all(versions.map(entry => fetchRelease(base, entry, request)))
  const scope = { bot: 'dev', workspace: 'sample' }
  const source = { index: base, sha256: versions[0].sha256 }
  const nextSource = { index: base, sha256: versions[1].sha256 }
  let items = installFrom([], old, source, scope)
  items = change(items, old.id, { reader: 'QA' })
  assert.equal(shortcuts(items, { bot: 'dev' }).length, 0)
  assert.equal(shortcuts(items, { ...scope, bot: 'main' }).length, 0)
  assert.equal(shortcuts(items, scope).length, 1)
  assert.throws(() => installFrom(items, next, { ...nextSource, index: 'https://other.example.org/index.json' }), /来源/)
  assert.throws(() => install(items, next), /来源/)
  const pinned = pin(items, old.id, true)
  assert.throws(() => installFrom(pinned, next, nextSource), /锁定/)
  const latest = installFrom(items, next, nextSource)
  assert.equal(latest[0].config.reader, 'QA')
  const changed = change(latest, next.id, { reader: 'Release' })
  const restored = rollback(restore(JSON.stringify(changed)), next.id)
  assert.deepEqual(restored, items)
  assert.throws(() => rollback(restored, old.id), /没有/)
  const dependent = { ...next, id: 'dependent', requires: [{ id: old.id, minVersion: next.version }] }
  assert.throws(() => install(latest, dependent), /范围/)
  const paired = installFrom(latest, dependent, undefined, scope)
  assert.throws(() => rollback(paired, old.id), /需要安装/)
  assert.throws(() => setScope(paired, dependent.id, {}), /范围/)
  assert.throws(() => restore(JSON.stringify([{ ...latest[0], previous: { ...latest[0].previous, plugin: dependent } }])), /快照/)
})

test('声明式清单规范覆盖所有内置字段', async () => {
  const schema = JSON.parse(await readFile('packages/plugin-sdk/plugin.schema.json', 'utf8'))
  const version = new RegExp(schema.$defs.version.pattern)
  assert.ok(version.test('1.1.0'))
  assert.ok(!version.test('1-0-0'))
  for (const plugin of catalog) {
    assert.ok(Object.keys(plugin).every(key => Object.hasOwn(schema.properties, key)))
    assert.ok(schema.required.every(key => Object.hasOwn(plugin, key)))
    assert.deepEqual(parsePlugin(JSON.stringify(plugin)), definePlugin(plugin))
  }
})

test('MCP 标准输入输出示例完成握手、列表、调用和错误处理', () => {
  const requests = [
    { id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } },
    { method: 'notifications/initialized' },
    { id: 2, method: 'tools/list' },
    { id: 3, method: 'tools/call', params: { name: 'measure_text', arguments: { text: 'A\n好' } } },
    { id: 4, method: 'tools/call', params: { name: 'measure_text', arguments: {} } },
  ]
  const result = spawnSync(process.execPath, ['packages/plugin-sdk/examples/mcp-text.mjs'], {
    input: requests.map(request => JSON.stringify({ jsonrpc: '2.0', ...request })).join('\n') + '\n',
    timeout: 5000, encoding: 'utf8',
  })
  assert.equal(result.status, 0, result.stderr)
  const output = result.stdout.trim().split('\n').map(line => JSON.parse(line))
  assert.equal(output.length, 4)
  assert.equal(output[0].result.protocolVersion, '2025-06-18')
  assert.equal(output[1].result.tools[0].name, 'measure_text')
  assert.deepEqual(JSON.parse(output[2].result.content[0].text), { characters: 3, bytes: 5, lines: 2 })
  assert.equal(output[3].result.isError, true)
})

test('DSH 示例声明锁定引擎和 Cordis 入口，统计工具按码点、字节和行计数', async () => {
  const { parse } = await import('yaml')
  const { measure } = await import('./examples/dsh-text-tools/metrics.mjs')
  const file = path => readFile(new URL('./examples/dsh-text-tools/' + path, import.meta.url), 'utf8')
  const pkg = JSON.parse(await file('package.json'))
  assert.equal(pkg.engines.dsh, '0.3.0-rc.2')
  assert.equal(pkg.peerDependencies['@deepseek-ai/dsh-tools'], pkg.engines.dsh)
  assert.ok(pkg.files.includes(pkg.dsh.bundle.patch.slice(2)))
  const [{ insert }] = parse(await file(pkg.dsh.bundle.patch))
  assert.deepEqual(insert, [{ id: pkg.name, name: pkg.name }])
  assert.deepEqual(JSON.parse(measure('')), { characters: 0, bytes: 0, lines: 0 })
  assert.deepEqual(JSON.parse(measure('好\r\n🐋')), { characters: 4, bytes: 9, lines: 2 })
  assert.throws(() => measure(1), /字符串/)
  assert.throws(() => measure('一'.repeat(65537)), /65536/)
})

test('MCP 逐行拒绝无效请求和额外参数，后续心跳仍能响应', () => {
  const messages = [
    '{',
    'null',
    JSON.stringify({ jsonrpc: '2.0', method: 'tools/list', id: {} }),
    JSON.stringify({ jsonrpc: '2.0', method: 'tools/call', id: 2, params: { name: 'measure_text', arguments: { text: '内容', extra: true } } }),
    JSON.stringify({ jsonrpc: '2.0', method: 'unknown', id: 3 }),
    JSON.stringify({ jsonrpc: '2.0', method: 'ping', id: 'ok' }),
  ]
  const result = spawnSync(process.execPath, ['packages/plugin-sdk/examples/mcp-text.mjs'], {
    input: messages.join('\n') + '\n', timeout: 5000, encoding: 'utf8',
  })
  assert.equal(result.status, 0, result.stderr)
  const output = result.stdout.trim().split('\n').map(line => JSON.parse(line))
  assert.deepEqual(output.slice(0, 3).map(message => message.error.code), [-32700, -32600, -32600])
  assert.equal(output[3].result.isError, true)
  assert.equal(output[4].error.code, -32601)
  assert.deepEqual(output[5], { jsonrpc: '2.0', id: 'ok', result: {} })
})
