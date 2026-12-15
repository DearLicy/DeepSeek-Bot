import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import test from 'node:test'
import {
  catalog, fetchIndex, fetchRelease, installFrom, MAX_BYTES, MAX_INDEX_BYTES, normalizeIndex, normalizeSources,
  parseIndex, parsePlugin, sha256, verifyRelease,
} from './index.ts'

const index = 'https://example.org/community/index.json'
const raw = await readFile('examples/plugins/handover.json')
const sample = parsePlugin(raw.toString('utf8'))
const { id, name, description, author, version } = sample
const digest = bytes => createHash('sha256').update(bytes).digest('hex')
const entry = { id, name, description, author, version, sha256: digest(raw), file: 'releases/handover.json', bytes: raw.length }
const directory = (...plugins) => JSON.stringify({ format: 1, plugins })

test('合并多源配置前规范化地址，拒绝重复、非 HTTPS 和可携带凭据的路径', () => {
  const alias = 'HTTPS://EXAMPLE.ORG:443/community/index.json'
  assert.deepEqual(normalizeSources([alias]), [index])
  assert.throws(() => normalizeSources([index, alias]), /重复/)
  assert.throws(() => normalizeSources(Array(1)))
  assert.throws(() => normalizeSources(Array.from({ length: 9 }, (_, i) => index.replace('community', String(i)))), /最多/)
  for (const url of [
    index + '?', index + '#', index + ' ', index + '/extra', 'http://example.org/a.json', 'https://u@example.org/a.json',
    'https://example.org/%2e%2e/index.json', 'https://example.org/a%2Fb.json', 'https://example.org/%00.json',
    'https://example.org/%00%00%00.json', 'https://example.org/%.json',
  ]) assert.throws(() => normalizeIndex(url))
  assert.throws(() => installFrom([], sample, { index: alias, sha256: entry.sha256 }), /来源/)
  assert.throws(() => installFrom([], sample, { index, sha256: 'abcdef' }), /来源/)
})

test('索引禁止覆盖内置标识、文件复用、作者不一致和重复版本', () => {
  const next = { ...entry, file: 'releases/new.json', version: '1.0.1' }
  assert.deepEqual(parseIndex(directory(entry, next)), [entry, next])
  for (const bad of [
    [entry, { ...next, version: entry.version }],
    [entry, { ...next, author: '他人' }],
    [entry, { ...next, file: entry.file }],
    [{ ...entry, id: catalog[0].id }],
    [{ ...entry, script: '未知脚本' }],
    [{ ...entry, bytes: MAX_BYTES + 1 }],
    [{ ...entry, bytes: 0 }],
    [{ ...entry, sha256: 'a'.repeat(63) }],
  ]) assert.throws(() => parseIndex(directory(...bad)))
  assert.throws(() => parseIndex('{"format":1,"plugins":[],"plugins":[]}'), /重复/)
  assert.throws(() => parseIndex(' '.repeat(MAX_INDEX_BYTES + 1)), /512 KiB/)
})

test('异步摘要操作按原始字节快照校验，同一清单不同字节必须重新核验', async () => {
  assert.equal(await sha256(raw), entry.sha256)
  const bytes = Uint8Array.from(raw)
  const expected = { ...entry }
  const pending = verifyRelease(expected, bytes)
  expected.author = '改写'
  bytes.fill(0x20)
  assert.deepEqual(await pending, sample)
  await assert.rejects(verifyRelease(entry, bytes), /SHA-256/)
  await assert.rejects(verifyRelease(entry, raw.subarray(1)), /大小/)
  const malformed = Uint8Array.of(0xfe, 0xff, 0xfe)
  await assert.rejects(verifyRelease({ ...entry, bytes: malformed.length, sha256: digest(malformed) }, malformed), /UTF-8/)
  const altered = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), raw])
  await assert.rejects(verifyRelease({ ...entry, bytes: altered.length }, altered), /SHA-256/)
  assert.deepEqual(await verifyRelease({ ...entry, bytes: altered.length, sha256: digest(altered) }, altered), sample)
})

test('下载按源锁定相对路径，拒绝重定向、非法编码、超限分块及错误长度', async () => {
  const expected = { ...entry }
  const plugin = await fetchRelease(index, expected, async (url, options) => {
    assert.equal(url, new URL(entry.file, index).href)
    assert.equal(options.cache, 'no-store')
    assert.equal(options.signal.aborted, false)
    expected.id = 'modified'
    expected.sha256 = '0'.repeat(64)
    return new Response(raw)
  })
  assert.deepEqual(plugin, sample)
  await assert.rejects(fetchIndex(index, async () => new Response(Uint8Array.of(0xfe, 0xff))), /UTF-8/)
  await assert.rejects(fetchIndex(index, async () => Object.defineProperty(new Response(directory(entry)), 'redirected', { value: true })))
  await assert.rejects(fetchIndex(index, async () => Object.defineProperty(new Response(directory(entry)), 'url', { value: 'https://elsewhere.example/x.json' })))
  await assert.rejects(fetchIndex(index, async () => new Response(directory(entry), {
    headers: { 'content-length': String(MAX_INDEX_BYTES + 1) },
  })), /大小限制/)
  let cancelled = false
  const chunks = new ReadableStream({
    start(controller) {
      controller.enqueue(raw)
      controller.enqueue(Uint8Array.of(0x20))
    },
    cancel() { cancelled = true },
  })
  await assert.rejects(fetchRelease(index, entry, async () => new Response(chunks)), /大小限制/)
  assert.equal(cancelled, true)
})
