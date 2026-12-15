import { randomUUID } from 'node:crypto'

const CHANNEL = 'deepseek-bot-harness'
const textOf = (value, name, max = 256) => {
  if (typeof value !== 'string' || !value.trim() || value.length > max) throw new TypeError(`Invalid ${name}`)
  return value
}

function normalizeModel(model) {
  if (model === undefined) return undefined
  if (typeof model === 'string') return { provider: 'deepseek-official', model: textOf(model, 'model') }
  return {
    provider: textOf(model?.provider, 'provider'), model: textOf(model?.model, 'model'),
    ...(model?.reasoningEffort ? { reasoningEffort: textOf(model.reasoningEffort, 'reasoningEffort', 40) } : {}),
  }
}

// Only project user-visible fields. Raw Session events include prompt headers,
// private adapter state, tool arguments, and other data that must stay in DSH.
function project(record, sessionId, ctx, timeline) {
  const { type, data, seq } = record.event
  let text
  switch (type) {
    case 'turn/start':
      timeline.events = []
      delete timeline.outcome
      delete timeline.output
      text = '开始工作'
      break
    case 'step/start': text = `模型调用 · ${data.step}`; break
    case 'tool/call': text = String(data.name); break
    case 'tool/result': text = data.message?.isError ? '工具执行失败' : '工具执行完成'; break
    case 'assistant/message': {
      const message = data.message?.content?.filter(part => part.type === 'text').map(part => part.text).join('\n')
      if (message) timeline.output = message.slice(0, 100_000)
      return
    }
    case 'deliverables/presented':
      text = data.files.map(file => file.path).join(', ')
      break
    case 'workspace/changes': {
      const summary = ctx.get('workspaceChanges')?.summary(sessionId, seq)
      if (!summary) return
      text = `${summary.total} 个文件 +${summary.added} −${summary.deleted} · ${summary.files.slice(0, 10).map(item => item.display).join(', ')}`
      break
    }
    case 'turn/end':
      timeline.outcome = data.reason.kind === 'completed' ? 'completed' :
        data.reason.kind === 'aborted' ? 'cancelled' : 'failed'
      text = data.reason.error?.message || data.reason.kind
      break
    default: return
  }
  timeline.events.push({ seq, kind: type, text: String(text).slice(0, 1024) })
  if (timeline.events.length > 80) timeline.events.shift()
}

// First follow frame is a consistent history window. Keep one bounded, passive
// subscription per observed Session. Re-open from DSH on eviction or restart.
function watchHistory(ctx, timelineBySession, sessionId) {
  const existing = timelineBySession.get(sessionId)
  if (existing) {
    existing.timer.refresh()
    return existing
  }
  const controller = new AbortController()
  const signal = controller.signal
  const ready = Promise.withResolvers()
  const timeline = {
    events: [], ready: ready.promise,
    dispose() {
      controller.abort()
      clearTimeout(timeline.timer)
      if (timelineBySession.get(sessionId) === timeline) timelineBySession.delete(sessionId)
    },
    timer: setTimeout(() => timeline.dispose(), 60_000).unref(),
  }
  timelineBySession.set(sessionId, timeline)
  void (async () => {
    try {
      const frames = ctx.sessionController.follow({
        address: { kind: 'session', sessionId }, maxMessages: 24, turnWindow: { minTurns: 1, minMessages: 1 },
      }, signal)
      for await (const frame of frames) {
        if (frame.type === 'snapshot') {
          for (const record of frame.records) project(record, sessionId, ctx, timeline)
          timeline.cursor = frame.cursor
          ready.resolve()
        } else if (frame.type === 'event' && frame.event.seq > timeline.cursor) {
          project(frame, sessionId, ctx, timeline)
          timeline.cursor = frame.event.seq
        }
      }
    } catch (error) {
      ready.reject(error)
    } finally {
      ready.reject(new Error('DSH history ended'))
      timeline.dispose()
    }
  })()
  return timeline
}

