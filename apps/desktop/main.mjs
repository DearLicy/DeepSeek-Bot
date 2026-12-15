import { app, BrowserWindow, WebContentsView, dialog, ipcMain, safeStorage, shell } from 'electron'
import { existsSync } from 'node:fs'
import { mkdir, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { createHarnessHost } from './harness.mjs'

const here = path.dirname(fileURLToPath(import.meta.url))
const index = app.isPackaged ? path.join(process.resourcesPath, 'web', 'index.html') : path.join(here, '../pages/dist/index.html')
const webPreferences = { contextIsolation: true, nodeIntegration: false, sandbox: true }
let window
let view
let harness
let workspace
let secret
let closing = false

// The DSH view never gets a preload or access to the application IPC.
function handle(name, callback) {
  ipcMain.handle(name, (event, ...args) => {
    if (closing || !window || event.sender !== window.webContents ||
        event.senderFrame !== window.webContents.mainFrame ||
        event.senderFrame.url.split('#')[0] !== pathToFileURL(index).href) {
      throw new Error('Untrusted application frame')
    }
    return callback(...args)
  })
}

function secretPath(id) {
  if (typeof id !== 'string' || !/^[a-zA-Z0-9_-]{1,100}$/.test(id)) throw new Error('Invalid provider ID')
  return path.join(app.getPath('userData'), 'credentials', 'provider-' + id)
}
function checkEncryption() {
  if (!safeStorage.isEncryptionAvailable() ||
      (process.platform === 'linux' && safeStorage.getSelectedStorageBackend() === 'basic_text')) {
    throw new Error('系统密钥存储不可用，凭据仅供本次使用')
  }
}
handle('secrets:read', async id => {
  const target = secretPath(id)
  try {
    const encrypted = await readFile(target)
    checkEncryption()
    return safeStorage.decryptString(encrypted)
  } catch (error) {
    if (error.code === 'ENOENT') return null
    throw new Error('无法解锁系统凭据')
  }
})
handle('secrets:write', async (id, value) => {
  const target = secretPath(id)
  if (value === null) return rm(target, { force: true })
  if (typeof value !== 'string' || value.length > 8192) throw new Error('Invalid credential')
  checkEncryption()
  const temp = target + '.' + randomUUID()
  await mkdir(path.dirname(target), { recursive: true, mode: 0o700 })
  try {
    await writeFile(temp, safeStorage.encryptString(value), { mode: 0o600, flag: 'wx' })
    await rename(temp, target)
  } finally {
    await rm(temp, { force: true })
  }
})

function restrict(contents, origin) {
  contents.setWindowOpenHandler(({ url }) => {
    try {
      const target = new URL(url)
      if (target.protocol === 'https:' && !target.username && !target.password &&
          !target.searchParams.has('token')) void shell.openExternal(target.href).catch(() => {})
    } catch { /* malformed link */ }
    return { action: 'deny' }
  })
  for (const event of ['will-navigate', 'will-redirect']) {
    contents.on(event, (navigation, url) => {
      if (!origin || new URL(url).origin !== origin) navigation.preventDefault()
    })
  }
}

function positionHarness() {
  if (!view || !window) return
  const [width, height] = window.getContentSize()
  view.setBounds({ x: 0, y: 56, width, height: Math.max(height - 56, 0) })
}

function destroyView() {
  if (!view) return
  window?.contentView.removeChildView(view)
  if (!view.webContents.isDestroyed()) view.webContents.close()
  view = undefined
}
async function stopHarness() {
  destroyView()
  const running = harness
  harness = undefined
  secret = undefined
  await running?.close()
}

function host() {
  if (!harness) throw new Error('请先启动工作区')
  return harness
}
async function showHarness(sessionId) {
  const running = host()
  if (sessionId) {
    if (typeof sessionId !== 'string' || !/^[a-zA-Z0-9_-]{1,256}$/.test(sessionId)) throw new Error('Invalid session')
    await running.status(sessionId)
  }
  const { url } = await running.start()
  if (running !== harness || !window) throw new Error('工作区已关闭')
  if (!view || view.webContents.isDestroyed()) {
    view = new WebContentsView({ webPreferences: { ...webPreferences, partition: 'harness-' + randomUUID() } })
    const current = view
    const { webContents } = view
    restrict(webContents, new URL(url).origin)
    webContents.session.setPermissionRequestHandler((_contents, _permission, callback) => callback(false))
    webContents.session.setPermissionCheckHandler(() => false)
    window.contentView.addChildView(current)
    positionHarness()
    try {
      await webContents.loadURL(url)
      if (current !== view) throw new Error('关闭')
      webContents.navigationHistory.clear()
    } catch {
      if (current === view) destroyView()
      throw new Error('无法加载 Harness 工作台')
    }
  }
  view.setVisible(true)
  view.webContents.focus()
  // The upstream Web client exposes a stable session row in its workspace tree.
  // Navigation is best effort when a row is virtualized or its workspace collapsed.
  if (sessionId) {
    void view.webContents.executeJavaScript(`(() => {
      const key = ${JSON.stringify('session:' + sessionId)}
      const select = () => {
        const row = document.querySelector('[data-row-key="' + key + '"]')
        if (!row) return false
        row.click()
        return true
      }
      window.__botSelection?.disconnect()
      if (select()) return
      const observer = new MutationObserver(() => { if (select()) observer.disconnect() })
      window.__botSelection = observer
      observer.observe(document.body, {childList:true, subtree:true})
      setTimeout(() => observer.disconnect(), 8000)
    })()`).catch(() => {})
  }
}

// Serialize startup, switching and shutdown so no two Hosts share one DSH_HOME.
let lifecycle = Promise.resolve()
function exclusive(operation) {
  const result = lifecycle.then(operation)
  lifecycle = result.catch(() => {})
  return result
}
handle('workspace:choose', () => exclusive(async () => {
  const result = await dialog.showOpenDialog(window, { properties: ['openDirectory', 'createDirectory'] })
  if (result.canceled) return null
  const selected = await realpath(result.filePaths[0])
  if (workspace !== selected) await stopHarness()
  workspace = selected
  return workspace
}))
handle('workspace:start', value => exclusive(async () => {
  if (typeof value !== 'string' || value.trim().length < 8 || value.length > 8192) {
    throw new Error('请先在设置中填写 DeepSeek API Key')
  }
  if (!workspace) throw new Error('请先选择项目目录')
  if (harness && secret !== value) await stopHarness()
  if (!harness) {
    const resources = path.join(app.isPackaged ? process.resourcesPath : here, 'dsh')
    harness = createHarnessHost({
      home: path.join(app.getPath('userData'), 'harness'),
      cwd: workspace, apiKey: value,
      nodeBin: path.join(resources, ...(process.platform === 'win32' ? ['node.exe'] : ['bin', 'node'])),
      dshBin: path.join(resources, 'node_modules', '@deepseek-ai', 'dsh', 'lib', 'bin.js'),
      pluginPath: path.join(resources, 'harness-plugin.mjs'),
    })
    secret = value
  }
  try {
    await harness.start()
  } catch {
    await stopHarness()
    throw new Error('无法启动内置 Harness，请检查工作区或重新安装桌面端')
  }
}))
handle('workspace:show', showHarness)
handle('workspace:hide', () => { view?.setVisible(false); window.webContents.focus() })
handle('workspace:close', () => exclusive(stopHarness))
for (const method of ['run', 'status', 'stop', 'respond', 'schedules', 'addSchedule', 'removeSchedule']) {
  handle('workspace:' + method, (...args) => host()[method](...args))
}

function createWindow() {
  if (!existsSync(index)) throw new Error('The web app is missing. Build it in GitHub Actions first.')
  window = new BrowserWindow({
    width: 1420, height: 930, minWidth: 820, minHeight: 620,
    title: 'DeepSeek Bot',
    webPreferences: { ...webPreferences, preload: path.join(here, 'preload.cjs') },
  })
  restrict(window.webContents)
  void window.loadFile(index)
  window.on('resize', positionHarness)
  window.on('close', destroyView)
  window.on('closed', () => { window = undefined })
  window.webContents.on('did-start-loading', () => { view?.setVisible(false) })
}

app.whenReady().then(() => {
  createWindow()
  app.on('activate', () => { if (!window) createWindow() })
})
app.on('before-quit', event => {
  event.preventDefault()
  if (closing) return
  closing = true
  void exclusive(stopHarness).finally(() => app.exit(0))
})
app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit()
})
