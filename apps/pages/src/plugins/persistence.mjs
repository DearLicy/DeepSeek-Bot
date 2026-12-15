export const STORAGE_KEY = 'deepseek-bot:plugins:v1'
/** Storage is injected so browser persistence can be tested without React or a DOM. */
export function createRegistryStore(storage, defaults, validate) {
  let snapshot
  let serialized
  const listeners = new Set()

  function read() {
    try {
      const raw = storage().getItem(STORAGE_KEY)
      const items = raw === null ? defaults() : validate(raw)
      serialized = raw
      return { items, error: '' }
    } catch {
      serialized = undefined
      return { items: [], error: '暂时无法读取本地插件。请检查浏览器存储设置，并保留原始数据以便恢复。' }
    }
  }

  function current() {
    snapshot ??= read()
    return snapshot
  }

  function notify() {
    for (const listener of listeners) {
      listener()
    }
  }

  function reload() {
    snapshot = read()
    notify()
  }

  function subscribe(listener) {
    listeners.add(listener)
    return () => { listeners.delete(listener) }
  }

  function save(items, expected) {
    const before = current()
    if (before.error) {
      throw new Error('本地插件数据无法读取，已保留原始数据。请先解决存储问题。')
    }
    if (expected !== undefined && before.items !== expected) {
      throw new Error('插件列表已更改，请根据最新列表重试。')
    }
    const raw = JSON.stringify(items)
    // Validate before touching persistent state, including calls made outside PluginCenter.
    const validated = validate(raw)
    let latest
    try {
      latest = storage().getItem(STORAGE_KEY)
    } catch {
      throw new Error('无法读取插件。请检查本地存储的访问权限。')
    }
    if (latest !== serialized) {
      reload()
      throw new Error('插件列表已在其他窗口更改，请根据最新列表重试。')
    }
    try {
      storage().setItem(STORAGE_KEY, raw)
    } catch {
      throw new Error('无法保存插件。请检查本地存储空间和访问权限。')
    }
    serialized = raw
    snapshot = { items: validated, error: '' }
    notify()
  }

  return { current, reload, subscribe, save }
}
