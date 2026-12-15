import { create } from 'zustand'
import { createId } from '../utils/id.js'

export type Profile = { id: string; name: string; instructions: string; color: string }
export const shades = ['blue', 'green', 'purple', 'orange', 'pink', 'cyan']
const defaults: Profile[] = [
  { id: 'main', name: 'DeepSeek', instructions: '', color: 'blue' },
  { id: 'research', name: '研究员', instructions: '请作为研究员工作。区分事实与推断，标注可核实的来源，指出证据的不足。', color: 'green' },
  { id: 'dev', name: '工程师', instructions: '请作为软件工程师工作。先理解项目约束，再提出最小的实现与可重复的验证步骤。', color: 'purple' },
]
type State = { bots: Profile[]; active: string; owners: Record<string,string> }
const storageKey = 'deepseek-bot:profiles:1'

function read(): State {
  try {
    const value = JSON.parse(localStorage.getItem(storageKey) || 'null') as State
    if (value?.bots?.some(b => b.id === 'main') && value.bots.some(b => b.id === value.active) && value.owners) {return value}
  } catch { /* storage is optional */ }
  return {bots: defaults, active: 'main', owners: {}}
}

export const useProfiles = create<State>(() => read())
useProfiles.subscribe(state => {
  try { localStorage.setItem(storageKey, JSON.stringify(state)) } catch { /* memory only */ }
})
export const useCurrentBot = () => useProfiles(s => s.bots.find(b => b.id === s.active) ?? s.bots[0])
export function selectBot(id: string) {
  if (useProfiles.getState().bots.some(b => b.id === id)) {useProfiles.setState({active:id})}
}
export function saveBot(bot: Profile) {
  const next = { ...bot, id: bot.id || createId(), name: bot.name.trim() }
  if (!next.name) {return}
  useProfiles.setState(({bots}) => ({
    bots: bot.id ? bots.map(b => b.id === bot.id ? next : b) : [...bots, next],
    active: next.id,
  }))
}
export function removeBot(id: string) {
  if (id === 'main') {return}
  useProfiles.setState(({bots, owners}) => ({
    bots: bots.filter(b => b.id !== id),
    owners: Object.fromEntries(Object.entries(owners).filter(([, owner]) => owner !== id)),
    active: 'main',
  }))
}
export function rememberOwner(id: string) {
  const { active, owners } = useProfiles.getState()
  if (!Object.hasOwn(owners, id)) {useProfiles.setState({owners: {...owners, [id]:active}})}
}
export function forgetOwners(ids: string[]) {
  const keep = new Set(ids)
  const { owners } = useProfiles.getState()
  if (Object.keys(owners).some(id => !keep.has(id)))
    {useProfiles.setState({owners:Object.fromEntries(Object.entries(owners).filter(([id]) => keep.has(id)))})}
}
export function botPrompt(sessionId: string) {
  const {bots, owners} = useProfiles.getState()
  const bot = bots.find(b => b.id === (owners[sessionId] ?? 'main'))
  return bot?.instructions ? '\n\n' + bot.instructions : ''
}
