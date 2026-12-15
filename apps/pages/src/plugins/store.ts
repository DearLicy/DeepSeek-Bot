import { useMemo, useSyncExternalStore } from 'react'
import { catalog } from './catalog.js'
import { install, restore, shortcuts, type Registry } from './registry.js'
import { createRegistryStore, STORAGE_KEY } from './persistence.mjs'

const store = createRegistryStore(
  () => window.localStorage,
  () => catalog.slice(0, 2).reduce<Registry>(install, []),
  restore
)
let subscribers = 0

function reload(event: StorageEvent) {
  // sessionStorage changes on the same origin do not modify this registry.
  if (event.storageArea !== null && event.storageArea !== window.localStorage) {
    return
  }
  if (event.key === null || event.key === STORAGE_KEY) {
    store.reload()
  }
}

function subscribe(listener: () => void) {
  const unsubscribe = store.subscribe(listener)
  if (subscribers++ === 0) {
    window.addEventListener('storage', reload)
    store.reload()
  }
  return () => {
    unsubscribe()
    if (--subscribers === 0) {
      window.removeEventListener('storage', reload)
    }
  }
}

export function useRegistry() {
  return useSyncExternalStore(subscribe, store.current)
}

export function usePluginCommands() {
  const { items } = useRegistry()
  return useMemo(() => shortcuts(items), [items])
}

export function saveRegistry(items: Registry, expected?: Registry) {
  store.save(items, expected)
}
