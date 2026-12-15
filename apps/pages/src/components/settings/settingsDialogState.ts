import { create } from 'zustand'
import { activeCustomProvider, useSettings } from '../../services/settings.js'

export type SettingsSection = 'general' | 'providers' | 'data'

/** 设置弹窗：侧边栏底部、没有 API Key 时的操作与 401 提示都可以打开；section 为打开时选中的分组 */
export const useSettingsDialog = create(() => ({
  open: false,
  section: 'general' as SettingsSection,
}))

export const openSettings = (section: SettingsSection) =>
  useSettingsDialog.setState({ open: true, section })

export const closeSettings = () => useSettingsDialog.setState({ open: false })

/** 兼容渠道自带独立配置，允许无需 Key 的本地服务。 */
export const ensureApiKey = () => {
  const settings = useSettings.getState()
  if (activeCustomProvider(settings) || settings.apiKey) {
    return true
  }
  openSettings('providers')
  return false
}
