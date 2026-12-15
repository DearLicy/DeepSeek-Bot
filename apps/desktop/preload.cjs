const { contextBridge, ipcRenderer } = require('electron')

contextBridge.exposeInMainWorld('deepseekBot', Object.freeze({
  choose: () => ipcRenderer.invoke('workspace:choose'),
  start: key => ipcRenderer.invoke('workspace:start', key),
  run: (text, sessionId, model) => ipcRenderer.invoke('workspace:run', { text, sessionId, model }),
  status: sessionId => ipcRenderer.invoke('workspace:status', sessionId),
  stop: sessionId => ipcRenderer.invoke('workspace:stop', sessionId),
  respond: (sessionId, id, answer) => ipcRenderer.invoke('workspace:respond', sessionId, id, answer),
  showSession: sessionId => ipcRenderer.invoke('workspace:show', sessionId),
  hide: () => ipcRenderer.invoke('workspace:hide'),
  schedules: () => ipcRenderer.invoke('workspace:schedules'),
  addSchedule: schedule => ipcRenderer.invoke('workspace:addSchedule', schedule),
  removeSchedule: id => ipcRenderer.invoke('workspace:removeSchedule', id),
  close: () => ipcRenderer.invoke('workspace:close'),
}))

contextBridge.exposeInMainWorld('deepseekSecrets', Object.freeze({
  read: id => ipcRenderer.invoke('secrets:read', id),
  write: (id, value) => ipcRenderer.invoke('secrets:write', id, value),
}))
