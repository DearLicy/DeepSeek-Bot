import { useState } from 'react'
import { useIsMobile } from '../../app/viewport.js'
import { createId } from '../../utils/id.js'
import { fetchModelIds } from '../../services/api/client.js'
import { normalizeBase } from '../../services/api/providers.js'
import {
  removeProvider,
  saveProvider,
  selectProvider,
  useSettings,
} from '../../services/settings.js'
import { useTranslate } from '../../i18n/index.js'
import { Button } from '../base/Button.js'
import { ApiKeyField, ApiKeyConfirm, useApiKeyEditor } from './ApiKeyField.js'
import styles from './ProviderSettings.module.css'

const OFFICIAL_KEY_URL = 'https://platform.deepseek.com/api_keys'

/** Official key and user-managed OpenAI-compatible endpoints. */
export const ProviderSettings = () => {
  const t = useTranslate()
  const isMobile = useIsMobile()
  const providers = useSettings(state => state.providers)
  const activeProviderId = useSettings(state => state.providerId)
  const editor = useApiKeyEditor()
  const [id, setId] = useState('')
  const [name, setName] = useState('')
  const [baseUrl, setBaseUrl] = useState('')
  const [key, setKey] = useState('')
  const [model, setModel] = useState('')
  const [models, setModels] = useState<string[]>([])
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')

  const reset = () => {
    setId('')
    setName('')
    setBaseUrl('')
    setKey('')
    setModel('')
    setModels([])
    setError('')
  }

  const edit = (providerId: string) => {
    const provider = providers.find(item => item.id === providerId)
    if (!provider) {return}
    setId(provider.id)
    setName(provider.name)
    setBaseUrl(provider.baseUrl)
    setKey(provider.apiKey)
    setModels(provider.models)
    setModel(provider.model)
    setError('')
  }

  const discover = async () => {
    const normalizedBase = normalizeBase(baseUrl)
    if (!normalizedBase) {
      setError(t('providerBaseRequired'))
      return
    }
    setBusy(true)
    setError('')
    try {
      const controller = new AbortController()
      const found = await fetchModelIds(normalizedBase, key, controller.signal)
      setModels(found)
      if (!found.includes(model)) {setModel(found[0] ?? '')}
    } catch {
      setError(t('providerModelsError'))
    } finally {
      setBusy(false)
    }
  }

  const save = () => {
    const normalizedBase = normalizeBase(baseUrl)
    if (!name.trim() || !normalizedBase || !model.trim()) {
      setError(t('providerFieldsRequired'))
      return
    }
    const nextModels = [...new Set([...models, model.trim()])]
    const providerId = id || createId()
    saveProvider({ id: providerId, name: name.trim(), baseUrl: normalizedBase, apiKey: key, models: nextModels, model: model.trim() })
    selectProvider(providerId)
    reset()
  }

  return (
    <>
      <div className={styles.section}>
        <div className={styles.heading}>{t('officialProvider')}</div>
        <p className={styles.description}>{t('officialKeyDescription')}</p>
        <a className={styles.link} href={OFFICIAL_KEY_URL} target="_blank" rel="noreferrer">
          {t('officialKeyCreate')}
        </a>
        <ApiKeyField editor={editor} />
        {isMobile ? <ApiKeyConfirm editor={editor} /> : null}
      </div>
      <div className={styles.section}>
        <div className={styles.heading}>{t('customProviders')}</div>
        {providers.map(provider => (
          <div className={styles.provider} key={provider.id}>
            <button type="button" className={styles.providerName} onClick={() => {
              selectProvider(provider.id)
              setError('')
            }}>
              <span>{provider.name} · {provider.model}</span>
              {activeProviderId === provider.id
                ? <span aria-label={t('providerSelected')}>✓</span> : null}
            </button>
            <button type="button" className={styles.textButton} onClick={() => edit(provider.id)}>
              {t('edit')}
            </button>
            <button type="button" className={styles.textButton} onClick={() => removeProvider(provider.id)}>
              {t('delete')}
            </button>
          </div>
        ))}
        <label className={styles.field}>
          <span>{t('providerName')}</span>
          <input value={name} onChange={event => setName(event.target.value)} />
        </label>
        <label className={styles.field}>
          <span>{t('providerBaseUrl')}</span>
          <input value={baseUrl} onChange={event => setBaseUrl(event.target.value)} placeholder="https://api.example.com/v1" />
        </label>
        <label className={styles.field}>
          <span>{t('providerApiKey')}</span>
          <input type="password" autoComplete="off" value={key} onChange={event => setKey(event.target.value)} />
        </label>
        <div className={styles.modelRow}>
          <label className={styles.field}>
            <span>{t('providerModel')}</span>
            <input list="provider-models" value={model} onChange={event => setModel(event.target.value)} />
            <datalist id="provider-models">{models.map(value => <option key={value} value={value} />)}</datalist>
          </label>
          <Button size="m" variant="outlined" disabled={busy} onClick={() => void discover()}>
            {busy ? t('providerModelsLoading') : t('providerDiscoverModels')}
          </Button>
        </div>
        {error ? <div className={styles.error} role="alert">{error}</div> : null}
        <div className={styles.actions}>
          <Button size="m" variant="outlined" onClick={() => reset()}>{t('cancel')}</Button>
          <Button size="m" onClick={save}>{id ? t('save') : t('providerAdd')}</Button>
        </div>
        <p className={styles.description}>{t('providerCompatibilityNote')}</p>
      </div>
    </>
  )
}
