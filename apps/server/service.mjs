import { createHash, randomBytes } from 'node:crypto'
import { mkdir, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises'
import { createServer as https } from 'node:https'
import { createServer as http } from 'node:http'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'

const digest = input => createHash('sha256').update(input).digest('hex')
const random = () => randomBytes(32).toString('base64url')
const fail = (status, message) => { throw Object.assign(new Error(message), { httpStatus: status }) }

// Keep only digests on disk. A pairing voucher and every resulting grant are
// bound to the configured site and workspace. Atomic rename claims a code once.
export function deviceStore(home, origin, workspace) {
  const folder = join(home, 'devices')
  const binding = digest(JSON.stringify([origin, workspace]))
  const current = join(folder, 'pair.json')
  const file = id => join(folder, `device-${id}.json`)
  const init = () => mkdir(folder, { recursive: true, mode: 0o700 })
  async function authorized(token) {
    if (!/^[\w-]{43}$/.test(token)) return false
    try {
      const grant = JSON.parse(await readFile(file(digest(token)), 'utf8'))
      return grant.binding === binding && grant.expires > Date.now()
    } catch { return false }
  }
  return {
    authorized,
    async issue() {
      await init()
      const code = randomBytes(12).toString('base64url')
      const record = { code: digest(code), binding, expires: Date.now() + 300_000 }
      const temp = current + '.' + random()
      await writeFile(temp, JSON.stringify(record), { flag: 'wx', mode: 0o600 })
      await rename(temp, current)
      return code
    },
    async claim(code) {
      if (typeof code !== 'string' || !/^[\w-]{16}$/.test(code)) return null
      const valid = record => record.binding === binding && record.code === digest(code) && record.expires > Date.now()
      const claimed = current + '.' + random()
      try {
        if (!valid(JSON.parse(await readFile(current, 'utf8')))) return null
        await rename(current, claimed)
        if (!valid(JSON.parse(await readFile(claimed, 'utf8')))) return null
      } catch { return null }
      finally { await rm(claimed, { force: true }) }
      const token = random()
      const grant = { binding, created: Date.now(), expires: Date.now() + 30 * 86_400_000 }
      await writeFile(file(digest(token)), JSON.stringify(grant), { flag: 'wx', mode: 0o600 })
      return token
    },
    async revoke(token) { await rm(file(digest(token)), { force: true }) },
    async revokeAll() {
      await init()
      await Promise.all((await readdir(folder)).filter(name => /^device-[a-f0-9]{64}\.json$/.test(name) ||
        name === 'pair.json').map(name => rm(join(folder, name), { force: true })))
    },
  }
}

async function readJson(req) {
  if (!/^application\/json\b/i.test(req.headers['content-type'] ?? '')) fail(415, '需要 JSON 请求')
  const chunks = []
  let size = 0
  for await (const chunk of req) {
    size += chunk.byteLength
    if (size > 256 * 1024) fail(413, '内容过长')
    chunks.push(chunk)
  }
  try {
    const value = JSON.parse(Buffer.concat(chunks).toString('utf8'))
    if (value && typeof value === 'object' && !Array.isArray(value)) return value
  } catch { /* invalid JSON */ }
  fail(400, '请求格式错误')
}

async function events(res, host, devices, token, sessionId) {
  const closed = new AbortController()
  const { signal } = closed
  res.once('close', () => closed.abort())
  let last
  let heartbeat = 0
  while (!signal.aborted && await devices.authorized(token)) {
    const state = await host.status(sessionId)
    if (signal.aborted || !await devices.authorized(token)) break
    if (!res.headersSent) res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8', 'X-Accel-Buffering': 'no',
    })
    const data = JSON.stringify(state)
    if (data !== last || Date.now() - heartbeat > 15_000) {
      if (!res.write(data === last ? ': heartbeat\n\n' : `data: ${data}\n\n`)) break
      last = data
      heartbeat = Date.now()
    }
    if (state.outcome || signal.aborted) break
    await sleep(1000, undefined, { signal }).catch(() => {})
  }
  res.end()
}

function json(res, body, status = 200) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' })
  res.end(JSON.stringify(body))
}

export function createWorkService({ host, devices, origin, workspace, tls }) {
  const site = new URL(origin)
  if (site.origin !== origin || site.protocol !== 'https:') throw new Error('DSB_ORIGIN must be an HTTPS origin')
  let streams = 0
  const handle = async (req, res) => {
    res.setHeader('Cache-Control', 'no-store')
    res.setHeader('X-Content-Type-Options', 'nosniff')
    res.setHeader('Vary', 'Origin')
    if (req.headers.origin !== origin) fail(403, '站点未授权')
    res.setHeader('Access-Control-Allow-Origin', origin)
    if (req.method === 'OPTIONS') {
      res.writeHead(204, {
        'Access-Control-Allow-Headers': 'Authorization, Content-Type',
        'Access-Control-Allow-Methods': 'GET, POST, DELETE, OPTIONS',
        'Access-Control-Max-Age': '600',
      })
      return res.end()
    }
    if (req.url === '/v1/pair' && req.method === 'POST') {
      const token = await devices.claim((await readJson(req)).code)
      if (!token) fail(401, '配对码错误、已使用或过期')
      return json(res, { token, workspace })
    }
    const token = /^Bearer ([\w-]+)$/.exec(req.headers.authorization ?? '')?.[1]
    if (!token || !await devices.authorized(token)) fail(401, '设备未授权或已过期')
    if (req.url === '/v1/device' && req.method === 'DELETE') {
      await devices.revoke(token)
      return json(res, { accepted: true })
    }
    if (req.method === 'POST' && req.url === '/v1/run') {
      const { text, sessionId, model, requestId } = await readJson(req)
      if (typeof text !== 'string' || !text.trim() || text.length > 50_000) fail(400, '任务内容应为 1 至 50000 个字符')
      return json(res, await host.run({ text, sessionId, model, requestId }))
    }
    if (req.url === '/v1/schedules') {
      if (req.method === 'GET') return json(res, await host.schedules())
      if (req.method === 'POST') {
        const { sessionId, everyMinutes, text } = await readJson(req)
        return json(res, await host.addSchedule({ sessionId, everyMinutes, text }))
      }
    }
    const route = /^\/v1\/(events|status|respond|stop|schedules)\/([A-Za-z0-9_-]{1,256})$/.exec(req.url)
    if (!route) fail(404, '未知操作')
    const [, action, sessionId] = route
    switch (req.method + ' ' + action) {
      case 'GET events':
        if (streams >= 32) fail(429, '进度连接过多')
        streams++
        try { return await events(res, host, devices, token, sessionId) }
        finally { streams-- }
      case 'GET status': return json(res, await host.status(sessionId))
      case 'POST respond': {
        const { id, answer } = await readJson(req)
        return json(res, await host.respond(sessionId, id, answer))
      }
      case 'POST stop': return json(res, await host.stop(sessionId))
      case 'DELETE schedules': return json(res, await host.removeSchedule(sessionId))
      default: fail(405, '不支持此请求方法')
    }
  }
  const listener = (req, res) => {
    void handle(req, res).catch(error => {
      if (res.headersSent || res.destroyed) return res.end()
      // Do not serialize local paths, environment variables or DSH errors to remote clients.
      json(res, { error: error.httpStatus ? error.message : '工作服务请求失败，请检查会话和 DSH 运行状态' },
        error.httpStatus ?? 502)
    })
  }
  return tls ? https({ ...tls, minVersion: 'TLSv1.2' }, listener) : http(listener)
}
