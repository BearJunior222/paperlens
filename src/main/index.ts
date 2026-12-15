import fs from 'fs'
import path from 'path'
import { app, BrowserWindow, dialog, Menu, nativeTheme, safeStorage, shell } from 'electron'
import { APP_BRAND_TITLE } from '@shared/brand'
import { PaperLensDatabase } from './db/database'
import { createHardenedCipher } from './services/secret-cipher'
import { PaperImporter } from './services/paper-importer'
import { BreakdownOrchestrator } from './services/breakdown-orchestrator'
import { PromptTraceLogger } from './services/prompt-trace-logger'
import { cleanupActivePythonProcesses } from './services/python-runner'
import { registerIpcHandlers } from './ipc/handlers'

let mainWindow: BrowserWindow | null = null
let db: PaperLensDatabase | null = null
let cleanupIpcHandlers: (() => void) | null = null

// Strict install-directory isolation (zero external/C-drive pollution):
// - Packaged mode stores ALL data (SQLite DB, PDFs, snips, extensions, backups, Chromium session/cache)
//   exclusively inside `<exeDir>/data`. Never falls back to %APPDATA% or any external directory.
// - Dev mode stores everything inside `<workspace>/.app-data`.
const workspaceRoot = path.resolve(__dirname, '../..')
const exeDir = path.dirname(app.getPath('exe'))
const dataRoot = app.isPackaged
  ? path.join(exeDir, 'data')
  : path.join(workspaceRoot, '.app-data')

function ensureWritableDataRoot(targetDir: string): boolean {
  try {
    fs.mkdirSync(targetDir, { recursive: true })
    const probe = path.join(targetDir, `.write-probe-${process.pid}`)
    fs.writeFileSync(probe, 'ok')
    fs.unlinkSync(probe)
    return true
  } catch {
    return false
  }
}

const dataRootWritable = ensureWritableDataRoot(dataRoot)
if (!dataRootWritable) {
  dialog.showErrorBox(
    '安装目录无写入权限',
    `当前安装目录没有写入权限：\n${exeDir}\n\n诡计之神熊二大人教你读论文（PaperLens）不会向安装目录以外（如系统盘 AppData）写入任何数据。\n请将整个 PaperLens 文件夹移动到可写目录（如 D:\\PaperLens 或用户目录）后再启动。`
  )
  app.exit(1)
}

const sessionDataDir = path.join(dataRoot, 'session')
const logsDir = path.join(dataRoot, 'logs')
if (dataRootWritable) {
  fs.mkdirSync(sessionDataDir, { recursive: true })
  fs.mkdirSync(logsDir, { recursive: true })
}
app.setPath('userData', dataRoot)
app.setPath('sessionData', sessionDataDir)
app.setPath('crashDumps', path.join(dataRoot, 'crashes'))
app.setPath('logs', logsDir)
if (process.platform === 'win32') {
  app.setAppUserModelId('com.paperlens.desktop')
}

function resolveAppIconPath(): string | undefined {
  const candidates = app.isPackaged
    ? [
        path.join(process.resourcesPath, 'icon.ico'),
        path.join(process.resourcesPath, 'icon.png')
      ]
    : [
        path.join(workspaceRoot, 'build', 'icon.ico'),
        path.join(workspaceRoot, 'build', 'icon.png')
      ]
  return candidates.find((p) => fs.existsSync(p))
}

function syncBundledExtensions(bundledRoot: string, targetDir: string): void {
  if (!fs.existsSync(bundledRoot)) return
  fs.mkdirSync(targetDir, { recursive: true })
  const entries = fs.readdirSync(bundledRoot, { withFileTypes: true })
  for (const entry of entries) {
    if (!entry.isDirectory()) continue
    const src = path.join(bundledRoot, entry.name)
    const dst = path.join(targetDir, entry.name)
    if (!fs.existsSync(dst)) {
      fs.cpSync(src, dst, { recursive: true })
    }
  }
}

// Cap Chromium HTTP disk cache at 20 MB so .app-data/Cache does not grow unbounded
app.commandLine.appendSwitch('disk-cache-size', String(20 * 1024 * 1024))

// Single-instance lock: prevents two instances from writing to the same SQLite file simultaneously
const gotSingleInstanceLock = app.requestSingleInstanceLock()
if (!gotSingleInstanceLock) {
  app.quit()
} else {
  app.on('second-instance', () => {
    if (mainWindow) {
      if (mainWindow.isMinimized()) mainWindow.restore()
      mainWindow.focus()
    }
  })
}

function createCipher() {
  let warned = false
  return createHardenedCipher(safeStorage, (reason) => {
    if (warned) return
    warned = true
    if (mainWindow && !mainWindow.isDestroyed()) {
      dialog.showMessageBox(mainWindow, {
        type: 'warning',
        title: '密钥安全存储提醒',
        message: '当前系统安全加密不可用',
        detail: `${reason}。程序不会以明文或 Base64 落盘保存密钥，重启后需重新填写。`
      }).catch(() => {})
    }
  })
}

