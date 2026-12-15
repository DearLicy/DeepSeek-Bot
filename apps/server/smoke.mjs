// Executed in Actions inside the actual image without network or an API key.
// Schedules exercises the full host → CLI → Web profile → plugin IPC path.
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { createHarnessHost } from '../desktop/harness.mjs'
const host = createHarnessHost({
  home: process.env.DSB_HOME, cwd: process.env.DSB_WORKSPACE, apiKey: 'ci-placeholder',
  nodeBin: process.execPath,
  dshBin: join(import.meta.dirname, 'node_modules/@deepseek-ai/dsh/lib/bin.js'),
})
try {
  const { url } = await host.start()
  assert.equal(new URL(url).hostname, '127.0.0.1')
  assert.deepEqual(await host.schedules(), [])
  console.log('DSH web and schedule IPC are ready')
} finally {
  await host.close()
}
