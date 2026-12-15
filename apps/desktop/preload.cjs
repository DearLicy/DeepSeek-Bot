const { contextBridge, ipcRenderer } = require('electron')

contextBridge.exposeInMainWorld('deepseekBot', Object.freeze({
  choose: () => ipcRenderer.invoke('workspace:choose'),
  start: (key) => ipcRenderer.invoke('workspace:start', key),
  run: (text, sessionId) => ipcRenderer.invoke('workspace:run', { text, sessionId }),
  status: (sessionId) => ipcRenderer.invoke('workspace:status', sessionId),
  stop: (sessionId) => ipcRenderer.invoke('workspace:stop', sessionId),
  close: () => ipcRenderer.invoke('workspace:close'),
}))
