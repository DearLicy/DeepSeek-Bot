import { create } from 'zustand'
import { getDraft } from '../services/chat/drafts.js'
import { closeMobileSider } from '../components/sider/mobileSiderState.js'
import { useProfiles } from './profiles.js'

export type WorkStatus = { active:boolean; running:boolean; pendingInput:string[]; queued:number; cursor:number }
export type WorkClient = {
  choose: () => Promise<string|null>
  start: (key: string) => Promise<void>
  run: (text: string, id?: string) => Promise<{sessionId:string}>
  status: (id:string) => Promise<WorkStatus>
  stop: (id:string) => Promise<void>
  close: () => Promise<void>
}
declare global {
  interface Window { deepseekBot?: WorkClient }
}
type Tab = 'edit' | 'create' | 'plugins' | 'work' | null
type Task = { id: string; title: string; bot: string }
type Work = {
  tab: Tab; text:string; folder:string; tasks:Task[]; selected:string; auto:boolean
  ready:boolean; busy:boolean; error:string; status?:WorkStatus
}
export const useWork = create<Work>(()=>({
  tab:null, text:'', folder:'', tasks:[], selected:'', auto:false, ready:false, busy:false, error:'',
}))
export function openPanel(tab:Tab) {
  closeMobileSider()
  useWork.setState({tab, error:''})
}
export function workDraft(text:string) {
  openPanel('work')
  useWork.setState({text, selected:'',status:undefined})
}
export function routeWork(id:string|null):boolean {
  const draft = getDraft(id)
  if (draft.attachments.length) {return false}
  const text = draft.text.trim()
  const explicit = /^\/(work|dsh|工作)(?:\s|$)/i
  if (!explicit.test(text) && !(useWork.getState().auto && /(?:修改|修复|重构|运行|构建|编写|整理|创建|实现).{0,32}(?:代码|项目|文件|仓库|脚本|测试|目录|程序|应用)|^(?:fix|refactor|implement|build|run tests)\b/i.test(text))) {return false}
  workDraft(text.replace(explicit, '').trim())
  return true
}
export function clearWork() {
  useWork.setState({ready:false,tasks:[],selected:'',status:undefined,auto:false})
}
export async function submitWork(client:WorkClient) {
  const { text, selected, tasks } = useWork.getState()
  const { active, bots } = useProfiles.getState()
  const bot = bots.find(b => b.id === active)
  const prefix = bot?.instructions && !selected ? bot.instructions + '\n\n' : ''
  const {sessionId} = await client.run(prefix + text.trim(), selected || undefined)
  const task = {id:sessionId,bot:active,title:text.trim().slice(0,60)}
  useWork.setState({ tasks:selected ? tasks : [task,...tasks], selected:sessionId, text:'', status:undefined })
}
