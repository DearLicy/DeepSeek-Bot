import { randomUUID } from 'node:crypto'
import { spawn } from 'node:child_process'
import { mkdir, rm, stat, writeFile } from 'node:fs/promises'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const CHANNEL = 'deepseek-bot-harness'
const START_TIMEOUT_MS = 90_000
const REQUEST_TIMEOUT_MS = 30_000
const STOP_TIMEOUT_MS = 7_000
const DEFAULT_PLUGIN_PATH = fileURLToPath(new URL('./harness-plugin.mjs', import.meta.url))

/**
 * Create a main-process owner for one embedded official dsh Web host.
 * Paths must be absolute. A host is bound to its initial workspace and key.
 */
export function createHarnessHost({ home, cwd, apiKey, nodeBin, dshBin, pluginPath } = {}) {
  for (const [name, value] of Object.entries({ home, cwd, nodeBin, dshBin })) {
    if (typeof value !== 'string' || !isAbsolute(value)) {
      throw new TypeError(`${name} must be an absolute path`)
    }
  }
  if (pluginPath !== undefined && (typeof pluginPath !== 'string' || !isAbsolute(pluginPath))) {
    throw new TypeError('pluginPath must be an absolute path')
  }
  if (typeof apiKey !== 'string' || apiKey.trim() === '') {
    throw new TypeError('apiKey must be a non-empty DeepSeek API key')
  }

  const settings = {
    home: resolve(home),
    cwd: resolve(cwd),
    apiKey,
    nodeBin: resolve(nodeBin),
    dshBin: resolve(dshBin),
    pluginPath: resolve(pluginPath ?? DEFAULT_PLUGIN_PATH),
  }
  let state = 'idle'
  let child
  let url
  let patchPath
  let startPromise
  let closePromise
  let outputTail = ''
  let stdoutLineBuffer = ''
  let readiness
  let exitCompletion
  const pending = new Map()

  const sanitized = (value) => {
    let text = String(value)
    if (settings.apiKey) text = text.split(settings.apiKey).join('[REDACTED]')
    return text.replace(/([?&]token=)[^&#\s]*/giu, '$1[REDACTED]')
  }

  const recordOutput = (value) => {
    outputTail = sanitized((outputTail + String(value)).slice(-8_000))
  }

  const failPending = (error) => {
    for (const request of pending.values()) {
      clearTimeout(request.timer)
      request.reject(error)
    }
    pending.clear()
  }

  const removePatch = async () => {
    if (patchPath === undefined) return
    const target = patchPath
    patchPath = undefined
    await rm(target, { force: true })
  }

  const exitPromiseFor = (processChild) => {
    const result = Promise.withResolvers()
    processChild.once('close', (code, signal) => result.resolve({ code, signal }))
    processChild.once('error', (error) => result.reject(error))
    return result.promise
  }

  const validateLoginUrl = (raw) => {
    let parsed
    try {
      parsed = new URL(raw)
    } catch {
      throw new Error('dsh Web returned an invalid login URL')
    }
    if (parsed.protocol !== 'http:' || parsed.hostname !== '127.0.0.1'
      || parsed.port === '' || parsed.pathname !== '/' || parsed.username !== '' || parsed.password !== ''
      || parsed.searchParams.getAll('token').length !== 1
      || parsed.searchParams.size !== 1
      || !parsed.searchParams.get('token') || parsed.hash !== '') {
      throw new Error('dsh Web did not provide the expected loopback login URL')
    }
    return parsed.href
  }

  const acceptStdout = (chunk) => {
    const text = String(chunk)
    recordOutput(text)
    stdoutLineBuffer += text
    if (stdoutLineBuffer.length > 16_384) stdoutLineBuffer = stdoutLineBuffer.slice(-16_384)
    const lines = stdoutLineBuffer.split(/\r?\n/u)
    stdoutLineBuffer = lines.pop() ?? ''
    for (const line of lines) {
      const match = /^dsh web: (https?:\/\/\S+)$/u.exec(line)
      if (match === null || readiness === undefined) continue
      try {
        readiness.resolve(validateLoginUrl(match[1]))
      } catch (error) {
        readiness.reject(error)
      }
    }
  }

  const onMessage = (message) => {
    if (message?.channel !== CHANNEL || typeof message.id !== 'string') return
    const request = pending.get(message.id)
    if (request === undefined) return
    pending.delete(message.id)
    clearTimeout(request.timer)
    if (message.error !== undefined) request.reject(new Error(sanitized(message.error.message ?? 'dsh operation failed')))
    else request.resolve(message.result === undefined ? undefined :
      JSON.parse(JSON.stringify(message.result), (_key, value) => typeof value === 'string' ? sanitized(value) : value))
  }

  const preparePatch = async () => {
    const [workdir, plugin, launcher] = await Promise.all([
      stat(settings.cwd), stat(settings.pluginPath), stat(settings.dshBin),
    ])
    if (!workdir.isDirectory()) throw new Error('cwd must be an existing directory')
    if (!plugin.isFile()) throw new Error('pluginPath must be a file')
    if (!launcher.isFile()) throw new Error('dshBin must be a file')
    await mkdir(settings.home, { recursive: true, mode: 0o700 })
    const runtimeDir = join(settings.home, 'desktop-harness')
    await mkdir(runtimeDir, { recursive: true, mode: 0o700 })
    patchPath = join(runtimeDir, `harness-${randomUUID()}.patch.yml`)
    const patch = [{ insert: [{
      id: 'deepseek-bot-desktop-harness',
      name: pathToFileURL(settings.pluginPath).href,
      config: { cwd: settings.cwd },
    }] }]
    await writeFile(patchPath, `${JSON.stringify(patch)}\n`, { mode: 0o600, flag: 'wx' })
  }

  const makeEnvironment = () => {
    const inheritedNames = [
      'PATH', 'HOME', 'USERPROFILE', 'TMP', 'TEMP', 'TMPDIR', 'SystemRoot', 'WINDIR', 'ComSpec',
      'LANG', 'LC_ALL', 'HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'NO_PROXY',
      'http_proxy', 'https_proxy', 'all_proxy', 'no_proxy',
    ]
    const env = {}
    for (const name of inheritedNames) {
      const value = process.env[name]
      if (value !== undefined) env[name] = value
    }
    const packageBin = resolve(dirname(settings.dshBin), '../../../.bin')
    const pathName = Object.keys(env).find(name => name.toLowerCase() === 'path') ?? 'PATH'
    env[pathName] = [packageBin, dirname(settings.nodeBin), env[pathName]]
      .filter(Boolean).join(process.platform === 'win32' ? ';' : ':')
    env.DSH_HOME = settings.home
    env.DSH_AGENTS_HOME = join(settings.home, '.agents')
    env.DSH_TELEMETRY_DISABLED = '1'
    env.DEEPSEEK_API_KEY = settings.apiKey
    return env
  }

  const startInternal = async () => {
    state = 'starting'
    try {
      await preparePatch()
      if (state !== 'starting') throw new Error('dsh Web host is closing')
      readiness = Promise.withResolvers()
      child = spawn(settings.nodeBin, [
        settings.dshBin,
        '--profile', 'web',
        '--patch', patchPath,
        '--host', '127.0.0.1',
        '--port', '0',
        '--no-open',
      ], {
        cwd: settings.cwd,
        env: makeEnvironment(),
        stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
        windowsHide: true,
      })
      exitCompletion = exitPromiseFor(child)
      child.stdout.setEncoding('utf8').on('data', acceptStdout)
      child.stderr.setEncoding('utf8').on('data', recordOutput)
      child.on('message', onMessage)
      child.once('close', (code, signal) => {
        const error = new Error(`dsh Web process exited (code ${String(code)}, signal ${String(signal)})`)
        if (state !== 'closing' && state !== 'closed') state = 'failed'
        readiness?.reject(error)
        failPending(error)
      })
      const timer = setTimeout(() => readiness.reject(new Error('dsh Web startup timed out')), START_TIMEOUT_MS)
      timer.unref?.()
      try {
        url = await Promise.race([readiness.promise, exitCompletion.then(() => {
          throw new Error('dsh Web process exited before becoming ready')
        })])
      } finally {
        clearTimeout(timer)
      }
      if (state === 'closing' || state === 'closed') throw new Error('dsh Web host is closing')
      state = 'running'
      return { url }
    } catch (error) {
      if (child !== undefined && child.exitCode === null && child.signalCode === null) child.kill('SIGTERM')
      if (exitCompletion !== undefined) {
        try {
          let timer
          await Promise.race([
            exitCompletion,
            new Promise(resolveExit => { timer = setTimeout(resolveExit, STOP_TIMEOUT_MS) }),
          ])
          clearTimeout(timer)
          if (child?.exitCode === null && child.signalCode === null) {
            child.kill('SIGKILL')
            await exitCompletion.catch(() => {})
          }
        }
        catch { /* process error is reported below */ }
      }
      await removePatch().catch(() => {})
      if (state !== 'closing' && state !== 'closed') state = 'failed'
      const detail = outputTail.trim()
      const suffix = detail ? `\n${sanitized(detail)}` : ''
      throw new Error(`${sanitized(error instanceof Error ? error.message : error)}${suffix}`)
    }
  }

  const request = (method, args) => {
    if (state !== 'running' || child === undefined || !child.connected) {
      return Promise.reject(new Error('dsh Web host is not running'))
    }
    const id = randomUUID()
    return new Promise((resolveResult, rejectResult) => {
      const timer = setTimeout(() => {
        pending.delete(id)
        rejectResult(new Error(`dsh ${method} request timed out`))
      }, REQUEST_TIMEOUT_MS)
      timer.unref?.()
      pending.set(id, { resolve: resolveResult, reject: rejectResult, timer })
      child.send({ channel: CHANNEL, id, method, args }, (error) => {
        if (error === null) return
        const current = pending.get(id)
        if (current === undefined) return
        pending.delete(id)
        clearTimeout(current.timer)
        rejectResult(new Error(sanitized(error.message)))
      })
    })
  }

  const host = {
    async start() {
      if (state === 'running') return { url }
      if (state === 'starting') return startPromise
      if (state === 'closing' || state === 'closed') throw new Error('dsh Web host is closed')
      if (state === 'failed') throw new Error('dsh Web host failed to start; create a new host')
      startPromise = startInternal()
      return startPromise
    },

    async run(input) {
      await host.start()
      if (input === null || typeof input !== 'object' || Array.isArray(input)) {
        throw new TypeError('run input must be an object')
      }
      if (typeof input.text !== 'string' || input.text.trim() === '') {
        throw new TypeError('text must be non-empty')
      }
      if (input.sessionId !== undefined && (typeof input.sessionId !== 'string' || input.sessionId.trim() === '')) {
        throw new TypeError('sessionId must be a non-empty string')
      }
      if (input.title !== undefined && typeof input.title !== 'string') throw new TypeError('title must be a string')
      if (input.model !== undefined && typeof input.model !== 'string'
        && (input.model === null || typeof input.model !== 'object' || Array.isArray(input.model))) {
        throw new TypeError('model must be a string or a selection object')
      }
      return request('run', input)
    },

    async status(sessionId) {
      await host.start()
      if (typeof sessionId !== 'string' || sessionId.trim() === '') throw new TypeError('sessionId must be a non-empty string')
      return request('status', { sessionId })
    },

    async stop(sessionId) {
      await host.start()
      if (typeof sessionId !== 'string' || sessionId.trim() === '') throw new TypeError('sessionId must be a non-empty string')
      return request('stop', { sessionId })
    },

    async respond(sessionId, id, answer) {
      await host.start()
      return request('respond', { sessionId, id, answer })
    },

    async schedules() {
      await host.start()
      return request('schedules', {})
    },

    async addSchedule(schedule) {
      await host.start()
      return request('addSchedule', schedule)
    },

    async removeSchedule(id) {
      await host.start()
      return request('removeSchedule', { id })
    },

    close() {
      if (closePromise !== undefined) return closePromise
      closePromise = (async () => {
        state = 'closing'
        if (child !== undefined && child.exitCode === null && child.signalCode === null) child.kill('SIGTERM')
        if (startPromise !== undefined) await startPromise.catch(() => {})
        if (child !== undefined && child.exitCode === null && child.signalCode === null) {
          if (exitCompletion !== undefined) {
            let timeout
            await Promise.race([
              exitCompletion.catch(() => {}),
              new Promise(resolveExit => { timeout = setTimeout(resolveExit, STOP_TIMEOUT_MS) }),
            ])
            clearTimeout(timeout)
            if (child.exitCode === null && child.signalCode === null) {
              child.kill('SIGKILL')
              await exitCompletion.catch(() => {})
            }
          }
        }
        failPending(new Error('dsh Web host is closed'))
        await removePatch()
        state = 'closed'
      })()
      return closePromise
    },
  }

  return host
}
