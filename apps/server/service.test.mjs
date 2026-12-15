import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises'
import { request } from 'node:https'
import { join } from 'node:path'
import { test } from 'node:test'
import { createWorkService, deviceStore } from './service.mjs'

const origin = 'https://example.test'
async function fixture(t) {
  const parent = join(import.meta.dirname, '../../.tmp')
  await mkdir(parent, { recursive: true })
  const home = await mkdtemp(join(parent, 'server-test-'))
  t.after(() => rm(home, { recursive: true, force: true }))
  return { home, devices: deviceStore(home, origin, 'main') }
}

test('one voucher grants one device, bound to one site and one workspace', async t => {
  const { home, devices } = await fixture(t)
  const code = await devices.issue()
  const tokens = (await Promise.all([devices.claim(code), devices.claim(code)])).filter(Boolean)
  assert.equal(tokens.length, 1)
  const [token] = tokens
  assert.ok(await devices.authorized(token))
  assert.ok(!await deviceStore(home, origin, 'other').authorized(token))
  assert.ok(!await deviceStore(home, 'https://other.test', 'main').authorized(token))
  const saved = await devices.issue()
  await devices.revokeAll()
  assert.ok(!await devices.authorized(token))
  assert.equal(await devices.claim(saved), null)
})

test('HTTPS service pairs, streams DSH progress, answers, schedules and revokes', async t => {
  const { home, devices } = await fixture(t)
  const certfile = join(home, 'cert.pem')
  const keyfile = join(home, 'key.pem')
  execFileSync('openssl', [
    'req', '-newkey', 'rsa:2048', '-x509', '-nodes', '-subj', '/CN=localhost',
    '-addext', 'subjectAltName=IP:127.0.0.1', '-days', '1', '-keyout', keyfile, '-out', certfile,
  ], { stdio: 'pipe' })
  const cert = await readFile(certfile)
  const tls = { cert, key: await readFile(keyfile) }
  let count = 0
  const calls = []
  const host = {
    run: input => { calls.push(input.text); return {sessionId:'session', requestId:'req'} },
    status: id => {
      assert.equal(id, 'session')
      count++
      return count === 1 ? {cursor:1, running:true} : {cursor:2, running:false, outcome:'completed', output:'done'}
    },
    respond: (...args) => { calls.push(args); return {accepted:true} },
    stop: id => { calls.push(id); return {accepted:true} },
    schedules: () => [],
    addSchedule: task => ({...task,id:'timer'}),
    removeSchedule: () => ({accepted:true}),
  }
  const server = createWorkService({ host, devices, origin, workspace:'main', tls })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(() => { server.closeAllConnections(); server.close() })
  let token = ''
  const call = (method, path, data, site = origin) => new Promise((resolve, reject) => {
    request({
      method, hostname: '127.0.0.1', port:server.address().port, path:'/v1/' + path, ca:cert,
      headers: { origin:site, authorization:'Bearer ' + token, 'content-type':'application/json' },
    }, res => {
      let body = ''
      res.setEncoding('utf8').on('data', chunk => { body += chunk })
      res.on('end', () => resolve({
        status: res.statusCode, body:body.startsWith('{') || body.startsWith('[') ? JSON.parse(body) : body,
        allowed:res.headers['access-control-allow-origin'],
      }))
    }).on('error', reject).end(JSON.stringify(data))
  })
  assert.equal((await call('OPTIONS','run')).allowed, origin)
  assert.equal((await call('GET','status/session')).status,401)
  const code = await devices.issue()
  assert.equal((await call('POST','pair',{code}, 'https://wrong.test')).status,403)
  const paired = await call('POST','pair',{code})
  assert.equal(paired.body.workspace,'main')
  token = paired.body.token
  assert.equal((await call('POST','pair',{code})).status,401)
  assert.equal((await call('POST','run',{text:''})).status,400)
  assert.equal((await call('POST','run',{text:'project'})).body.sessionId,'session')
  assert.equal((await call('GET','status/session?token=other')).status,404)
  const events = await call('GET','events/session')
  assert.deepEqual(events.body.trim().split('\n\n').map(line => JSON.parse(line.slice(6)).cursor), [1,2])
  assert.equal((await call('GET','status/session')).body.output,'done')
  assert.ok((await call('POST','respond/session',{id:'id',answer:'deny'})).body.accepted)
  assert.ok((await call('POST','stop/session')).body.accepted)
  assert.deepEqual(calls, ['project', ['session','id','deny'], 'session'])
  assert.deepEqual((await call('GET','schedules')).body, [])
  assert.equal((await call('POST','schedules',{sessionId:'session',text:'review',everyMinutes:15})).body.id, 'timer')
  assert.ok((await call('DELETE','schedules/timer')).body.accepted)
  assert.ok((await call('DELETE','device')).body.accepted)
  assert.equal((await call('GET','status/session')).status,401)
})
