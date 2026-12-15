import { BrowserWindow, session } from 'electron'
import type { ScholarInboxLoginResult } from '@shared/types'
import {
  SCHOLAR_INBOX_WEB_BASE,
  type ScholarInboxClient,
  type ScholarInboxCookie
} from './scholar-inbox-client'

const AUTH_PARTITION = 'scholar-inbox-auth'

let activeLoginWindow: BrowserWindow | null = null
let activeLoginPromise: Promise<ScholarInboxLoginResult> | null = null

function isSafeHttpsUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl)
    return parsed.protocol === 'https:'
  } catch {
    return false
  }
}

async function readScholarInboxCookies(
  ses: Electron.Session
): Promise<ScholarInboxCookie[]> {
  const all = await ses.cookies.get({})
  const relevant = all.filter((c) => {
    const d = (c.domain || '').toLowerCase().replace(/^\./, '')
    return d === 'scholar-inbox.com' || d.endsWith('.scholar-inbox.com')
  })
  return relevant.map((c) => ({
    name: c.name,
    value: c.value,
    domain: c.domain,
    path: c.path,
    expires: c.expirationDate ?? null,
    secure: c.secure,
    httpOnly: c.httpOnly
  }))
}

export async function openScholarInboxLoginWindow(params: {
  parentWindow: BrowserWindow | null
  client: ScholarInboxClient
}): Promise<ScholarInboxLoginResult> {
  if (activeLoginWindow && !activeLoginWindow.isDestroyed() && activeLoginPromise) {
    activeLoginWindow.focus()
    return activeLoginPromise
  }

  const ses = session.fromPartition(AUTH_PARTITION)
  await ses.clearStorageData().catch(() => {})

  activeLoginPromise = new Promise<ScholarInboxLoginResult>((resolve) => {
    let settled = false
    let checking = false
    let debounceTimer: ReturnType<typeof setTimeout> | null = null

    const win = new BrowserWindow({
      width: 980,
      height: 740,
      minWidth: 720,
      minHeight: 540,
      parent: params.parentWindow ?? undefined,
      title: '登录 Scholar Inbox（完成后将自动同步并关闭窗口）',
      autoHideMenuBar: true,
      webPreferences: {
        partition: AUTH_PARTITION,
        nodeIntegration: false,
        contextIsolation: true,
        sandbox: true
      }
    })
    activeLoginWindow = win

    const cleanupAndResolve = (result: ScholarInboxLoginResult) => {
      if (settled) return
      settled = true
      if (debounceTimer) {
        clearTimeout(debounceTimer)
        debounceTimer = null
      }
      ses.cookies.removeListener('changed', onCookieChanged)
      activeLoginWindow = null
      activeLoginPromise = null
      void ses.clearStorageData().catch(() => {})
      if (!win.isDestroyed()) {
        win.destroy()
      }
      resolve(result)
    }

    const probeSession = async (finalAttempt = false): Promise<boolean> => {
      if (settled || checking) return false
      checking = true
      try {
        const cookies = await readScholarInboxCookies(ses)
        if (cookies.length === 0) return false
        const probe = await params.client.probeCookiesAuthenticated(cookies)
        if (probe.ok) {
          const saved = await params.client.verifyAndSaveCookies(probe.cookies)
          cleanupAndResolve(saved)
          return true
        }
        return false
      } catch {
        return false
      } finally {
        checking = false
        if (finalAttempt && !settled) {
          const status = await params.client.getStatus(false)
          cleanupAndResolve({
            ok: false,
            canceled: true,
            status,
            message: '已取消登录'
          })
        }
      }
    }

    const scheduleProbe = () => {
      if (settled) return
      if (debounceTimer) clearTimeout(debounceTimer)
      debounceTimer = setTimeout(() => {
        void probeSession(false)
      }, 750)
    }

    const onCookieChanged = (_event: Electron.Event, cookie: Electron.Cookie) => {
      const domain = (cookie.domain || '').toLowerCase().replace(/^\./, '')
      if (domain === 'scholar-inbox.com' || domain.endsWith('.scholar-inbox.com')) {
        scheduleProbe()
      }
    }

    ses.cookies.on('changed', onCookieChanged)

    win.webContents.setWindowOpenHandler(({ url }) => {
      if (isSafeHttpsUrl(url) && !win.isDestroyed()) {
        void win.loadURL(url)
      }
      return { action: 'deny' }
    })

    win.webContents.on('will-navigate', (event, url) => {
      if (!isSafeHttpsUrl(url)) {
        event.preventDefault()
      }
    })

    win.webContents.on('did-finish-load', () => {
      scheduleProbe()
    })

    win.on('closed', () => {
      if (!settled) {
        void probeSession(true)
      }
    })

    void win.loadURL(`${SCHOLAR_INBOX_WEB_BASE}/login`)
  })

  return activeLoginPromise
}
