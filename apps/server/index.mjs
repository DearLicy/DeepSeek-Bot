import { readFile, realpath } from 'node:fs/promises'
import { basename, join, resolve } from 'node:path'
import { homedir } from 'node:os'
import { createHarnessHost } from '../desktop/harness.mjs'
import { createWorkService, deviceStore } from './service.mjs'

const env = process.env
const origin = env.DSB_ORIGIN || 'https://dearlicy.github.io'
const home = resolve(env.DSB_HOME || join(homedir(), '.deepseek-bot'))
if (!env.DSB_WORKSPACE) throw new Error('Set DSB_WORKSPACE to an existing workspace')
const cwd = await realpath(resolve(env.DSB_WORKSPACE))
const devices = deviceStore(home, origin, cwd)
switch (process.argv[2] ?? 'serve') {
  case 'pair':
    process.stdout.write(`一次性配对码（5 分钟内使用） ${await devices.issue()}\n`)
    break
  case 'revoke':
    await devices.revokeAll()
    process.stdout.write('已撤销所有设备和未使用的配对码\n')
    break
  case 'serve': {
    const address = env.DSB_ADDRESS || '127.0.0.1'
    const port = Number(env.DSB_PORT || 8443)
    const tls = env.DSB_CERT || env.DSB_KEY ? {
      cert: await readFile(env.DSB_CERT), key: await readFile(env.DSB_KEY),
    } : undefined
    if (!tls && !['127.0.0.1', '::1'].includes(address)) throw new Error('Non-loopback listeners require DSB_CERT and DSB_KEY')
    const runtime = createHarnessHost({
      home: join(home, 'harness'), cwd, nodeBin: process.execPath,
      apiKey: env.DEEPSEEK_API_KEY_FILE ? (await readFile(env.DEEPSEEK_API_KEY_FILE, 'utf8')).trim() : env.DEEPSEEK_API_KEY,
      dshBin: resolve(env.DSB_DSH_BIN || join(import.meta.dirname, 'node_modules/@deepseek-ai/dsh/lib/bin.js')),
    })
    const service = createWorkService({ host: runtime, origin, devices, workspace: basename(cwd), tls })
    const close = async () => {
      service.close()
      service.closeAllConnections()
      await runtime.close()
    }
    process.once('SIGTERM', close)
    process.once('SIGINT', close)
    try {
      await runtime.start()
      await new Promise((resolveStart, rejectStart) => {
        service.once('error', rejectStart)
        service.listen(port, address, resolveStart)
      })
      console.log(`DeepSeek Bot work service · ${tls ? 'HTTPS' : 'HTTP loopback'} · port ${port}`)
    } catch {
      await close()
      throw new Error('工作服务启动失败，请检查 DSH 安装、目录权限、证书和端口')
    }
    break
  }
  default: throw new Error('Usage: node apps/server/index.mjs [serve|pair|revoke]')
}
