import assert from 'node:assert/strict'
import { mkdtemp, mkdir, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { execFileSync, spawnSync } from 'node:child_process'
import test from 'node:test'
import { createHash } from 'node:crypto'

const root = resolve('.')
const cli = resolve('tools/plugin.mjs')
const weekly = resolve('examples/plugins/weekly-review.json')
const weeklyUpdate = resolve('examples/plugins/weekly-review-1.1.json')
const handover = resolve('examples/plugins/handover.json')
const example = await readFile(weekly, 'utf8')

function isolatedEnv(cwd) {
  return {
    ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_'))),
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: join(cwd, '.empty-gitconfig'),
    GIT_CEILING_DIRECTORIES: dirname(cwd),
  }
}

function execute(args, cwd = root) {
  const result = spawnSync(process.execPath, [cli, ...args], {
    cwd, encoding: 'utf8', timeout: 25_000, env: isolatedEnv(cwd),
  })
  if (result.error) throw result.error
  return result
}

function success(args, cwd = root) {
  const result = execute(args, cwd)
  assert.equal(result.status, 0, result.stderr)
  return result.stdout
}

function failure(args, pattern, cwd = root) {
  const result = execute(args, cwd)
  assert.equal(result.status, 1, result.stdout)
  assert.match(result.stderr, pattern)
}

async function sandbox(t) {
  const base = resolve('.tmp')
  await mkdir(base, { recursive: true })
  const directory = await mkdtemp(join(base, 'plugin-cli-test-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  return directory
}

test('创建格式 2 清单需要明确输出位置，已有文件保持原样', async (t) => {
  const directory = await sandbox(t)
  const output = join(directory, 'new-plugin.json')
  failure(['init', 'new-plugin'], /--out/, directory)
  assert.deepEqual(await readdir(directory), [])
  let result = execute(['init', 'new-plugin', '--out', output])
  assert.equal(result.status, 0, result.stderr)
  const plugin = JSON.parse(await readFile(output, 'utf8'))
  assert.equal(plugin.id, 'new-plugin')
  assert.equal(plugin.format, 2)
  assert.match(plugin.commands[0].template, /\{\{tone\}\}/)
  result = execute(['check', output])
  assert.equal(result.status, 0, result.stderr)
  result = execute(['init', 'new-plugin', '--out', output])
  assert.equal(result.status, 1)
  assert.match(result.stderr, /未覆盖/)
  failure(['init', '../escape', '--out', join(directory, 'bad.json')], /标识/)
  failure(['init', 'bot-notes', '--out', join(directory, 'reserved.json')], /保留/)
  assert.deepEqual(await readdir(directory), ['new-plugin.json'])
})

test('批量检查列出有误的清单，并拒绝非标准版本号', async (t) => {
  const directory = await sandbox(t)
  await writeFile(join(directory, 'one.json'), example)
  await writeFile(join(directory, 'broken.json'), '{"format":1}')
  const result = execute(['check', directory])
  assert.equal(result.status, 1)
  assert.match(result.stderr, /broken.json/)
  assert.match(result.stdout, /one.json/)
  assert.match(result.stderr, /未通过校验/)
  await writeFile(join(directory, 'broken.json'), example.replace('"version": "1.0.0"', '"version": "01.0.0"'))
  const invalid = execute(['check', join(directory, 'broken.json')])
  assert.equal(invalid.status, 1)
})

test('索引按文件名排序，使用原始字节摘要，拒绝重复版本和覆盖输入文件', async (t) => {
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
  assert.equal(success(['index', plugins]), await readFile(indexPath, 'utf8'))
  assert.equal(execute(['check', plugins]).status, 0)
  assert.equal(execute(['index', plugins, '--out', join(plugins, 'a.json')]).status, 1)
  await writeFile(join(plugins, 'a.json'), example + '\n')
  failure(['index', plugins, '--out', indexPath], /不能删除或改写/)
})

test('读取清单和写入子目录均不跟随符号链接', async (t) => {
  const directory = await sandbox(t)
  const target = join(directory, 'real.json')
  const link = join(directory, 'link.json')
  await writeFile(target, example)
  await symlink(target, link)
  const result = execute(['check', link])
  assert.equal(result.status, 1)
  assert.match(result.stderr, /符号链接/)
  const parent = join(directory, 'parent')
  await symlink(directory, parent, 'dir')
  failure(['pack', target, '--out', join(parent, 'copy.json')], /符号链接/)
  assert.equal((await readdir(directory)).includes('copy.json'), false)
})

test('校验依赖图并安装到独立开发注册表，拒绝重复安装和损坏的原始数据', async (t) => {
  const dir = await sandbox(t)
  const input = join(dir, 'example.json')
  const profile = join(dir, 'profile.json')
  await writeFile(input, example)
  assert.equal(execute(['plugin', 'test', input]).status, 0)
  assert.equal(execute(['install', input, '--out', profile]).status, 0)
  const original = await readFile(profile, 'utf8')
  assert.equal(JSON.parse(original)[0].plugin.version, '1.0.0')
  assert.equal(execute(['install', input, '--out', profile]).status, 1)
  assert.equal(await readFile(profile, 'utf8'), original)
  success(['install', weeklyUpdate, '--out', profile])
  const [updated] = JSON.parse(await readFile(profile, 'utf8'))
  assert.equal(updated.plugin.version, '1.1.0')
  assert.equal(updated.previous.plugin.version, '1.0.0')
  await writeFile(profile, '{')
  assert.equal(execute(['install', input, '--out', profile]).status, 1)
  assert.equal(await readFile(profile, 'utf8'), '{')
  await writeFile(input, JSON.stringify({
    ...JSON.parse(example), requires: [{ id: 'missing', minVersion: '1.0.0' }],
  }))
  assert.equal(execute(['test', input]).status, 1)
})

test('交接示例使用表单默认值预览工作流，不执行触发器', async (t) => {
  const dir = await sandbox(t)
  const [shortcut] = JSON.parse(success(['dev', handover, '--once'], dir))
  assert.equal(shortcut.pluginId, 'studio-handover')
  assert.equal(shortcut.target, 'draft')
  assert.match(shortcut.text, /为项目成员整理本周工作的交接清单/)
  assert.match(shortcut.text, /\n1\. 列出已完成/)
  assert.match(shortcut.text, /\n3\. 按优先级/)
  assert.doesNotMatch(shortcut.text, /\{\{/)
  assert.deepEqual(await readdir(dir), [])
})

test('依赖必须满足声明的平台、版本和冲突约束，独立的互斥插件可同时收录', async (t) => {
  const dir = await sandbox(t)
  const dep = JSON.parse(await readFile(handover, 'utf8'))
  const plugin = JSON.parse(example)
  const requirement = { id: dep.id, minVersion: '1.0.0' }
  const save = (name, body) => writeFile(join(dir, name + '.json'), JSON.stringify(body))
  await save('plugin', { ...plugin, requires: [requirement] })
  await save('dep', { ...dep, platforms: ['desktop'] })
  failure(['test', dir], /平台/)
  const leaf = { ...dep, id: 'studio-leaf', platforms: ['desktop'], commands: [{ ...dep.commands[0], slash: 'leaf' }] }
  await save('leaf', leaf)
  await save('dep', { ...dep, requires: [{ id: leaf.id, minVersion: '1.0.0' }] })
  failure(['test', dir], /平台超出依赖 studio-leaf/)
  await rm(join(dir, 'leaf.json'))
  await save('dep', { ...dep, version: '0.9.0' })
  failure(['test', dir], /需要安装/)
  await save('dep', { ...dep, requires: [{ id: plugin.id, minVersion: '1.0.0' }] })
  failure(['test', dir], /循环依赖/)
  await save('dep', { ...dep, conflicts: [plugin.id] })
  failure(['test', dir], /冲突/)
  await save('plugin', plugin)
  success(['test', dir])
})

test('拒绝损坏的编码、超限文件、脚本、权限缺漏和凭据', async (t) => {
  const dir = await sandbox(t)
  const file = join(dir, 'invalid.json')
  await writeFile(file, Buffer.from([0xc3, 0x28]))
  failure(['check', file], /UTF-8/)
  await writeFile(file, Buffer.alloc(64 * 1024 + 1, 32))
  failure(['check', file], /大小限制/)

  const plugin = JSON.parse(await readFile(handover, 'utf8'))
  for (const change of [{ run: 'node entry.mjs' }, { permissions: ['draft'] }]) {
    await writeFile(file, JSON.stringify({ ...plugin, ...change }))
    failure(['publish', file, '--out', join(dir, 'marketplace')], /字段|权限/)
  }
  const placeholder = 'sk-' + 'x'.repeat(24)
  await writeFile(file, JSON.stringify({ ...plugin, description: placeholder }))
  const rejected = execute(['check', file])
  assert.equal(rejected.status, 1)
  assert.equal((rejected.stdout + rejected.stderr).includes(placeholder), false)
  assert.deepEqual(await readdir(dir), ['invalid.json'])
})

test('独立发布保留原始字节，拒绝低版本、重复版本和更改作者', async (t) => {
  const dir = await sandbox(t)
  const releases = join(dir, 'marketplace')
  const pack = join(dir, 'package.json')
  success(['pack', weekly, '--out', pack])
  assert.equal(await readFile(pack, 'utf8'), example)
  failure(['pack', weeklyUpdate, '--out', pack], /未覆盖/)
  success(['publish', pack, '--out', releases])
  success(['publish', weeklyUpdate, '--out', releases])
  const result = success(['review', releases])
  assert.match(result, /studio-weekly-review@1\.1\.0/)
  assert.match(result, /SHA-256 [a-f0-9]{64}/)
  const indexPath = join(releases, 'index.json')
  const original = await readFile(indexPath, 'utf8')
  const { plugins } = JSON.parse(original)
  assert.equal(plugins.length, 2)
  assert.equal(await readFile(join(releases, plugins[0].file), 'utf8'), example)
  failure(['publish', pack, '--out', releases], /重复插件版本/)
  const update = join(dir, 'update.json')
  await writeFile(update, JSON.stringify({ ...JSON.parse(example), version: '1.0.1' }))
  failure(['publish', update, '--out', releases], /高于已发布版本/)
  await writeFile(update, JSON.stringify({ ...JSON.parse(example), version: '1.2.0', author: '其他作者' }))
  failure(['publish', update, '--out', releases], /作者必须一致/)
  assert.equal(await readFile(indexPath, 'utf8'), original)
  assert.equal((await readdir(join(releases, 'releases'))).length, 2)
})

test('构建静态源仅输出清单和索引，拒绝覆盖目录或沿用篡改的索引', async (t) => {
  const dir = await sandbox(t)
  const published = join(dir, 'static')
  success(['build', 'marketplace', '--out', published])
  assert.deepEqual((await readdir(published)).sort(), ['index.json', 'releases'])
  success(['review', published])
  const indexPath = join(published, 'index.json')
  const original = await readFile('marketplace/index.json')
  assert.deepEqual(await readFile(indexPath), original)
  for (const { file } of JSON.parse(original.toString()).plugins) {
    assert.deepEqual(await readFile(join(published, file)), await readFile(join('marketplace', file)))
  }
  failure(['build', 'marketplace', '--out', published], /空目录/)
  await writeFile(indexPath, original.toString().replace(/"sha256": "[a-f0-9]{64}"/, '"sha256": "摘要已改动"'))
  failure(['review', published], /索引与发布清单/)
  failure(['build', published, '--out', join(dir, 'unchecked')], /索引与发布清单/)
  assert.deepEqual(await readdir(dir), ['static'])
})

test('社区提交即使重建索引，也不能改写或删除基线已发布的清单', async (t) => {
  const dir = await sandbox(t)
  const git = (...args) => execFileSync('git', [
    '-c', 'user.name=插件审核测试', '-c', 'user.email=plugins@example.invalid',
    '-c', 'commit.gpgSign=false', '-c', 'core.hooksPath=' + join(dir, 'empty-hooks'), ...args,
  ], { cwd: dir, encoding: 'utf8', env: isolatedEnv(dir) }).trim()
  git('init', '-q')
  success(['publish', weekly, '--out', 'marketplace'], dir)
  git('add', '--', 'marketplace')
  const base = git('commit-tree', git('write-tree'), '-m', '基线')
  success(['publish', weeklyUpdate, '--out', 'marketplace'], dir)
  const compare = ['review', 'marketplace', '--base', base]
  const checked = success(compare, dir)
  assert.match(checked, /新增 1 个/)
  assert.match(checked, /studio-weekly-review@1\.1\.0/)
  assert.doesNotMatch(checked, /studio-weekly-review@1\.0\.0/)
  failure(['review', 'marketplace', '--base', 'main'], /完整的 Git 提交哈希/, dir)
  failure(['review', 'marketplace', '--base', '0'.repeat(40)], /读取基线/, dir)
  const manifest = join(dir, 'marketplace/releases/studio-weekly-review-1.0.0.json')
  const rewrite = async () => writeFile(join(dir, 'marketplace/index.json'), success(['index', 'marketplace'], dir))
  await writeFile(manifest, example + '\n')
  failure(['review', 'marketplace'], /索引与发布清单/, dir)
  await rewrite()
  success(['review', 'marketplace'], dir)
  failure(compare, /修改已发布版本/, dir)
  await rm(manifest)
  await rewrite()
  failure(compare, /删除或移动已发布版本/, dir)
})
