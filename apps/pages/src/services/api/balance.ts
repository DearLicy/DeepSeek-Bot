import { create } from 'zustand'
import { useSettings } from '../settings.js'
import { API_ORIGIN, request } from './client.js'
import { parseBalance, type Balance } from './providers.js'

type BalanceState = {
  data: Balance | null
  busy: boolean
  failed: boolean
}

const empty = { data: null, busy: false, failed: false }
export const useBalance = create<BalanceState>(() => empty)
let pending: AbortController | undefined

/** 余额只留在内存里。更换 Key 立即失效，迟到的请求不能覆盖另一账户。 */
useSettings.subscribe((next, previous) => {
  if (next.apiKey !== previous.apiKey) {
    pending?.abort()
    pending = undefined
    useBalance.setState(empty)
  }
})

export const refreshBalance = async (): Promise<boolean> => {
  const { apiKey } = useSettings.getState()
  if (!apiKey || pending) {
    return false
  }
  const controller = new AbortController()
  pending = controller
  useBalance.setState({ busy: true })
  const timer = window.setTimeout(() => controller.abort(), 15_000)
  try {
    const response = await request(`${API_ORIGIN}/user/balance`, {
      method: 'GET', cache: 'no-store', redirect: 'error',
      headers: { Authorization: `Bearer ${apiKey}` }, signal: controller.signal,
    })
    const data = parseBalance(await response.json())
    if (pending !== controller) {
      return false
    }
    useBalance.setState({ data: data ?? useBalance.getState().data, failed: !data })
    return !!data
  } catch {
    if (pending === controller) {
      useBalance.setState({ failed: true })
    }
    return false
  } finally {
    window.clearTimeout(timer)
    if (pending === controller) {
      pending = undefined
      useBalance.setState({ busy: false })
    }
  }
}

/** 页面打开、重新可见和间隔一分钟时静默刷新；多个入口共用同一轮询。 */
let listeners = 0
let timer = 0
const refreshVisible = () => {
  if (document.visibilityState !== 'hidden') {
    void refreshBalance()
  }
}

export const watchBalance = () => {
  if (++listeners === 1) {
    refreshVisible()
    document.addEventListener('visibilitychange', refreshVisible)
    timer = window.setInterval(refreshVisible, 60_000)
  }
  return () => {
    if (--listeners === 0) {
      document.removeEventListener('visibilitychange', refreshVisible)
      window.clearInterval(timer)
    }
  }
}
