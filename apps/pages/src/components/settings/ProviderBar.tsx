import { useEffect } from 'react'
import { OFFICIAL, OFFICIAL_MODELS } from '../../services/api/providers.js'
import { refreshBalance, useBalance, watchBalance } from '../../services/api/balance.js'
import { openSettings } from './settingsDialogState.js'
import { selectModel, selectProvider, useSettings } from '../../services/settings.js'
import { useTranslate } from '../../i18n/index.js'
import { Select } from '../base/Select.js'
import { IconRefreshOutline16, IconSettingsOutline16 } from '../base/icons.js'
import styles from './ProviderBar.module.css'

/** Compact provider/model picker intended for the application header. */
export default function ProviderBar() {
  const t = useTranslate()
  const providers = useSettings(state => state.providers)
  const providerId = useSettings(state => state.providerId)
  const model = useSettings(state =>
    state.providerId === OFFICIAL ? state.officialModel :
      state.providers.find(provider => provider.id === state.providerId)?.model ?? ''
  )
  const apiKey = useSettings(state => state.apiKey)
  const balance = useBalance(state => state.data)
  const busy = useBalance(state => state.busy)
  const official = providerId === OFFICIAL

  useEffect(() => {
    if (!official || !apiKey) return
    return watchBalance()
  }, [official, apiKey])

  const selected = providers.find(provider => provider.id === providerId)
  const modelOptions = official
    ? OFFICIAL_MODELS.map(value => ({ value, label: value }))
    : (selected?.models ?? []).map(value => ({ value, label: value }))

  return (
    <div className={styles.bar} aria-label={t('providerSettings')}>
      <Select
        ariaLabel={t('providerSelect')}
        value={providerId}
        options={[
          { value: OFFICIAL, label: 'DeepSeek' },
          ...providers.map(provider => ({ value: provider.id, label: provider.name })),
        ]}
        onChange={selectProvider}
      />
      <Select
        ariaLabel={t('modelSelect')}
        value={model}
        options={modelOptions}
        onChange={selectModel}
        disabled={!modelOptions.length}
      />
      {official ? (
        apiKey ? (
          <div className={styles.balance} aria-live="polite">
            {balance?.accounts.map(account => (
              <span key={account.currency}>{account.currency} {account.total}</span>
            ))}
            <button
              type="button"
              className={styles.refresh}
              aria-label={t('balanceRefresh')}
              title={t('balanceRefresh')}
              disabled={busy}
              onClick={() => void refreshBalance()}
            >
              <IconRefreshOutline16 />
            </button>
          </div>
        ) : (
          <button type="button" className={styles.action} onClick={() => openSettings('providers')}>
            {t('officialKeyAdd')}
          </button>
        )
      ) : null}
      <button
        type="button"
        className={styles.settings}
        aria-label={t('providerSettings')}
        title={t('providerSettings')}
        onClick={() => openSettings('providers')}
      >
        <IconSettingsOutline16 />
      </button>
    </div>
  )
}
