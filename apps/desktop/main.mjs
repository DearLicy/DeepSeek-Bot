import { app, BrowserWindow, dialog, ipcMain, shell } from 'electron'
import { existsSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createHarnessHost } from './harness.mjs'

const here = path.dirname(fileURLToPath(import.meta.url))
let window
let harnessWindow
let harness
let workspace
let secret
let closing = false

function appResource(...parts) {
  return app.isPackaged ? path.join(process.resourcesPath, ...parts) : path.join(here, ...parts)
}

function getWebIndex() {
  const packaged = appResource('web', 'index.html')
  const development = path.resolve(here, '../../apps/pages/dist/index.html')
  const target = app.isPackaged ? packaged : development
  if (!existsSync(target)) throw new Error('The web app is missing. Build it in GitHub Actions first.')
  return target
}

function closeHarnessWindow() {
  if (harnessWindow && !harnessWindow.isDestroyed()) harnessWindow.close()
  harnessWindow = undefined
}

async function stopHarness() {
  closeHarnessWindow()
  const running = harness
  harness = undefined
  secret = undefined
  if (running) await running.close()
}

async function showHarness() {
  if (!harness) throw new Error('Start the workbench first.')
  const { url } = await harness.start()
  const parsed = new URL(url)
  if (parsed.protocol !== 'http:' || parsed.hostname !== '127.0.0.1' || !parsed.searchParams.has('token')) {
    throw new Error('The local Harness returned an unexpected address.')
  }
  if (!harnessWindow || harnessWindow.isDestroyed()) {
    harnessWindow = new BrowserWindow({
      width: 1240,
      height: 820,
      minWidth: 720,
      minHeight: 560,
      title: 'DeepSeek Harness · DeepSeek Bot',
      webPreferences: { contextIsolation: true, nodeIntegration: false, sandbox: true },
    })
    harnessWindow.webContents.setWindowOpenHandler(({ url: opened }) => {
      try {
        const target = new URL(opened)
        if (target.protocol === 'https:') void shell.openExternal(target.href)
      } catch { /* discard malformed links */ }
      return { action: 'deny' }
    })
    harnessWindow.on('closed', () => { harnessWindow = undefined })
  }
  await harnessWindow.loadURL(url)
  harnessWindow.show()
  harnessWindow.focus()
}

ipcMain.handle('workspace:choose', async () => {
  const result = await dialog.showOpenDialog(window, { properties: ['openDirectory', 'createDirectory'] })
  if (result.canceled) return null
  workspace = result.filePaths[0]
  return workspace
})

ipcMain.handle('workspace:start', async (_event, value) => {
  if (typeof value !== 'string' || value.trim().length < 8 || value.length > 512) {
    throw new Error('Enter a valid DeepSeek API key in Settings.')
  }
  if (!workspace) throw new Error('Choose a project directory first.')
  if (harness && secret === value) {
    await showHarness()
    return true
  }
  await stopHarness()
  const resources = appResource('dsh')
  const nodeBin = process.platform === 'win32' ? path.join(resources, 'node.exe') : path.join(resources, 'bin', 'node')
  const dshBin = path.join(resources, 'node_modules', '@deepseek-ai', 'dsh', 'lib', 'bin.js')
  const pluginPath = path.join(resources, 'harness-plugin.mjs')
  harness = createHarnessHost({
    home: path.join(app.getPath('userData'), 'harness'),
    cwd: workspace,
    apiKey: value,
    nodeBin,
    dshBin,
    pluginPath,
  })
  secret = value
  await showHarness()
  return true
})

ipcMain.handle('workspace:run', async (_event, input) => {
  if (!harness) throw new Error('Start the workbench first.')
  if (!input || typeof input.text !== 'string' || !input.text.trim() || input.text.length > 50_000) {
    throw new Error('Enter a task under 50,000 characters.')
  }
  return harness.run(input)
})
ipcMain.handle('workspace:status', (_event, id) => {
  if (!harness || typeof id !== 'string') throw new Error('Start the workbench first.')
  return harness.status(id)
})
ipcMain.handle('workspace:stop', (_event, id) => {
  if (!harness || typeof id !== 'string') throw new Error('Start the workbench first.')
  return harness.stop(id)
})
ipcMain.handle('workspace:close', async () => { await stopHarness(); return true })

function createWindow() {
  window = new BrowserWindow({
    width: 1420,
    height: 930,
    minWidth: 820,
    minHeight: 620,
    title: 'DeepSeek Bot',
    webPreferences: { preload: path.join(here, 'preload.cjs'), contextIsolation: true, nodeIntegration: false, sandbox: true },
  })
  window.webContents.setWindowOpenHandler(({ url }) => {
    try {
      const target = new URL(url)
      if (target.protocol === 'https:') void shell.openExternal(target.href)
    } catch { /* discard malformed links */ }
    return { action: 'deny' }
  })
  window.loadFile(getWebIndex())
  window.on('closed', () => { window = undefined })
}

app.whenReady().then(() => {
  createWindow()
  app.on('activate', () => { if (BrowserWindow.getAllWindows().length === 0) createWindow() })
})

app.on('before-quit', event => {
  if (closing) return
  event.preventDefault()
  closing = true
  void stopHarness().finally(() => app.exit(0))
})

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit()
})