function createWindow(): void {
  const isDark = nativeTheme.shouldUseDarkColors
  const appIcon = resolveAppIconPath()
  mainWindow = new BrowserWindow({
    width: 1440,
    height: 920,
    minWidth: 1080,
    minHeight: 700,
    ...(appIcon ? { icon: appIcon } : {}),
    backgroundColor: isDark ? '#131315' : '#ececef',
    titleBarStyle: process.platform === 'darwin' ? 'hiddenInset' : 'hidden',
    ...(process.platform !== 'darwin'
      ? {
          titleBarOverlay: {
            color: '#00000000',
            symbolColor: isDark ? '#f5f5f7' : '#1d1d1f',
            height: 44
          }
        }
      : {}),
    title: APP_BRAND_TITLE,
    webPreferences: {
      preload: path.join(__dirname, '../preload/index.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true
    }
  })

  mainWindow.on('page-title-updated', (event) => {
    event.preventDefault()
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.setTitle(APP_BRAND_TITLE)
    }
  })

  const isSafeExternalUrl = (rawUrl: string): boolean => {
    try {
      const parsed = new URL(rawUrl)
      return parsed.protocol === 'https:' || parsed.protocol === 'http:'
    } catch {
      return false
    }
  }

  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (isSafeExternalUrl(url)) {
      void shell.openExternal(url)
    }
    return { action: 'deny' }
  })

  mainWindow.webContents.on('will-navigate', (event, url) => {
    const devOrigin = process.env.ELECTRON_RENDERER_URL
      ? new URL(process.env.ELECTRON_RENDERER_URL).origin
      : null
    try {
      const parsed = new URL(url)
      const isAppOrigin =
        (devOrigin && parsed.origin === devOrigin) ||
        (!devOrigin && parsed.protocol === 'file:')
      if (isAppOrigin) return
    } catch {
      // Invalid URL: block navigation below
    }
    event.preventDefault()
    if (isSafeExternalUrl(url)) {
      void shell.openExternal(url)
    }
  })

  mainWindow.webContents.on('will-attach-webview', (event) => {
    event.preventDefault()
  })

  // Keep Electron UI shell zoom fixed at 100% so Ctrl+0 / Ctrl+= / Ctrl+- control PDF zoom directly
  mainWindow.webContents.setZoomFactor(1)
  void mainWindow.webContents.setVisualZoomLevelLimits(1, 1)

  if (process.env.ELECTRON_RENDERER_URL) {
    void mainWindow.loadURL(process.env.ELECTRON_RENDERER_URL)
  } else {
    void mainWindow.loadFile(path.join(__dirname, '../renderer/index.html'))
  }

  const onThemeUpdated = (): void => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      const dark = nativeTheme.shouldUseDarkColors
      mainWindow.setBackgroundColor(dark ? '#131315' : '#ececef')
      if (process.platform !== 'darwin' && typeof mainWindow.setTitleBarOverlay === 'function') {
        mainWindow.setTitleBarOverlay({
          color: '#00000000',
          symbolColor: dark ? '#f5f5f7' : '#1d1d1f',
          height: 44
        })
      }
    }
  }
  nativeTheme.on('updated', onThemeUpdated)

  mainWindow.on('closed', () => {
    nativeTheme.off('updated', onThemeUpdated)
    mainWindow = null
  })
}

app.whenReady().then(async () => {
  if (!gotSingleInstanceLock) return
  // Custom application menu omitting resetZoom / zoomIn / zoomOut so Ctrl+0 / Ctrl+= / Ctrl+-
  // are never intercepted by Chromium's default window zoom accelerators
  Menu.setApplicationMenu(
    Menu.buildFromTemplate([
      {
        label: 'Edit',
        submenu: [
          { role: 'undo' },
          { role: 'redo' },
          { type: 'separator' },
          { role: 'cut' },
          { role: 'copy' },
          { role: 'paste' },
          { role: 'selectAll' }
        ]
      },
      {
        label: 'View',
        submenu: [
          { role: 'reload' },
          { role: 'forceReload' },
          { role: 'toggleDevTools' },
          { type: 'separator' },
          { role: 'togglefullscreen' }
        ]
      },
      {
        label: 'Window',
        submenu: [{ role: 'minimize' }, { role: 'close' }]
      }
    ])
  )
  const dbPath = path.join(dataRoot, 'paperlens.db')
  db = new PaperLensDatabase(dbPath, createCipher())
  await db.init()

  const importer = new PaperImporter(db, dataRoot)
  const traceLogger = new PromptTraceLogger(path.join(dataRoot, 'logs', 'prompt-trace.jsonl'))
  const orchestrator = new BreakdownOrchestrator(db, importer, traceLogger, dataRoot)
  const extensionsDir = app.isPackaged
    ? path.join(dataRoot, 'extensions')
    : path.join(workspaceRoot, 'extensions')

  if (app.isPackaged) {
    syncBundledExtensions(path.join(process.resourcesPath, 'extensions'), extensionsDir)
  }

  const ipcHandle = registerIpcHandlers({
    getWindow: () => mainWindow,
    db,
    importer,
    orchestrator,
    dataRoot,
    extensionsDir
  })
  cleanupIpcHandlers = ipcHandle.cleanup

  createWindow()

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) {
      createWindow()
    }
  })
})

app.on('before-quit', () => {
  cleanupIpcHandlers?.()
  cleanupActivePythonProcesses()
  db?.close()
})

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') {
    app.quit()
  }
})
