#!/usr/bin/env node
// 只处理声明式插件，不装载清单里的脚本，也不接触应用的用户数据。
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { lstat, mkdir, mkdtemp, readFile, readdir, rename, rm, watch, writeFile } from 'node:fs/promises'
import { basename, dirname, extname, join, relative, resolve, sep } from 'node:path'
import { pathToFileURL } from 'node:url'
import { holdsCredential } from '../shared/redact.ts'
import {
  catalog, install, isBuiltin, isNewer, MAX_BYTES, MAX_INDEX_BYTES, MAX_REGISTRY_BYTES,
  parseIndex, parsePlugin, permissionsFor, restore, shortcuts, supportsPlatform,
} from '../packages/plugin-sdk/index.ts'

const help = [
  'DeepSeek Bot 声明式插件工具（Node.js 24 及以上）',
  '',
  '  node tools/plugin.mjs init <标识> --out <文件.json>',
  '  node tools/plugin.mjs dev <插件.json> [--once]',
  '  node tools/plugin.mjs check <插件.json|目录>',
  '  node tools/plugin.mjs test <插件.json|目录>',
  '  node tools/plugin.mjs index <目录> [--out <索引.json>]',
  '  node tools/plugin.mjs pack <插件.json> --out <文件.json>',
  '  node tools/plugin.mjs install <插件.json> --out <开发用注册表.json>',
  '  node tools/plugin.mjs publish <插件.json> --out <本地插件源目录>',
  '  node tools/plugin.mjs build <目录> --out <静态发布目录>',
  '  node tools/plugin.mjs review <本地插件源目录> [--base <基线提交完整哈希>]',
].join('\n')

function fail(message) {
  throw new Error(message)
}

function parseArgs(args) {
  if (args[0] === 'plugin') args = args.slice(1)
  const [command, input, ...rest] = args
  if (!command || command === '--help' || command === '-h') return {}
  if (!input || input.startsWith('--')) fail(help)
  const options = { command, input }
  const files = ['init', 'pack', 'install', 'index']
  const writes = [...files, 'publish', 'build']
  while (rest.length) {
    const key = rest.shift()
    if (key === '--once' && command === 'dev' && !options.once) {
      options.once = true
      continue
    }
    const value = rest.shift()
    if (!value || value.startsWith('--')) fail(help)
    if (key === '--out' && writes.includes(command) && !options.output) {
      options.output = resolve(value)
      if (files.includes(command) && extname(value).toLowerCase() !== '.json') fail('输出文件需要使用 .json 扩展名')
    } else if (key === '--base' && command === 'review' && !options.base) {
      if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(value)) fail('请提供完整的 Git 提交哈希')
      options.base = value
    } else fail(help)
  }
  if (writes.includes(command) && command !== 'index' && !options.output) fail(help)
  return options
}

const stringData = value => JSON.stringify(value, null, 2) + '\n'
const releaseId = plugin => plugin.id + '@' + plugin.version
const releasePath = plugin => 'releases/' + plugin.id + '-' + plugin.version + '.json'
const compareFiles = (a, b) => a.file < b.file ? -1 : a.file > b.file ? 1 : 0
const label = value => holdsCredential(String(value)) ? '已省略敏感内容' : String(value).replace(/[\p{Cc}\p{Cf}]/gu, '').slice(0, 240)
const permissionNames = {
  draft: '聊天草稿', work: '工作草稿', workflow: '工作流', theme: '主题', team: '团队', card: '卡片', trigger: '触发器',
}

function message(error) {
  if (error?.code === 'EEXIST') return '目标文件已存在，未覆盖'
  if (error?.code === 'ENOENT') return '找不到文件或目录'
  if (error?.code === 'EXDEV') return '原子替换需要输出目录和项目临时目录位于同一文件系统'
  if (error?.code) return '读写文件失败（' + label(error.code) + '）'
  if (error instanceof SyntaxError) return 'JSON 格式无效'
  if (error instanceof Error && error.message === help) return help
  return label(error?.message ?? '处理清单失败')
}

async function stat(path) {
  return lstat(path).catch(error => {
    if (error.code !== 'ENOENT') throw error
    return undefined
  })
}

// 拒绝目录中的链接以及命令行指定路径上的链接，避免向工作目录外的其他文件写入。
async function checkPath(path) {
  const full = resolve(path)
  let current = full
  let result
  for (;;) {
    const info = await stat(current)
    if (info?.isSymbolicLink()) fail('不跟随符号链接')
    if (current === full) result = info
    const parent = dirname(current)
    if (parent === current) return result
    current = parent
  }
}

