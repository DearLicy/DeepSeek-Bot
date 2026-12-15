import type { Registry } from './registry.js'

export const STORAGE_KEY: string
type Adapter = {
  getItem(key: string): string | null
  setItem(key: string, value: string): void
}
export type Snapshot = { items: Registry; error: string }
export function createRegistryStore(
  storage: () => Adapter,
  defaults: () => Registry,
  validate: (raw: string) => Registry,
): {
  current(): Snapshot
  reload(): void
  subscribe(listener: () => void): () => void
  save(items: Registry, expected?: Registry): void
}
