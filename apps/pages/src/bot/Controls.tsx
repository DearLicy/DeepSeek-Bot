import { useEffect, useState } from 'react'
import { useSettings } from '../services/settings.js'
import { getDraft, setDraftText } from '../services/chat/drafts.js'
import { newChat, selectSession, useChatStore } from '../services/chat/store.js'
import { Modal } from '../components/base/Modal.js'
import { openSettings } from '../components/settings/settingsDialogState.js'
import { ProviderBar } from '../components/settings/ProviderBar.js'
import { closeMobileSider } from '../components/sider/mobileSiderState.js'
import { PluginCenter, usePluginCommands } from '../plugins/PluginCenter.js'
import { saveBot, selectBot, removeBot, shades, useCurrentBot, useProfiles, type Profile, forgetOwners } from './profiles.js'
import { openPanel, useWork, workDraft } from './work.js'
import { Workspace, useTaskStatus, statusLabel } from './Workspace.js'
import { Avatar, Icon } from './AppIcon.js'
import { openMobileSider } from '../components/sider/mobileSiderState.js'
import { IconMenuOutline20, IconNewChatOutline20 } from '../components/base/icons.js'

function chatDraft(text:string) {
  const id = useChatStore.getState().activeId
  const before = getDraft(id).text
  setDraftText(id, before ? before + '\n' + text : text)
  openPanel(null)
  requestAnimationFrame(()=>document.querySelector<HTMLTextAreaElement>('main textarea')?.focus())
}
function changeBot(id:string, fresh=false) {
  const {owners} = useProfiles.getState()
  const session = useChatStore.getState().sessions.find(s => (owners[s.id] ?? 'main')===id)
  selectBot(id)
  if (session && !fresh) {selectSession(session.id)}
  else {newChat()}
  useWork.setState({selected:'',status:undefined,text:''})
  closeMobileSider()
}
export function BotList() {
  const {bots,active} = useProfiles()
  return <div className="bot-list">
    {bots.map(bot => <button key={bot.id} title={bot.name} aria-pressed={bot.id===active} onClick={()=>changeBot(bot.id)}>
      <Avatar bot={bot}/><span>{bot.name}</span>
    </button>)}
    <button onClick={()=>openPanel('create')}><span className="bot-add"><Icon name="plus"/></span><span>添加 Bot</span></button>
  </div>
}
function EditBot({create}:{create:boolean}) {
  const current = useCurrentBot()
  const [bot, update] = useState<Profile>(create ? {name:'',id:'',color:'orange',instructions:''} : current)
  const [removing, confirm] = useState(false)
  return <form className="bot-form" onSubmit={e=>{
    e.preventDefault()
    saveBot(bot)
    if (create) {changeBot(useProfiles.getState().active, true)}
    openPanel(null)
  }}>
    <div className="bot-row"><Avatar bot={bot}/>
      {shades.map(c=><button key={c} className="bot-shade" aria-label={c} type="button"
        style={{backgroundColor:'var(--identity-'+c+')'}} onClick={()=>update({...bot,color:c})}>
        {bot.color===c && <Icon name="check"/>}</button>)}
    </div>
    <label>名字<input autoFocus required maxLength={28} value={bot.name} onChange={e=>update({...bot,name:e.target.value})}/></label>
    <label>职责与偏好<textarea rows={5} maxLength={6000} value={bot.instructions}
      placeholder="描述这位 Bot 要做的事、语气以及期望的输出格式" onChange={e=>update({...bot,instructions:e.target.value})}/></label>
    {removing && <p>移除后，历史对话会转给主 Bot。</p>}
    <div className="bot-actions">{bot.id && bot.id!=='main' && <button type="button" onClick={()=>{
      if (!removing) {confirm(true); return}
      removeBot(bot.id); changeBot('main'); openPanel(null)
    }}>{removing ? '确认移除' : '移除 Bot'}</button>}
      <button className="primary" type="submit" disabled={!bot.name.trim()}>保存</button></div>
  </form>
}
export function BotHeader() {
  const bot = useCurrentBot()
  const collapsed = useSettings(s => s.siderCollapsed)
  const status = useWork(s=>s.status)
  return <div className={'bot-header' + (collapsed ? ' compact' : '')}>
    <button className="bot-menu" aria-label="打开边栏" onClick={openMobileSider}><IconMenuOutline20/></button>
    <button className="bot-id" title="编辑 Bot" onClick={()=>openPanel('edit')}><Avatar bot={bot}/><span>{bot.name}</span></button>
    <span className="bot-chat-title">{useChatStore(s=>s.activeId ? s.sessions.find(item=>item.id===s.activeId)?.title : '') || '新对话'}</span>
    <div className="bot-provider"><ProviderBar/></div>
    <button className="bot-monitor" title="工作区" aria-label="工作区" onClick={()=>openPanel('work')}><Icon name="monitor"/>{statusLabel(status)}</button>
    <button className="bot-new-chat" aria-label="新对话" onClick={newChat}><IconNewChatOutline20/></button>
  </div>
}
export function Intro() {
  const bot = useCurrentBot()
  const key = useSettings(s=> s.providerId==='deepseek' && !s.apiKey)
  const commands = usePluginCommands()
  return <div className="bot-intro">
    <div className="bot-speech">你好，我是{bot.name}。</div>
    <div className="bot-speech">{bot.instructions || '可以直接和我聊天，或把编程、整理文件等任务交给工作区。'}</div>
    <div className="bot-suggestions">
      {key && <button onClick={()=>openSettings('providers')}>连接 DeepSeek</button>}
      <button onClick={()=>openPanel('work')}><Icon name="monitor"/>打开工作区</button>
      <button onClick={()=>openPanel('plugins')}><Icon name="blocks"/>浏览插件</button>
      {commands.slice(0,4).map(c=><button key={c.pluginId+c.id} onClick={()=> c.target==='work'?workDraft(c.text):chatDraft(c.text)}>{c.label}</button>)}
    </div>
  </div>
}
export function BotPanels() {
  const tab = useWork(s=>s.tab)
  useTaskStatus()
  useEffect(()=>useChatStore.subscribe((s,previous)=>{
    if (!s.ready || s.importingHistory) {return}
    if (s.sessions.length < previous.sessions.length) {forgetOwners(s.sessions.map(item=>item.id))}
    if (s.activeId && (s.activeId!==previous.activeId || !previous.ready))
      {selectBot(useProfiles.getState().owners[s.activeId] ?? 'main')}
  }),[])
  if (!tab) {return null}
  return <Modal title={{plugins:'插件中心',work:'工作区',edit:'Bot 设置',create:'添加 Bot'}[tab]}
    closable className={'bot-dialog '+tab} mainClassName="bot-scroll" onClose={()=>openPanel(null)}>
    {tab==='plugins' ? <PluginCenter onDraft={chatDraft} onWork={workDraft} onMarket={()=>openPanel('work')}/> :
     tab==='work' ? <Workspace/> : <EditBot create={tab==='create'}/>}
  </Modal>
}