async function listFiles(input) {
  const root = resolve(input)
  const info = await checkPath(root)
  if (!info) fail('路径不存在')
  if (info.isFile()) {
    if (extname(root).toLowerCase() !== '.json') fail('插件文件需要使用 .json 扩展名')
    return [{ path: root, file: basename(root) }]
  }
  if (!info.isDirectory()) fail('请提供 JSON 文件或目录')
  const files = []
  async function walk(dir, depth) {
    if (depth > 32) fail('插件目录超过 32 层')
    for (const item of await readdir(dir, { withFileTypes: true })) {
      const path = join(dir, item.name)
      if (item.isSymbolicLink()) fail('目录中含有符号链接')
      if (item.isDirectory()) await walk(path, depth + 1)
      else if (item.name !== 'index.json' && item.name.toLowerCase().endsWith('.json')) {
        if (!item.isFile()) fail('插件清单必须是普通文件')
        files.push({ path, file: relative(root, path).split(sep).join('/') })
        if (files.length > 500) fail('每个目录最多收录 500 个版本')
      }
    }
  }
  await walk(root, 0)
  if (!files.length) fail('目录中没有 JSON 插件清单')
  return files.sort(compareFiles)
}

async function bytesOf(path, limit) {
  const info = await checkPath(path)
  if (!info?.isFile()) fail('请指定普通文件')
  if (info.size > limit) fail('文件超过大小限制')
  const bytes = await readFile(path)
  if (bytes.length > limit) fail('文件超过大小限制')
  return bytes
}

function decode(bytes) {
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes)
  } catch {
    fail('文件需要使用有效的 UTF-8 编码')
  }
}

function external(bytes) {
  const plugin = parsePlugin(decode(bytes))
  if (isBuiltin(plugin.id)) fail('该标识已为内置插件保留 ' + plugin.id)
  return plugin
}

async function readManifest(path) {
  if (extname(path).toLowerCase() !== '.json') fail('请指定单个 JSON 清单文件')
  const bytes = await bytesOf(path, MAX_BYTES)
  return { bytes, plugin: external(bytes) }
}

async function load(input, report = false) {
  const files = await listFiles(input)
  const entries = []
  for (const { file, path } of files) {
    try {
      const { plugin, bytes } = await readManifest(path)
      entries.push({ file, path, plugin, bytes })
      if (report) console.log('✓ ' + label(file) + '  ' + releaseId(plugin))
    } catch (error) {
      console.error('✗ ' + label(file) + '  ' + message(error))
    }
  }
  if (files.length !== entries.length) fail((files.length - entries.length) + '/' + files.length + ' 个清单未通过校验')
  if (report) console.log('通过校验的清单共 ' + entries.length + ' 个')
  return entries
}

function verify(entries, report = false) {
  const latest = new Map(catalog.map(plugin => [plugin.id, plugin]))
  const releases = new Set()
  for (const { plugin } of entries) {
    const id = releaseId(plugin)
    if (releases.has(id)) fail('重复插件版本 ' + id)
    releases.add(id)
    const existing = latest.get(plugin.id)
    if (existing && existing.author !== plugin.author) fail('同一标识的作者必须一致 ' + plugin.id)
    if (!existing || isNewer(plugin.version, existing.version)) latest.set(plugin.id, plugin)
  }
  // 按插件单独构造最小注册表，避免把无关插件的显式冲突误判为发布冲突。
  for (const { plugin } of entries) {
    let registry = []
    const visiting = new Set()
    function add(item) {
      if (visiting.has(item.id)) fail('循环依赖 ' + item.id)
      if (registry.some(row => row.plugin.id === item.id)) return
      visiting.add(item.id)
      for (const requirement of item.requires ?? []) {
        const dep = latest.get(requirement.id)
        if (!dep) fail('缺少依赖 ' + requirement.id)
        if (['desktop', 'server', 'pages'].some(platform => supportsPlatform(item, platform) && !supportsPlatform(dep, platform))) {
          fail(item.id + ' 声明的平台超出依赖 ' + requirement.id + ' 的支持范围')
        }
        add(dep)
      }
      registry = install(registry, item)
      visiting.delete(item.id)
    }
    add(plugin)
    const verified = restore(JSON.stringify(registry))
    const commands = shortcuts(verified).filter(command => command.pluginId === plugin.id)
    if (commands.length !== plugin.commands.length || commands.some(command => !command.text.trim())) fail('草稿预览不完整 ' + plugin.id)
    if (report) console.log('✓ ' + releaseId(plugin) + ' · ' + commands.length + ' 条指令')
  }
}

function indexData(entries) {
  const plugins = [...entries].sort(compareFiles).map(({ file, plugin, bytes }) => ({
    id: plugin.id, name: plugin.name, version: plugin.version, description: plugin.description,
    author: plugin.author, file, sha256: createHash('sha256').update(bytes).digest('hex'), bytes: bytes.length,
  }))
  const json = stringData({ format: 1, generatedBy: 'deepseek-bot-plugin-cli', plugins })
  parseIndex(json)
  return json
}