function answerQuestions(questions, answer) {
  if (questions.length === 1 && questions[0].intent?.kind === 'approval') {
    const { id, intent } = questions[0]
    if (!['allow', 'deny'].includes(answer)) throw new Error('Choose allow or deny')
    return { answers: [{ id, selected: [answer === 'allow' ? intent.approve : intent.reject] }] }
  }
  const lines = questions.length === 1 ? [answer] : answer.split(/\r?\n/u)
  if (lines.length !== questions.length) throw new Error('请每行回答一个问题')
  return { answers: questions.map(({ id, options, intent }, index) => {
    const reply = textOf(lines[index], 'answer', 8192).trim()
    if (options?.some(option => option.label === reply)) return { id, selected: [reply] }
    if (intent) throw new Error('请选择所列选项')
    return { id, selected: [], custom: reply }
  }) }
}

// Only Bot-initiated turns use these answerers. Leave native Sessions and
// unknown interactions to the normal DSH waterfall, never grant implicitly.
function interactions(ctx, owned, pending) {
  const cleanups = []
  for (const event of ['approval/request', 'user-questions/request']) {
    cleanups.push(ctx.on(event, (request, next) => {
      const sessionId = request.agent?.session?.id
      if (!owned(sessionId) || request.signal?.aborted) return next()
      const questions = request.questions
      const approval = !questions || questions[0]?.intent?.kind === 'approval'
      const id = randomUUID()
      const text = questions ? questions.map(item => [
        item.question, item.detail,
        !approval && item.options?.map(option => option.label).join(' / '),
      ].filter(Boolean).join('\n')).join('\n\n') :
        [request.toolName, request.displayReason?.zh ?? request.reason ?? request.displayReason?.en].filter(Boolean).join('\n')
      const result = Promise.withResolvers()
      const cancel = () => result.reject(new Error('Interaction cancelled'))
      request.signal?.addEventListener('abort', cancel, { once: true })
      pending.set(id, {
        sessionId, request: { id, kind: approval ? 'approval' : 'question', text }, cancel,
        answer(value) {
          if (approval && !['allow', 'deny'].includes(value)) throw new Error('Choose allow or deny')
          result.resolve(questions ? answerQuestions(questions, value) : value === 'allow' ? 'allowed-once' : 'rejected')
          pending.delete(id)
        },
      })
      return result.promise.finally(() => {
        request.signal?.removeEventListener('abort', cancel)
        pending.delete(id)
      })
    }, { prepend: true }))
  }
  return () => {
    for (const remove of cleanups) remove()
    for (const ask of pending.values()) ask.cancel()
  }
}

function scheduleInfo(entry) {
  return {
    id: entry.id, sessionId: entry.target.sessionId, text: entry.prompt,
    everyMinutes: entry.everySeconds / 60, nextAt: entry.scheduledAt,
  }
}

