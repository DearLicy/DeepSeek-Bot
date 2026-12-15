import { useRef, useState } from 'react'
import { catalog } from './catalog.js'
import {
  change, install, isNewer, MAX_BYTES, parsePlugin, shortcuts,
  type Installation, type Plugin, type Registry, type Shortcut,
} from './registry.js'
import { saveRegistry, useRegistry } from './store.js'
import styles from './PluginCenter.module.css'

export { usePluginCommands } from './store.js'

type Props = {
  onDraft: (text: string) => void
  onWork: (text: string) => void
  onMarket: () => void
}

const filters = ['发现', '已安装', '聊天', '工作'] as const
const icons: Record<string, string> = {
  'bot-notes': 'M6 4h12v16H6z M9 8h6 M9 12h6 M9 16h3',
  'bot-review': 'M7 7l-5 5 5 5 M17 7l5 5-5 5 M14 4l-4 16',
  'bot-writer': 'M3 6h11 M8 3v3 M5 9q2 4 7 6 M12 6Q11 13 3 17 M12 21l5-12 5 12 M14 17h6',
  'bot-research': 'M15 15l6 6 M17 10a7 7 0 1 1-14 0 7 7 0 1 1 14 0 M7 10l2 2 4-4',
  'bot-release': 'M4 5v14 M4 5h15l-3 5 3 5H4',
  'bot-project-map': 'M3 5l6-2 6 2 6-2v16l-6 2-6-2-6 2z M9 3v16 M15 5v16',
}

function PluginIcon({ id }: { id: string }) {
  return (
    <span className={styles.icon} aria-hidden="true">
      <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor"
        strokeWidth="1.65" strokeLinejoin="round" strokeLinecap="round">
        <path d={icons[id] ?? 'M12 3l9 5v9l-9 5-9-5V8z M3 8l9 5 9-5 M12 13v9'} />
      </svg>
    </span>
  )
}

function download(plugin: Plugin) {
  const url = URL.createObjectURL(new Blob([JSON.stringify(plugin, null, 2)], { type: 'application/json' }))
  const link = document.createElement('a')
  link.href = url
  link.download = plugin.id + '-' + plugin.version + '.json'
  link.click()
  setTimeout(() => URL.revokeObjectURL(url), 1000)
}

function Preview({ plugin }: { plugin: Plugin }) {
  return (
    <div className={styles.preview}>
      {plugin.commands.map(({ label, target, template }) => (
        <div key={label}>
          <strong>{label}</strong>
          <small>{target === 'draft' ? '聊天草稿' : '工作草稿'}</small>
          <p>{template}</p>
        </div>
      ))}
    </div>
  )
}

function Preferences({ item, onSave }: {
  item: Installation
  onSave: (config: Record<string, string>) => void
}) {
  const [config, setConfig] = useState(item.config)
  return (
    <form className={styles.settings} onSubmit={(event) => {
      event.preventDefault()
      onSave(config)
    }}>
      {item.plugin.settings?.map(({ key, label }) => (
        <label key={key}>
          <span>{label}</span>
          <input required maxLength={128} value={config[key]}
            onChange={(event) => setConfig({ ...config, [key]: event.target.value })} />
        </label>
      ))}
      <button type="submit">保存设置</button>
    </form>
  )
}