async function createFile(path, bytes, mode = 0o644) {
  await checkPath(path)
  await mkdir(dirname(path), { recursive: true })
  await writeFile(path, bytes, { flag: 'wx', mode })
}

// 开发注册表和索引在落盘前复核旧内容，避免覆盖并发变更或无关文件。
async function replaceFile(path, data, previous, mode = 0o644) {
  if (!previous) return createFile(path, data, mode)
  const base = resolve('.tmp')
  await checkPath(base)
  await mkdir(base, { recursive: true })
  const temp = await mkdtemp(join(base, 'dsb-plugin-'))
  try {
    const file = join(temp, 'data')
    await writeFile(file, data, { flag: 'wx', mode })
    const current = await bytesOf(path, previous.length)
    if (!current.equals(previous)) fail('目标已变化，请重新读取后再试')
    await rename(file, path)
  } finally {
    await rm(temp, { recursive: true, force: true })
  }
}

async function initPlugin(id, output) {
  const plugin = {
    format: 2, id, name: '新插件', version: '1.0.0',
    description: '按设定的语气整理输入并生成可编辑的草稿。', author: '你的名称',
    permissions: ['draft'], platforms: ['desktop', 'server', 'pages'],
    settings: [{ key: 'tone', label: '语气', initial: '简洁自然' }],
    commands: [{ label: '生成草稿', target: 'draft', template: '请按{{tone}}的风格处理以下内容。\n\n' }],
  }
  const bytes = Buffer.from(stringData(plugin))
  external(bytes)
  await createFile(output, bytes)
  console.log('已创建 ' + id + '，请编辑名称、作者和说明，再运行 check 校验。')
}

async function writeIndex(input, output) {
  const entries = await load(input)
  verify(entries)
  const json = indexData(entries)
  if (!output) return process.stdout.write(json)
  if (entries.some(item => item.path === output)) fail('索引输出路径会覆盖插件清单')
  const previous = await checkPath(output) ? await bytesOf(output, MAX_INDEX_BYTES) : undefined
  if (previous) {
    const next = new Map(parseIndex(json).map(entry => [entry.file, entry]))
    for (const original of parseIndex(decode(previous))) {
      const current = next.get(original.file)
      if (!current || current.sha256 !== original.sha256) fail('更新索引时不能删除或改写已发布版本')
    }
  }
  await replaceFile(output, json, previous)
  console.log('已写入索引，共 ' + entries.length + ' 个版本')
}

async function installInProfile(input, output) {
  if (output === resolve(input)) fail('注册表不可覆盖清单')
  const { plugin } = await readManifest(input)
  const previous = await checkPath(output) ? await bytesOf(output, MAX_REGISTRY_BYTES) : undefined
  const registry = previous ? restore(decode(previous)) : []
  const result = stringData(install(registry, plugin))
  restore(result)
  await replaceFile(output, result, previous, 0o600)
  console.log('已将 ' + releaseId(plugin) + ' 写入开发注册表')
}

async function preview(input, once) {
  async function show() {
    const { plugin } = await readManifest(input)
    const commands = shortcuts([{ plugin, enabled: true,
      config: Object.fromEntries((plugin.settings ?? []).map(s => [s.key, s.initial])) }])
    process.stdout.write(stringData(commands))
  }
  if (once) return show()
  const reload = () => show().catch(error => console.error(message(error)))
  await reload()
  const dir = dirname(resolve(input))
  await checkPath(dir)
  for await (const { filename } of watch(dir)) {
    if (!filename || resolve(dir, filename) === resolve(input)) await reload()
  }
}

// 仅将原始清单字节写入发布目录。重新格式化会改变 SHA-256 并破坏已发布版本。
async function publish(entries, root, build) {
  const index = join(root, 'index.json')
  const info = await checkPath(root)
  if (info && !info.isDirectory()) fail('输出需要是目录')
  const names = info ? await readdir(root) : []
  if (build && names.length) fail('静态构建需要空目录')
  const previous = await checkPath(index) ? await bytesOf(index, MAX_INDEX_BYTES) : undefined
  const existing = previous ? await validateDirectory(root, previous) : []
  if (!previous && names.includes('releases') && (await listFilesIfPresent(join(root, 'releases')))) {
    fail('发布目录缺少原索引，请先核对已有发布文件')
  }
  const pending = entries.map(({ plugin, bytes }) => ({ file: releasePath(plugin), plugin, bytes }))
  const combined = [...existing, ...pending]
  verify(combined)
  for (const { plugin } of pending) assertNewer(plugin, existing)
  const data = indexData(combined)
  const created = []
  try {
    for (const item of pending) {
      const path = join(root, item.file)
      await createFile(path, item.bytes)
      created.push(path)
    }
    await replaceFile(index, data, previous)
  } catch (error) {
    for (const path of created) await rm(path, { force: true })
    throw error
  }
  console.log('已写入本地目录，新增 ' + entries.length + ' 个版本')
}

