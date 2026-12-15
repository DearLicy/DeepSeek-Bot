import { useEffect, useState } from 'react'
import { openSettings } from '../components/settings/settingsDialogState.js'
import { useSettings } from '../services/settings.js'
import { useCurrentBot } from './profiles.js'
import { clearWork, openPanel, submitWork, useWork, type WorkStatus } from './work.js'

const set = useWork.setState
const desktop = window.deepseekBot
export function statusLabel(status?: WorkStatus) {
  if (!status) {return ''}
  if (status.pendingInput.length) {return '等待确认'}
  if (status.queued) {return '排队中 · ' + status.queued}
  if (status.active) {return '正在工作'}
  return status.running ? '运行中' : '空闲'
}
export function useTaskStatus() {
  const selected = useWork(s => s.selected)
  const ready = useWork(s => s.ready)
  useEffect(() => {
    if (!desktop || !selected || !ready) {return}
    let live = true
    let timer: ReturnType<typeof setTimeout>
    async function poll() {
      try {
        const status = await desktop?.status(selected)
        if (live) {set({status})}
      } catch {
        if (live) {set({status:undefined, error:'无法读取任务状态，请重新打开工作区。'})}
      }
      if (live) {timer = setTimeout(poll, document.hidden ? 10000 : 2000)}
    }
    void poll()
    return () => {live = false; clearTimeout(timer)}
  }, [ready, selected])
  useEffect(() => useSettings.subscribe((s, before) => {
    if (s.apiKey !== before.apiKey && desktop) {
      clearWork()
      void desktop.close().catch(() => set({error:'请退出桌面应用后重试。'}))
    }
  }), [])
}

function WebWorkspace() {
  const text = useWork(s => s.text)
  const [url, setUrl] = useState(() => {
    try { return localStorage.getItem('dsb:workspace') || 'http://127.0.0.1:3080/' } catch {return ''}
  })
  const [notice, report] = useState('')
  function open() {
    try {
      const target = new URL(url)
      if ((target.protocol !== 'https:' && !(target.protocol === 'http:' &&
         ['localhost','127.0.0.1','[::1]'].includes(target.hostname))) || target.username || target.password ||
         target.hash || target.search) {throw new Error()}
      try {localStorage.setItem('dsb:workspace',target.href)} catch { /* optional */ }
      window.open(target.href, '_blank', 'noopener,noreferrer')
    } catch {report('请输入 HTTPS 或本机地址，地址中请勿包含登录参数。')}
  }
  return <div className="bot-form">
    <p>网页版可打开你运行的 DSH Web UI。需要 Bot 直接下发任务、查询进度或停止运行时，请使用
      <a target="_blank" href="https://github.com/DearLicy/DeepSeek-Bot/actions" rel="noreferrer">桌面版</a>。</p>
    <label>工作区地址<input type="url" value={url} onChange={e => setUrl(e.target.value)}/></label>
    <TaskInput/>
    <div className="bot-actions">
      <button disabled={!text.trim()} onClick={() => void navigator.clipboard.writeText(text).then(() => report('已复制任务'), () => report('请选中文本后复制。'))}>复制任务</button>
      <button className="primary" onClick={open}>打开工作区</button>
    </div><div role="status">{notice}</div>
  </div>
}
function TaskInput() {
  const text = useWork(s=>s.text)
  return <label>工作任务<textarea rows={5} maxLength={50000} value={text} placeholder="例如，梳理项目结构并给出测试计划" onChange={e => set({text:e.target.value})}/></label>
}
export function Workspace() {
  const state = useWork()
  const bot = useCurrentBot()
  const key = useSettings(s => s.apiKey)
  if (!desktop) {return <WebWorkspace/>}
  const client = desktop
  async function act(fn:()=>Promise<void>) {
    if (useWork.getState().busy) {return}
    set({busy:true,error:''})
    try { await fn() } catch(err) {
      set({error: err instanceof Error ? err.message : '工作区暂不可用'})
    } finally {set({busy:false})}
  }
  async function ensureReady() {
    if (!key) { openPanel(null); openSettings('providers'); return false }
    if (!state.folder) {
      const folder = await client.choose()
      if (!folder) {return false}
      set({folder})
    }
    await client.start(key)
    set({ready:true})
    return true
  }
  return <div className="bot-form">
    <div className="bot-row"><b>{state.folder || '选择项目文件夹'}</b>
      <button disabled={state.busy || state.ready} onClick={() => void act(async() => {
        const folder = await client.choose()
        if (folder) {set({folder})}
      })}>选择目录</button></div>
    <p>用 DeepSeek 官方 Key 启动本机 Harness。在独立窗口查看子智能体、授权请求、Computer Use 和插件管理。关闭窗口仍可继续执行。</p>
    <div className="bot-actions">
      {state.ready && <button disabled={state.busy} onClick={() => void act(async()=>{await client.close(); clearWork()})}>关闭服务</button>}
      <button disabled={state.busy} onClick={() => void act(async()=>{await ensureReady()})}>{state.ready ? '查看 Harness' : '启动 Harness'}</button>
    </div>
    <label className="bot-row"><input type="checkbox" checked={state.auto} onChange={e=>set({auto:e.target.checked})}/>识别编程和文件任务，发送前转到这里确认</label>
    <label>{bot.name} 的任务
      <select value={state.selected} onChange={e => set({selected:e.target.value,status:undefined})}>
        <option value="">新任务</option>
        {state.tasks.filter(task=>task.bot===bot.id).map(task=><option key={task.id} value={task.id}>{task.title}</option>)}
      </select></label>
    <TaskInput/>
    <div className="bot-actions">
      <span role="status">{state.busy ? '处理中…' : statusLabel(state.status)}</span>
      {state.selected && <button disabled={state.busy} onClick={()=>void act(()=>client.stop(state.selected))}>停止</button>}
      <button className="primary" disabled={!state.text.trim() || state.busy}
        onClick={()=>void act(async()=>{if(await ensureReady()) {await submitWork(client)}})}>交给 {bot.name}</button>
    </div>
    {state.error && <p role="alert">{state.error}</p>}
  </div>
}