export function PluginCenter({ onDraft, onWork, onMarket }: Props) {
  const { items, error } = useRegistry()
  const [tab, setTab] = useState<(typeof filters)[number]>('发现')
  const [search, setSearch] = useState('')
  const [open, setOpen] = useState('')
  const [pending, setPending] = useState<Plugin>()
  const [message, setMessage] = useState({ text: '', failed: false })
  const [removing, setRemoving] = useState('')
  const picker = useRef<HTMLInputElement>(null)
  const importSequence = useRef(0)
  const builtins = new Map(catalog.map((p) => [p.id, p]))
  const installed = new Map(items.map((item) => [item.plugin.id, item]))
  const visible = [...catalog.map((p) => installed.get(p.id)?.plugin ?? p),
    ...items.map((row) => row.plugin).filter((p) => !builtins.has(p.id))]
    .filter((p) => {
      const fields = [p.name, p.id, p.description, p.author, ...p.commands.map((c) => c.label)]
      if (!fields.join(' ').toLowerCase().includes(search.trim().toLowerCase())) {
        return false
      }
      if (tab === '已安装') {
        return installed.has(p.id)
      }
      return tab === '发现' || p.commands.some((c) => c.target === (tab === '聊天' ? 'draft' : 'work'))
    })

  function fail(reason: unknown) {
    setMessage({ failed: true, text: reason instanceof Error ? reason.message : '操作未完成' })
  }

  function apply(operation: () => Registry, feedback: string) {
    try {
      saveRegistry(operation(), items)
      setMessage({ text: feedback, failed: false })
      setRemoving('')
      return true
    } catch (cause) {
      fail(cause)
      return false
    }
  }

  function run(command: Shortcut) {
    if (command.target === 'draft') {
      onDraft(command.text)
    } else {
      onWork(command.text)
    }
  }

  async function readFile(file: File) {
    const sequence = ++importSequence.current
    setPending(undefined)
    try {
      if (file.size > MAX_BYTES) {
        throw new Error('插件文件不能超过 64 KiB')
      }
      const plugin = parsePlugin(await file.text())
      if (sequence !== importSequence.current) {
        return
      }
      if (builtins.has(plugin.id)) {
        throw new Error('该标识属于内置插件。请从发现页安装，或为自制插件换一个标识。')
      }
      setMessage({ text: '', failed: false })
      setPending(plugin)
    } catch (cause) {
      if (sequence === importSequence.current) {
        fail(cause)
      }
    }
  }

  let importIssue = ''
  if (pending) {
    try {
      install(items, pending)
    } catch (cause) {
      importIssue = cause instanceof Error ? cause.message : '无法安装此插件'
    }
  }

  function dependencies(plugin: Plugin) {
    return plugin.requires?.map(({ id, minVersion }) => {
      const row = installed.get(id)
      const builtin = builtins.get(id)
      const missing = !row || isNewer(minVersion, row.plugin.version)
      return (
        <div className={styles.actions} key={id}>
          <span>依赖 {row?.plugin.name ?? builtin?.name ?? id} ≥ {minVersion}</span>
          {missing && builtin && !isNewer(minVersion, builtin.version) ? (
            <button type="button" onClick={() => apply(() => install(items, builtin), '依赖已安装')}>
              {row ? '更新依赖' : '安装依赖'}
            </button>
          ) : missing ? <small>请先导入依赖</small> : row.enabled ? <small>已满足</small> : (
            <button type="button" onClick={() => apply(() => change(items, id, 'enable'), '依赖已启用')}>
              启用依赖
            </button>
          )}
        </div>
      )
    })
  }

  return (
    <section className={styles.center} aria-label="插件中心">
      <div className={styles.head}>
        <label className={styles.search}>
          <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor"
            strokeWidth="2" strokeLinecap="round" aria-hidden="true">
            <circle cx="10" cy="10" r="7" /><path d="m15.5 15.5 5 5" />
          </svg>
          <input type="search" value={search} onChange={(e) => setSearch(e.target.value)}
            aria-label="搜索插件" placeholder="搜索插件或指令" />
        </label>
        <input ref={picker} type="file" hidden accept=".json,application/json"
          onChange={(e) => {
            const file = e.target.files?.[0]
            e.target.value = ''
            if (file) {
              void readFile(file)
            }
          }} />
        <button type="button" onClick={() => picker.current?.click()}>导入 JSON</button>
      </div>
      <div className={styles.tabs}>
        {filters.map((name) => (
          <button key={name} type="button" aria-pressed={name === tab}
            onClick={() => { setTab(name); setRemoving('') }}>
            {name}{name === '已安装' ? ' ' + items.length : ''}
          </button>
        ))}
      </div>
      {error ? <p role="alert" className={styles.error}>{error}</p> : null}
      {message.text ? (
        <div role={message.failed ? 'alert' : 'status'} className={message.failed ? styles.error : styles.notice}>
          {message.text}
          <button type="button" aria-label="关闭提示" onClick={() => setMessage({ text: '', failed: false })}>×</button>
        </div>
      ) : null}
      {pending && !error ? (
        <div className={styles.review}>
          <strong>{pending.name} · {pending.version}</strong>
          <small>{pending.id} · {pending.author}</small>
          {installed.has(pending.id) ? (
            <p>将从 {installed.get(pending.id)?.plugin.version} 更新，保留启停状态和同名设置。</p>
          ) : null}
          <p>{pending.description}</p>
          {dependencies(pending)}
          <Preview plugin={pending} />
          {pending.settings?.map((field) => <p key={field.key}>{field.label} · {field.initial}</p>)}
          <p>作者名称由清单自行声明。请核对来源和全部指令，安装后可在首页打开可编辑的草稿。</p>
          {importIssue ? <p role="alert" className={styles.error}>{importIssue}</p> : null}
          <div className={styles.actions}>
            <button type="button" disabled={Boolean(importIssue)} className={styles.primary} onClick={() => {
              if (apply(() => install(items, pending), '插件已保存')) {
                setPending(undefined)
                setTab('已安装')
                setSearch('')
                setOpen(pending.id)
              }
            }}>{installed.has(pending.id) ? '确认更新' : '确认安装'}</button>
            <button type="button" onClick={() => {
              importSequence.current++
              setPending(undefined)
            }}>取消</button>
          </div>
        </div>
      ) : null}
      {!error && visible.map((plugin) => {
        const { id } = plugin
        const row = installed.get(id)
        const available = builtins.get(id) ?? plugin
        const update = row && isNewer(available.version, row.plugin.version)
        const expanded = open === id
        const current = row?.plugin ?? plugin
        return (
          <article key={id} className={styles.entry}>
            <div className={styles.line}>
              <button className={styles.summary} type="button" aria-expanded={expanded}
                onClick={() => { setOpen(expanded ? '' : id); setRemoving('') }}>
                <PluginIcon id={id} />
                <span className={styles.info}>
                  <strong>{current.name}</strong>
                  <small>{builtins.has(id) ? '内置' : '导入'} · {current.version}</small>
                  <span>{current.description}</span>
                </span>
                <svg aria-hidden="true" width="16" height="16" viewBox="0 0 16 16" fill="none"
                  stroke="currentColor" strokeWidth="1.6" strokeLinecap="round"><path d="m5 6 3 3 3-3" /></svg>
              </button>
              {!row || update ? (
                <button type="button" className={styles.primary} onClick={() => {
                  setOpen(id)
                  apply(() => install(items, available), update ? '已更新插件' : '已安装并启用')
                }}>{update ? '更新' : '安装'}</button>
              ) : (
                <button type="button" role="switch" aria-checked={row.enabled}
                  aria-label={current.name} className={styles.toggle}
                  onClick={() => apply(() => change(items, id, row.enabled ? 'disable' : 'enable'),
                    row.enabled ? '已停用插件' : '已启用插件')} />
              )}
            </div>
            {expanded ? (
              <div className={styles.detail}>
                <small>{current.id} · {current.author}</small>
                {dependencies(current)}
                {row?.enabled ? (
                  <div className={styles.actions}>
                    {shortcuts([row]).map((c) => (
                      <button type="button" key={c.id} onClick={() => run(c)}>
                        {c.label} · {c.target === 'work' ? '工作' : '聊天'}
                      </button>
                    ))}
                  </div>
                ) : null}
                {row && current.settings?.length ? (
                  <Preferences key={JSON.stringify(row)} item={row}
                    onSave={(config) => apply(() => change(items, id, config), '已保存设置')} />
                ) : null}
                <details>
                  <summary>查看指令模板</summary>
                  <Preview plugin={current} />
                </details>
                <div className={styles.actions}>
                  <button type="button" onClick={() => download(current)}>导出清单</button>
                  {row && removing === id ? (
                    <>
                      <button type="button" className={styles.danger}
                        onClick={() => apply(() => change(items, id, 'remove'), '已卸载并清除该插件设置')}>
                        确认卸载并清除设置
                      </button>
                      <button type="button" onClick={() => setRemoving('')}>取消</button>
                    </>
                  ) : row ? (
                    <button type="button" onClick={() => setRemoving(id)}>卸载</button>
                  ) : null}
                </div>
              </div>
            ) : null}
          </article>
        )
      })}
      {!error && !visible.length ? <p className={styles.empty}>{search ? '未找到匹配的插件' : '这里还没有插件'}</p> : null}
      <button type="button" className={styles.market} onClick={onMarket}>
        <span><strong>Harness 插件市场</strong><small>在工作台中管理原生工具和扩展</small></span>
        <span aria-hidden="true">↗</span>
      </button>
    </section>
  )
}
