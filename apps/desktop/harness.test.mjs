import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import { createHarnessHost } from './harness.mjs'
import { attachHarnessPlugin } from './harness-plugin.mjs'

const repoRoot = fileURLToPath(new URL('../../', import.meta.url))
const pluginPath = fileURLToPath(new URL('./harness-plugin.mjs', import.meta.url))

async function makeFixture(t) {
  await mkdir(join(repoRoot, '.tmp'), { recursive: true })
  const root = await mkdtemp(join(repoRoot, '.tmp', 'harness-test-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const home = join(root, 'home')
  const cwd = join(root, 'workspace')
  await Promise.all([mkdir(home), mkdir(cwd)])
  const dshBin = join(root, 'fake-dsh.mjs')
  await writeFile(dshBin, `
if (!process.env.DEEPSEEK_API_KEY || !process.env.DSH_HOME || !process.env.DSH_AGENTS_HOME) process.exit(21)
const args = process.argv.slice(2)
if (args[0] !== '--profile' || args[1] !== 'web' || !args.includes('--no-open') || !args.includes('0')) process.exit(22)
process.stdout.write('dsh web: http://127.0.0.1:43127/?token=fake-private-token\\n')
process.on('message', message => {
  if (message?.channel !== 'deepseek-bot-harness') return
  const result = message.method === 'run'
    ? { sessionId: 'session-fixture', requestId: 'request-fixture' }
    : message.method === 'status'
      ? { running: true, active: true, pendingInput: ['approval'], queued: 2, cursor: 9 }
      : message.method === 'stop' ? { accepted: true } : undefined
  process.send({ channel: message.channel, id: message.id, result })
})
process.on('SIGTERM', () => process.exit(0))
`)
  return { root, home, cwd, dshBin }
}

test('host starts official Web privately, submits tasks, reads state, cancels, and closes cleanly', async (t) => {
  const fixture = await makeFixture(t)
  const host = createHarnessHost({
    ...fixture,
    nodeBin: process.execPath,
    pluginPath,
    apiKey: 'unit-test-secret',
  })

  const [first, second] = await Promise.all([host.start(), host.start()])
  assert.deepEqual(first, second)
  assert.equal(new URL(first.url).hostname, '127.0.0.1')
  assert.equal(new URL(first.url).searchParams.get('token'), 'fake-private-token')

  assert.deepEqual(await host.run({ text: 'Run the workspace checks', title: 'Checks' }), {
    sessionId: 'session-fixture', requestId: 'request-fixture',
  })
  assert.deepEqual(await host.status('session-fixture'), {
    running: true, active: true, pendingInput: ['approval'], queued: 2, cursor: 9,
  })
  assert.deepEqual(await host.stop('session-fixture'), { accepted: true })

  const runtimeFiles = await readdir(join(fixture.home, 'desktop-harness'))
  assert.equal(runtimeFiles.length, 1)
  assert.match(runtimeFiles[0], /^harness-.*\.patch\.yml$/u)
  const patch = await readFile(join(fixture.home, 'desktop-harness', runtimeFiles[0]), 'utf8')
  assert.match(patch, /harness-plugin\.mjs/u)
  assert.doesNotMatch(patch, /unit-test-secret/u)

  await Promise.all([host.close(), host.close()])
  assert.equal(await readdir(join(fixture.home, 'desktop-harness')).then(files => files.length), 0)
  await assert.rejects(host.start(), /closed/u)
})

test('host validates absolute paths and requires the official key', async () => {
  assert.throws(() => createHarnessHost({ home: '.', cwd: '/tmp', apiKey: 'x', nodeBin: '/usr/bin/node', dshBin: '/tmp/dsh' }), /home must be an absolute/u)
  assert.throws(() => createHarnessHost({ home: '/tmp', cwd: '/tmp', apiKey: '', nodeBin: '/usr/bin/node', dshBin: '/tmp/dsh' }), /apiKey/u)
})

test('startup failures redact the key and partial token text from captured diagnostics', async (t) => {
  const fixture = await makeFixture(t)
  await writeFile(fixture.dshBin, `
process.stderr.write(process.env.DEEPSEEK_API_KEY.slice(0, 10))
process.stdout.write('diagnostic ?token=')
setTimeout(() => {
  process.stderr.write(process.env.DEEPSEEK_API_KEY.slice(10))
  process.stdout.write('partial-token-secret')
  process.exit(23)
}, 20)
`)
  const host = createHarnessHost({
    ...fixture,
    nodeBin: process.execPath,
    pluginPath,
    apiKey: 'unit-test-secret',
  })
  await assert.rejects(host.start(), (error) => {
    assert.doesNotMatch(error.message, /unit-test-secret|partial-token-secret/u)
    assert.match(error.message, /\[REDACTED\]/u)
    return true
  })
  await host.close()
})

test('plugin uses official workspace and session operations for task lifecycle', async () => {
  const ipc = new EventEmitter()
  const sent = []
  ipc.send = (message) => { sent.push(message); ipc.emit('response', message) }
  const calls = []
  const workspace = {
    id: 'workspace-fixture',
    sessionIds: ['session-fixture'],
  }
  const hooks = new Map()
  const ready = Promise.withResolvers()
  const clock = []
  const ctx = {
    on: (name, fn) => { hooks.set(name, fn); return () => hooks.delete(name) },
    get: name => name === 'schedule' ? {
      create: async input => {
        const item = { ...input, id:'test-timer', kind:'every', everySeconds: input.timing.every_seconds, scheduledAt:'2030-01-01T00:00:00Z' }
        clock.push(item)
        return item
      },
      catalog: async () => clock,
      edit: async input => ({ deleted: input.id === clock.pop().id && input.action === 'delete' }),
    } : undefined,

    workspaceRegistry: { create: async path => { calls.push(['workspace.create', path]); return workspace } },
    sessionController: {
      create: async request => { calls.push(['session.create', request]); return { sessionId: 'session-fixture' } },
      async *follow(request, signal) {
        assert.equal(request.address.sessionId, 'session-fixture')
        yield { type: 'snapshot', cursor: 41, records: [] }
        await ready.promise
        yield { type: 'event', event: { type: 'assistant/message', seq:42, data:{message:{content:[{ type:'text', text:'工作完成' },{type:'reasoning',text:'private'}]}} } }
        yield { type: 'event', event: { type:'turn/end', seq:43, data:{reason:{kind:'completed'}} } }
        await new Promise(resolve => signal.addEventListener('abort', resolve, {once:true}))
      },
      rename: async request => { calls.push(['session.rename', request]) },
      selectModel: async request => { calls.push(['session.selectModel', request]); return { selected: request } },
      prompt: async (request) => { calls.push(['session.prompt', request]); return { accepted: true } },
      state: async request => {
        calls.push(['session.state', request])
        return { running: true, active: false, pendingInput: ['question'], queue: [{}, {}], cursor: 41 }
      },
      cancel: async request => { calls.push(['session.cancel', request]); return { accepted: true } },
    },
    effect: () => {},
  }
  const dispose = await attachHarnessPlugin(ctx, { cwd: '/selected/workspace' }, ipc)
  assert.deepEqual(calls[0], ['workspace.create', '/selected/workspace'])

  const call = (id, method, args) => new Promise((resolveResult) => {
    ipc.once('response', message => resolveResult(message))
    ipc.emit('message', { channel: 'deepseek-bot-harness', id, method, args })
  })

  const run = await call('ipc-run', 'run', {
    text: 'Inspect this project', title: 'Project inspection', model: 'deepseek-v4-flash',
  })
  assert.equal(run.result.sessionId, 'session-fixture')
  assert.ok(run.result.requestId)
  assert.deepEqual(calls.find(([name]) => name === 'session.create')[1], { workspaceId: 'workspace-fixture' })
  assert.deepEqual(calls.find(([name]) => name === 'session.selectModel')[1], {
    sessionId: 'session-fixture', provider: 'deepseek-official', model: 'deepseek-v4-flash',
  })
  assert.deepEqual(calls.find(([name]) => name === 'session.prompt')[1], {
    requestId: run.result.requestId,
    sessionId: 'session-fixture',
    mode: 'queue',
    content: [{ type: 'text', text: 'Inspect this project' }],
  })

  assert.deepEqual((await call('ipc-state', 'status', { sessionId: 'session-fixture' })).result, {
    running: true, active: false, pendingInput: ['question'], queued: 2, cursor: 41, events: [], requests: [],
  })
  assert.deepEqual((await call('ipc-stop', 'stop', { sessionId: 'session-fixture' })).result, { accepted: true })
  assert.deepEqual(calls.find(([name]) => name === 'session.cancel')[1], { sessionId: 'session-fixture' })

  const reused = await call('ipc-reuse', 'run', { sessionId: 'session-fixture', text: 'Continue' })
  assert.equal(reused.result.sessionId, 'session-fixture')
  const sessionId = 'session-fixture'
  const request = {agent: {session:{id:sessionId}}, toolName:'edit', reason:'修改测试文件'}
  const approval = hooks.get('approval/request')(request)
  const card = (await call('status', 'status', {sessionId})).result.requests[0]
  assert.equal(card.kind, 'approval')
  assert.match(card.text, /修改测试文件/)
  assert.ok((await call('bad', 'respond', {sessionId, id:card.id, answer:'yes'})).error)
  assert.ok((await call('good', 'respond', {sessionId, id:card.id, answer:'allow'})).result.accepted)
  assert.equal(await approval, 'allowed-once')
  assert.ok((await call('again', 'respond', {sessionId, id:card.id, answer:'allow'})).error)
  const question = hooks.get('user-questions/request')({agent:request.agent,questions:[{id:'choice',question:'分支？'}]})
  const q = (await call('status', 'status', {sessionId})).result.requests[0]
  await call('question', 'respond', {sessionId, id:q.id, answer:'main'})
  assert.deepEqual(await question, {answers:[{id:'choice',selected:[],custom:'main'}]})
  for (const method of ['status', 'stop', 'run', 'addSchedule']) {
    assert.match((await call('bad', method, {sessionId:'foreign', text:'bad'})).error.message, /outside/)
  }
  const schedule = (await call('s', 'addSchedule', {sessionId, everyMinutes:5, text:'refresh'})).result
  assert.deepEqual((await call('s', 'schedules', {})).result, [schedule])
  assert.equal(schedule.everyMinutes, 5)
  assert.ok((await call('s', 'removeSchedule', {id:schedule.id})).result.accepted)
  assert.deepEqual(clock, [])
  ctx.sessionController.state = async () => ({active:true, running:false, pendingInput:[], queue:[], cursor:43})
  ready.resolve()
  await new Promise(resolve => setImmediate(resolve))
  const completed = (await call('status', 'status', {sessionId})).result
  assert.equal(completed.output, '工作完成')
  assert.equal(completed.outcome, 'completed')
  assert.equal(completed.cursor, 43)

  dispose()
  const sentCount = sent.length
  ipc.emit('message', { channel: 'deepseek-bot-harness', id: 'after-dispose', method: 'stop', args: {} })
  await new Promise(resolveResult => setImmediate(resolveResult))
  assert.equal(sent.length, sentCount)
})
