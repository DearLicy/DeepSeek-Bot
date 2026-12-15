#!/usr/bin/env node
import { createHash } from 'node:crypto'
import { readdir, readFile, writeFile, mkdir, lstat } from 'node:fs/promises'
import { dirname, extname, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { parsePlugin } from '../apps/pages/src/plugins/registry.ts'

const scriptPath = fileURLToPath(import.meta.url)
const exampleRoot = resolve(dirname(scriptPath), '../examples/plugins')

function usage() {
  return [
    'DeepSeek Bot 插件清单工具（Node.js 24+）',
    '',
    '  node tools/plugin.mjs check <插件.json|目录>',
    '  node tools/plugin.mjs init <plugin-id> [--out <文件.json>]',
    '  node tools/plugin.mjs index <目录> [--out <索引.json>]',
  ].join('\n')
}

function fail(message) {
  throw new Error(message)
}

function parseArgs(args) {
  const positional = []
  let output
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--out') {
      if (output !== undefined || !args[i + 1] || args[i + 1].startsWith('--')) {
        fail('--out 需要且只能提供一个路径')
      }
      output = args[++i]
    } else if (args[i].startsWith('--')) {
      fail('不支持的选项 ' + args[i])
    } else {
      positional.push(args[i])
    }
  }
  return { positional, output }
}

async function listJsonFiles(input) {
  const root = resolve(input)
  const stat = await lstat(root).catch(() => undefined)
  if (!stat) fail('路径不存在 ' + input)
  if (stat.isSymbolicLink()) fail('不跟随符号链接 ' + input)
  if (stat.isFile()) {
    if (extname(root).toLowerCase() !== '.json') fail('插件文件需要使用 .json 扩展名')
    return [{ path: root, relative: root.split(sep).at(-1) }]
  }
  if (!stat.isDirectory()) fail('输入需要是 JSON 文件或目录')
  const found = []
  async function walk(directory) {
    const entries = await readdir(directory, { withFileTypes: true })
    entries.sort((a, b) => a.name.localeCompare(b.name, 'en'))
    for (const entry of entries) {
      const full = join(directory, entry.name)
      if (entry.isSymbolicLink()) fail('目录包含不支持的符号链接 ' + relative(root, full))
      if (entry.isDirectory()) {
        await walk(full)
      } else if (entry.isFile() && entry.name.toLowerCase().endsWith('.json') && entry.name !== 'index.json') {
        found.push({ path: full, relative: relative(root, full).split(sep).join('/') })
      }
    }
  }
  await walk(root)
  return found
}

async function checkPath(input) {
  const files = await listJsonFiles(input)
  if (!files.length) fail('目录中没有 JSON 插件清单')
  let invalid = 0
  for (const file of files) {
    try {
      const plugin = parsePlugin(await readFile(file.path, 'utf8'))
      process.stdout.write(`✓ ${file.relative}  ${plugin.id}@${plugin.version}  ${plugin.name}\n`)
    } catch (error) {
      invalid++
      process.stderr.write(`✗ ${file.relative}  ${error instanceof Error ? error.message : String(error)}\n`)
    }
  }
  if (invalid) fail(`${invalid}/${files.length} 个清单未通过校验`)
  process.stdout.write(`通过校验：${files.length} 个清单\n`)
}

async function initPlugin(id, output) {
  const destination = resolve(output ?? join(exampleRoot, id + '.json'))
  const plugin = {
    format: 1,
    id,
    name: '新插件',
    version: '1.0.0',
    description: '简要说明这个插件会生成什么草稿。',
    author: '你的名称',
    settings: [{ key: 'tone', label: '语气', initial: '简洁自然' }],
    commands: [{
      label: '生成草稿',
      target: 'draft',
      template: '请按{{tone}}的风格处理以下内容。\n\n',
    }],
  }
  parsePlugin(JSON.stringify(plugin))
  await mkdir(dirname(destination), { recursive: true })
  try {
    await writeFile(destination, JSON.stringify(plugin, null, 2) + '\n', { flag: 'wx' })
  } catch (error) {
    if (error?.code === 'EEXIST') fail('目标文件已存在，未覆盖 ' + destination)
    throw error
  }
  process.stdout.write(`已创建 ${destination}\n请编辑清单，再运行 check 校验。\n`)
}

async function writeIndex(input, output) {
  const root = resolve(input)
  const files = await listJsonFiles(root)
  if (!files.length) fail('目录中没有 JSON 插件清单')
  const entries = []
  const releases = new Set()
  for (const file of files) {
    const bytes = await readFile(file.path)
    const plugin = parsePlugin(bytes.toString('utf8'))
    const release = plugin.id + '@' + plugin.version
    if (releases.has(release)) fail(`重复插件版本 ${release}`)
    releases.add(release)
    entries.push({
      id: plugin.id,
      name: plugin.name,
      version: plugin.version,
      description: plugin.description,
      author: plugin.author,
      file: file.relative,
      sha256: createHash('sha256').update(bytes).digest('hex'),
      bytes: bytes.length,
    })
  }
  const index = {
    format: 1,
    generatedBy: 'deepseek-bot-plugin-cli',
    plugins: entries,
  }
  const result = JSON.stringify(index, null, 2) + '\n'
  if (output) {
    const destination = resolve(output)
    const rootPrefix = root.endsWith(sep) ? root : root + sep
    if (destination === root || destination.startsWith(rootPrefix)) {
      const relativeOutput = relative(root, destination).split(sep).join('/')
      if (files.some((file) => file.relative === relativeOutput)) {
        fail('索引输出路径会覆盖插件清单')
      }
      if (extname(destination).toLowerCase() !== '.json') fail('索引输出文件需要使用 .json 扩展名')
    }
    await mkdir(dirname(destination), { recursive: true })
    await writeFile(destination, result, 'utf8')
    process.stdout.write(`已写入索引 ${destination}（${entries.length} 个插件）\n`)
  } else {
    process.stdout.write(result)
  }
}

export async function run(args) {
  const [command, ...rest] = args
  if (!command || command === '--help' || command === '-h') {
    process.stdout.write(usage() + '\n')
    return 0
  }
  const { positional, output } = parseArgs(rest)
  if (command === 'check') {
    if (output !== undefined || positional.length !== 1) fail('用法：node tools/plugin.mjs check <插件.json|目录>')
    await checkPath(positional[0])
  } else if (command === 'init') {
    if (positional.length !== 1) fail('用法：node tools/plugin.mjs init <plugin-id> [--out <文件.json>]')
    await initPlugin(positional[0], output)
  } else if (command === 'index') {
    if (positional.length !== 1) fail('用法：node tools/plugin.mjs index <目录> [--out <索引.json>]')
    await writeIndex(positional[0], output)
  } else {
    fail('未知命令 ' + command + '\n' + usage())
  }
  return 0
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  run(process.argv.slice(2)).then((code) => { process.exitCode = code }).catch((error) => {
    process.stderr.write((error instanceof Error ? error.message : String(error)) + '\n')
    process.exitCode = 1
  })
}
