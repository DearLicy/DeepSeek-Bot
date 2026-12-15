import { randomUUID } from 'node:crypto'

const CHANNEL = 'deepseek-bot-harness'

function requireText(value, name) {
  if (typeof value !== 'string' || value.trim() === '') throw new TypeError(`${name} must be non-empty`)
  return value
}

function normalizeModel(model) {
  if (model === undefined) return undefined
  if (typeof model === 'string') {
    return { provider: 'deepseek-official', model: requireText(model, 'model') }
  }
  if (model === null || typeof model !== 'object' || Array.isArray(model)) {
    throw new TypeError('model must be a string or a selection object')
  }
  const selection = {
    provider: requireText(model.provider, 'model.provider'),
    model: requireText(model.model, 'model.model'),
  }
  if (model.reasoningEffort !== undefined) {
    selection.reasoningEffort = requireText(model.reasoningEffort, 'model.reasoningEffort')
  }
  return selection
}

/**
 * Mount the dsh Web host-side bridge used only by the Electron main process.
 * This module deliberately uses official Session and Workspace controllers.
 */
export async function attachHarnessPlugin(ctx, config, ipc = process) {
  const cwd = requireText(config?.cwd, 'cwd')
  if (typeof ipc.send !== 'function' || typeof ipc.on !== 'function') {
    throw new Error('desktop harness requires an IPC process channel')
  }
  const workspace = await ctx.workspaceRegistry.create(cwd)

  const run = async (input) => {
    if (input === null || typeof input !== 'object' || Array.isArray(input)) {
      throw new TypeError('run input must be an object')
    }
    const text = requireText(input.text, 'text')
    const model = normalizeModel(input.model)
    let sessionId
    if (input.sessionId === undefined) {
      const created = await ctx.sessionController.create({ workspaceId: workspace.id })
      sessionId = String(created.sessionId)
    } else {
      sessionId = requireText(input.sessionId, 'sessionId')
      // attachSession checks the persisted Session cwd against the selected workspace.
      await workspace.attachSession(sessionId)
    }

    if (input.title !== undefined) {
      if (typeof input.title !== 'string') throw new TypeError('title must be a string')
      const title = input.title.trim()
      if (title !== '') await ctx.sessionController.rename({ sessionId, title })
    }
    if (model !== undefined) await ctx.sessionController.selectModel({ sessionId, ...model })

    const requestId = randomUUID()
    await ctx.sessionController.prompt({
      requestId,
      sessionId,
      mode: 'queue',
      content: [{ type: 'text', text }],
    }, new AbortController().signal)
    return { sessionId, requestId }
  }

  const status = async (input) => {
    const sessionId = requireText(input?.sessionId, 'sessionId')
    const snapshot = await ctx.sessionController.state(
      { sessionId }, new AbortController().signal,
    )
    return {
      running: snapshot.running === true,
      active: snapshot.active === true,
      pendingInput: Array.isArray(snapshot.pendingInput) ? [...snapshot.pendingInput] : [],
      queued: Array.isArray(snapshot.queue) ? snapshot.queue.length : 0,
      cursor: Number.isFinite(snapshot.cursor) ? snapshot.cursor : 0,
    }
  }

  const stop = async (input) => {
    const sessionId = requireText(input?.sessionId, 'sessionId')
    return ctx.sessionController.cancel({ sessionId })
  }

  const receive = (message) => {
    if (message?.channel !== CHANNEL || typeof message.id !== 'string') return
    void (async () => {
      try {
        let result
        switch (message.method) {
          case 'run': result = await run(message.args); break
          case 'status': result = await status(message.args); break
          case 'stop': result = await stop(message.args); break
          default: throw new Error('unknown desktop harness operation')
        }
        ipc.send({ channel: CHANNEL, id: message.id, result })
      } catch (error) {
        // Keep model keys, auth URLs, and full upstream error objects off the IPC response.
        ipc.send({ channel: CHANNEL, id: message.id, error: {
          message: error instanceof Error ? error.message : String(error),
        } })
      }
    })()
  }

  ipc.on('message', receive)
  const dispose = () => ipc.off('message', receive)
  if (typeof ctx.effect === 'function') ctx.effect(() => dispose(), 'desktop harness IPC bridge')
  return dispose
}

export const inject = ['sessionController', 'workspaceRegistry']

export async function apply(ctx, config) {
  if (typeof process.send !== 'function') {
    throw new Error('desktop harness plugin must run inside the Electron-owned dsh process')
  }
  await attachHarnessPlugin(ctx, config, process)
}
