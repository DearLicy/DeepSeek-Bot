import assert from 'node:assert/strict'
import test from 'node:test'
import { createRegistryStore, STORAGE_KEY } from './persistence.mjs'
import { install, restore } from './registry.ts'

function makeStorage(initial = null) {
  let value = initial
  return {
    getItem(key) { assert.equal(key, STORAGE_KEY); return value },
    setItem(key, next) { assert.equal(key, STORAGE_KEY); value = next },
    corrupt(next) { value = next },
    value() { return value },
  }
}

const basic = {
  format: 1, id: 'store-plugin', name: '存储测试', version: '1.0.0',
  description: '用于验证插件存储行为。', author: 'Test',
  commands: [{ label: '处理', target: 'draft', template: '整理内容' }],
}

test('store creates defaults, saves validated data, and notifies subscribers', () => {
  const storage = makeStorage()
  const store = createRegistryStore(() => storage, () => [], restore)
  let notices = 0
  const unsubscribe = store.subscribe(() => { notices++ })
  assert.equal(store.current().error, '')
  const initial = store.current().items
  store.save(install(initial, basic), initial)
  assert.equal(store.current().items.length, 1)
  assert.equal(JSON.parse(storage.value()).length, 1)
  assert.equal(notices, 1)
  unsubscribe()
})

test('store rejects stale state and refreshes from concurrent edits', () => {
  const storage = makeStorage()
  const left = createRegistryStore(() => storage, () => [], restore)
  const right = createRegistryStore(() => storage, () => [], restore)
  const leftSnapshot = left.current().items
  right.current()
  right.save(install([], basic))
  assert.throws(() => left.save(install(leftSnapshot, { ...basic, id: 'other-plugin' }), leftSnapshot), /其他窗口/)
  assert.equal(left.current().items[0].plugin.id, 'store-plugin')
})

test('store does not overwrite corrupt data and reports storage failures', () => {
  const storage = makeStorage('{broken')
  const store = createRegistryStore(() => storage, () => [], restore)
  const before = storage.value()
  assert.ok(store.current().error)
  assert.throws(() => store.save([], store.current().items), /无法读取/)
  assert.equal(storage.value(), before)
  const inaccessible = createRegistryStore(() => ({
    getItem() { throw new Error('blocked') },
    setItem() { throw new Error('blocked') },
  }), () => [], restore)
  assert.ok(inaccessible.current().error)
})

test('storage events update the snapshot and ignore events for other keys at adapter boundary', () => {
  const storage = makeStorage()
  const store = createRegistryStore(() => storage, () => [], restore)
  let notices = 0
  const unsubscribe = store.subscribe(() => { notices++ })
  storage.corrupt(JSON.stringify(install([], basic)))
  store.reload()
  assert.equal(store.current().items[0].plugin.id, 'store-plugin')
  assert.equal(notices, 1)
  unsubscribe()
})
