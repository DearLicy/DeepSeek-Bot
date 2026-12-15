export const OFFICIAL = 'deepseek'
export const OFFICIAL_MODELS = ['deepseek-flash', 'deepseek-v4-pro'] as const
export type OfficialModel = (typeof OFFICIAL_MODELS)[number]

export type CustomProvider = {
  id: string
  name: string
  baseUrl: string
  apiKey: string
  models: string[]
  model: string
}

/** 输入兼容服务的 API 根路径（通常含 /v1），也允许粘贴完整聊天地址。 */
export const normalizeBase = (raw: string): string | null => {
  try {
    const url = new URL(raw.trim())
    if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password ||
        url.search || url.hash) {
      return null
    }
    return url.origin + url.pathname.replace(/\/+$/, '').replace(/\/chat\/completions$/, '')
  } catch {
    return null
  }
}

export const modelIds = (value: unknown): string[] => {
  if (!Array.isArray(value)) {
    return []
  }
  const ids = value.map((item) =>
    typeof item === 'object' && item && 'id' in item ? item.id : item
  ).filter((id): id is string => typeof id === 'string' && !!id.trim())
  return [...new Set(ids.map(id => id.trim()))]
}

export const parseProviders = (raw: string | null): CustomProvider[] => {
  let items: unknown
  try {
    items = JSON.parse(raw ?? '[]')
  } catch {
    return []
  }
  if (!Array.isArray(items)) {
    return []
  }
  const results: CustomProvider[] = []
  const ids = new Set([OFFICIAL])
  for (const item of items) {
    if (!item || typeof item.id !== 'string' || !item.id || ids.has(item.id) ||
        typeof item.name !== 'string' || !item.name.trim() ||
        typeof item.baseUrl !== 'string' || typeof item.apiKey !== 'string') {
      continue
    }
    const baseUrl = normalizeBase(item.baseUrl)
    const models = modelIds(item.models)
    if (baseUrl && models.length) {
      ids.add(item.id)
      results.push({
        id: item.id, name: item.name, baseUrl, apiKey: item.apiKey, models,
        model: models.includes(item.model) ? item.model : models[0],
      })
    }
  }
  return results
}

export type Balance = {
  available: boolean
  accounts: { currency: string; total: string; granted?: string; toppedUp?: string }[]
}

const amount = (value: unknown) =>
  (typeof value === 'string' || typeof value === 'number') &&
  /^-?\d+(\.\d+)?$/.test(String(value)) ? String(value) : undefined

/** 保留原始精度，人民币和美元账户分开显示。 */
export const parseBalance = (value: unknown): Balance | null => {
  if (!value || typeof value !== 'object' || !('balance_infos' in value) ||
      !Array.isArray(value.balance_infos) || !('is_available' in value) ||
      typeof value.is_available !== 'boolean') {
    return null
  }
  const accounts: Balance['accounts'] = []
  for (const row of value.balance_infos) {
    const total = amount(row?.total_balance)
    if (total && typeof row?.currency === 'string' && row.currency) {
      accounts.push({
        currency: row.currency, total,
        granted: amount(row.granted_balance), toppedUp: amount(row.topped_up_balance),
      })
    }
  }
  return accounts.length ? { available: value.is_available, accounts } : null
}