export async function attachHarnessPlugin(ctx, config, ipc = process) {
  if (typeof ipc.send !== 'function' || typeof ipc.on !== 'function') throw new Error('DSH IPC required')
  const workspace = await ctx.workspaceRegistry.create(textOf(config?.cwd, 'workspace', 32_768))
  const pending = new Map()
  const timelines = new Map()
  const managed = new Set()
  const belongs = sessionId => workspace.sessionIds.includes(sessionId)
  const requireSession = (value) => {
    const id = textOf(value, 'sessionId')
    if (!belongs(id)) throw new Error('Session outside selected workspace')
    return id
  }
  const cleanup = interactions(ctx, id => managed.has(id) && belongs(id), pending)
  const disposeChildren = ['subagent/start', 'subagent/end'].map(kind => ctx.on(kind, info => {
    const timeline = timelines.get(info.parentSessionId)
    if (timeline) {
      timeline.events.push({ seq: -(++serial), kind, text: [info.provider, info.id, info.stopReason].filter(Boolean).join(' · ') })
      if (timeline.events.length > 80) timeline.events.shift()
    }
  }))
  let serial = 0

  async function run(input) {
    const text = textOf(input.text, 'text', 50_000)
    const model = normalizeModel(input.model)
    const sessionId = input.sessionId === undefined ?
      (await ctx.sessionController.create({ workspaceId: workspace.id })).sessionId : requireSession(input.sessionId)
    if (input.title) await ctx.sessionController.rename({ sessionId, title: textOf(input.title, 'title', 120) })
    if (model) await ctx.sessionController.selectModel({ sessionId, ...model })
    const requestId = input.requestId === undefined ? randomUUID() : textOf(input.requestId, 'requestId')
    managed.add(sessionId)
    await watchHistory(ctx, timelines, sessionId).ready
    await ctx.sessionController.prompt({
      requestId, sessionId, mode: 'queue', content: [{ type: 'text', text }],
    }, AbortSignal.timeout(25_000))
    return { sessionId, requestId }
  }

  async function status(input) {
    const sessionId = requireSession(input.sessionId)
    const timeline = watchHistory(ctx, timelines, sessionId)
    await timeline.ready
    const snapshot = await ctx.sessionController.state({ sessionId }, AbortSignal.timeout(10_000))
    const requests = [...pending.values()].filter(row => row.sessionId === sessionId).map(row => row.request)
    const pendingInput = [...new Set([...snapshot.pendingInput, ...requests.map(row => row.kind)])]
    const queued = snapshot.queue?.length ?? 0
    const settled = !snapshot.running && !pendingInput.length && !queued && timeline.cursor >= snapshot.cursor
    return {
      active: snapshot.active, running: snapshot.running, queued, pendingInput, requests,
      cursor: timeline.cursor, events: timeline.events,
      ...(settled && timeline.outcome ? { outcome: timeline.outcome, output: timeline.output } : {}),
    }
  }

  function respond(input) {
    const task = pending.get(input.id)
    if (!task || task.sessionId !== requireSession(input.sessionId)) throw new Error('Interaction expired')
    task.answer(textOf(input.answer, 'answer', 8192))
    return { accepted: true }
  }

  async function schedule(action, args) {
    const scheduler = ctx.get('schedule')
    if (!scheduler) throw new Error('请先在 DSH 中启用 Schedule 插件')
    if (action === 'addSchedule') {
      const sessionId = requireSession(args.sessionId)
      const prompt = textOf(args.text, 'schedule prompt', 50_000).trim()
      const every = args.everyMinutes
      if (!Number.isSafeInteger(every) || every < 1 || every > 525_600) throw new Error('Invalid schedule interval')
      const item = await scheduler.create({
        title: prompt.slice(0, 80), prompt, timing: { kind: 'every', every_seconds: every * 60 },
        target: { kind: 'session', sessionId },
      })
      managed.add(sessionId)
      return scheduleInfo(item)
    }
    const entries = (await scheduler.catalog()).filter(item =>
      item.kind === 'every' && item.target.kind === 'session' && belongs(item.target.sessionId))
    if (action === 'schedules') return entries.map(scheduleInfo)
    const entry = entries.find(item => item.id === args.id)
    if (!entry) throw new Error('No such schedule in workspace')
    const result = await scheduler.edit({ action: 'delete', id: entry.id, expectedUpdatedAt: entry.updatedAt ?? null })
    if (!result.deleted) throw new Error('Schedule changed. Refresh and retry.')
    return { accepted: true }
  }

  async function dispatch(method, args) {
    switch (method) {
      case 'run': return run(args)
      case 'status': return status(args)
      case 'respond': return respond(args)
      case 'stop': return ctx.sessionController.cancel({ sessionId: requireSession(args.sessionId) })
      case 'schedules':
      case 'addSchedule':
      case 'removeSchedule': return schedule(method, args)
      default: throw new Error('Unknown DSH operation')
    }
  }
  const receive = message => {
    if (message?.channel !== CHANNEL || typeof message.id !== 'string') return
    const reply = data => {
      if (ipc.connected !== false) ipc.send({ channel: CHANNEL, id: message.id, ...data })
    }
    void dispatch(message.method, message.args).then(
      result => reply({ result }),
      error => reply({ error: { message: error instanceof Error ? error.message : 'DSH operation failed' } }),
    )
  }
  ipc.on('message', receive)
  const dispose = () => {
    ipc.off('message', receive)
    cleanup()
    for (const remove of disposeChildren) remove()
    for (const timeline of timelines.values()) timeline.dispose()
  }
  ctx.effect(() => dispose, 'DeepSeek Bot work service')
  return dispose
}

export const inject = ['sessionController', 'workspaceRegistry']
export async function apply(ctx, config) {
  await attachHarnessPlugin(ctx, config)
}
