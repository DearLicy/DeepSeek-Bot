import assert from 'node:assert/strict'
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { spawnSync } from 'node:child_process'
import test from 'node:test'
import { createHash } from 'node:crypto'

const root = resolve('.')
const cli = resolve('tools/plugin.mjs')
const example = await readFile('examples/plugins/weekly-review.json', 'utf8')

function execute(args) {
  return spawnSync(process.execPath, [cli, ...args], { cwd: root, encoding: 'utf8' })
}

async function sandbox(t) {
  const base = resolve('.tmp')
  await mkdir(base, { recursive: true })
  const directory = await mkdtemp(join(base, 'plugin-cli-test-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  return directory
}

test('CLI scaffolds a valid plugin without overwriting an existing file', async (t) => {
  const directory = await sandbox(t)
  const output = join(directory, 'new-plugin.json')
  let result = execute(['init', 'new-plugin', '--out', output])
  assert.equal(result.status, 0, result.stderr)
  const plugin = JSON.parse(await readFile(output, 'utf8'))
  assert.equal(plugin.id, 'new-plugin')
  assert.match(plugin.commands[0].template, /\{\{tone\}\}/)
  result = execute(['check', output])
  assert.equal(result.status, 0, result.stderr)
  result = execute(['init', 'new-plugin', '--out', output])
  assert.equal(result.status, 1)
  assert.match(result.stderr, /未覆盖/)
  assert.equal(execute(['init', '../escape']).status, 1)
})

test('CLI checks every plugin in a directory and returns failure for invalid JSON', async (t) => {
  const directory = await sandbox(t)
  await writeFile(join(directory, 'one.json'), example)
  await writeFile(join(directory, 'broken.json'), '{"format":1}')
  const result = execute(['check', directory])
  assert.equal(result.status, 1)
  assert.match(result.stderr, /broken.json/)
  assert.match(result.stderr, /未通过校验/)
  await writeFile(join(directory, 'broken.json'), example.replace('"version": "1.0.0"', '"version": "01.0.0"'))
  const invalid = execute(['check', join(directory, 'broken.json')])
  assert.equal(invalid.status, 1)
})

test('CLI writes deterministic directory index entries with source hashes', async (t) => {
  const directory = await sandbox(t)
  const plugins = join(directory, 'plugins')
  await mkdir(join(plugins, 'nested'), { recursive: true })
  await writeFile(join(plugins, 'a.json'), example)
  await writeFile(join(plugins, 'nested', 'b.json'), example.replace('"id": "studio-weekly-review"', '"id": "studio-weekly-review-copy"'))
  await writeFile(join(plugins, 'duplicate.json'), example)
  const duplicate = execute(['index', plugins, '--out', join(directory, 'duplicate-index.json')])
  assert.equal(duplicate.status, 1)
  assert.match(duplicate.stderr, /重复插件版本/)
  await rm(join(plugins, 'duplicate.json'))
  const indexPath = join(directory, 'index.json')
  const first = execute(['index', plugins, '--out', indexPath])
  assert.equal(first.status, 0, first.stderr)
  const actual = JSON.parse(await readFile(indexPath, 'utf8'))
  assert.deepEqual(actual.plugins.map((item) => item.file), ['a.json', 'nested/b.json'])
  const source = await readFile(join(plugins, 'a.json'))
  assert.equal(actual.plugins[0].sha256, createHash('sha256').update(source).digest('hex'))
  assert.equal(actual.plugins[0].bytes, source.length)
  assert.equal(execute(['check', plugins]).status, 0)
  assert.equal(execute(['index', plugins, '--out', join(plugins, 'a.json')]).status, 1)
})

test('CLI refuses symlinked inputs', async (t) => {
  const directory = await sandbox(t)
  const target = join(directory, 'real.json')
  const link = join(directory, 'link.json')
  await writeFile(target, example)
  const { symlink } = await import('node:fs/promises')
  await symlink(target, link)
  const result = execute(['check', link])
  assert.equal(result.status, 1)
  assert.match(result.stderr, /符号链接/)
})