async function listFilesIfPresent(path) {
  if (!(await checkPath(path))?.isDirectory()) fail('发布文件夹无效')
  return (await readdir(path)).length > 0
}

function assertNewer(plugin, history) {
  for (const old of history) {
    if (plugin.id === old.plugin.id && !isNewer(plugin.version, old.plugin.version)) {
      fail('新增版本必须高于已发布版本 ' + releaseId(old.plugin))
    }
  }
}

async function validateDirectory(root, indexBytes) {
  const entries = await load(root)
  for (const item of entries) {
    if (item.file !== releasePath(item.plugin)) fail('发布路径必须按标识和版本命名 ' + releaseId(item.plugin))
  }
  for (const item of await readdir(join(root, 'releases'), { withFileTypes: true })) {
    if (!item.isFile() || !item.name.endsWith('.json') || item.name === 'index.json') fail('发布目录仅接受声明式 JSON 清单')
  }
  verify(entries)
  if (!indexBytes.equals(Buffer.from(indexData(entries)))) fail('目录索引与发布清单的原始内容不一致，请重新生成索引')
  return entries
}

function reviewHistory(base, entries) {
  // 基线取自工作流提供的提交哈希，拒绝分支名、命令行参数和路径表达式。
  let tree
  try {
    const prefix = execFileSync('git', ['rev-parse', '--show-prefix'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
    if (prefix.trim()) fail('请从仓库根目录比较基线')
    tree = execFileSync('git', ['--no-replace-objects', 'ls-tree', '-r', '-z', base + '^{commit}', '--', 'marketplace/releases/'],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 1024 * 1024 })
  } catch {
    fail('无法读取基线提交，请先检出基线历史')
  }
  const current = new Map(entries.map(item => ['marketplace/' + item.file, item]))
  const history = []
  for (const line of tree.split('\0')) {
    if (!line) continue
    const [metadata, file] = line.split('\t')
    const [mode, kind, hash] = metadata.split(' ')
    const item = current.get(file)
    if (mode !== '100644' || kind !== 'blob' || !item) fail('不允许删除或移动已发布版本')
    const algorithm = hash.length === 64 ? 'sha256' : 'sha1'
    const actual = createHash(algorithm).update('blob ' + item.bytes.length + '\0').update(item.bytes).digest('hex')
    if (actual !== hash) fail('不允许修改已发布版本 ' + releaseId(item.plugin))
    history.push(item)
    current.delete(file)
  }
  for (const { plugin } of current.values()) assertNewer(plugin, history)
  return new Set(current.values())
}

async function build(input, output) {
  const index = join(resolve(input), 'index.json')
  const source = await checkPath(index)
    ? await validateDirectory(resolve(input), await bytesOf(index, MAX_INDEX_BYTES))
    : await load(input)
  return publish(source, output, true)
}

async function review(input, base) {
  const root = resolve(input)
  if (base && root !== resolve('marketplace')) fail('比较基线时请在项目根目录指定 marketplace')
  const entries = await validateDirectory(root, await bytesOf(join(root, 'index.json'), MAX_INDEX_BYTES))
  const changed = base ? reviewHistory(base, entries) : new Set(entries)
  const hashes = new Map(parseIndex(indexData(entries)).map(entry => [entry.file, entry.sha256]))
  for (const { plugin, file } of changed) {
    const permissions = permissionsFor(plugin).map(permission => permissionNames[permission]).join('、')
    console.log(releaseId(plugin) + '  权限 ' + permissions + '  SHA-256 ' + hashes.get(file))
  }
  console.log('已核对 ' + entries.length + ' 个版本' + (base ? '，新增 ' + changed.size + ' 个' : ''))
}

export async function run(args) {
  const { command, input, output, base, once } = parseArgs(args)
  switch (command) {
    case undefined: console.log(help); break
    case 'check': await load(input, true); break
    case 'init': await initPlugin(input, output); break
    case 'index': await writeIndex(input, output); break
    case 'dev': await preview(input, once); break
    case 'test': verify(await load(input), true); break
    case 'pack': await createFile(output, (await readManifest(input)).bytes); break
    case 'build': await build(input, output); break
    case 'install': await installInProfile(input, output); break
    case 'publish': await publish([await readManifest(input)], output, false); break
    case 'review': await review(input, base); break
    default: fail(help)
  }
  return 0
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  run(process.argv.slice(2)).catch(error => {
    console.error(message(error))
    process.exitCode = 1
  })
}
