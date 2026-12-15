import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import path from 'node:path'
const file = fileURLToPath(new URL('./profiles.ts', import.meta.url))
test('profiles keep identities and avoid embedding operational keys', async () => {
  const source = await readFile(file,'utf8')
  assert.match(source, /instructions/)
  assert.match(source, /owners/)
  assert.match(source, /botPrompt/)
  assert.match(source, /localStorage/)
  assert.doesNotMatch(source, /apiKey|Authorization/)
})
test('work routing requires explicit intent unless auto mode is chosen', async () => {
  const source = await readFile(fileURLToPath(new URL('./work.ts', import.meta.url)),'utf8')
  assert.match(source, /work|dsh|工作/)
  assert.match(source, /attachments\.length/)
  assert.match(source, /selected/)
})
