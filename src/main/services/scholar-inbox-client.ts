import type {
  DiscoveryPaperItem,
  ScholarInboxCollection,
  ScholarInboxLoginResult,
  ScholarInboxSearchMode,
  ScholarInboxStatus
} from '@shared/types'
import type { PaperLensDatabase } from '../db/database'
import { extractArxivIdFromUrlOrString } from './paper-discovery'

export const SCHOLAR_INBOX_API_BASE = 'https://api.scholar-inbox.com'
export const SCHOLAR_INBOX_WEB_BASE = 'https://www.scholar-inbox.com'

const REQUEST_TIMEOUT_MS = 15000
const USER_AGENT = 'PaperLens/1.0 (ScholarInboxPlugin)'

export interface ScholarInboxCookie {
  name: string
  value: string
  domain?: string
  path?: string
  expires?: number | null
  secure?: boolean
  httpOnly?: boolean
}

export class ScholarInboxError extends Error {
  readonly statusCode?: number
  readonly sessionExpired: boolean

  constructor(message: string, options?: { statusCode?: number; sessionExpired?: boolean }) {
    super(message)
    this.name = 'ScholarInboxError'
    this.statusCode = options?.statusCode
    this.sessionExpired = Boolean(options?.sessionExpired)
  }
}

export interface ScholarInboxClientOptions {
  apiBase?: string
  fetchImpl?: typeof fetch
  sleepImpl?: (ms: number) => Promise<void>
  maxRetries?: number
}

export type ParsedMagicLoginInput =
  | { kind: 'sha-key'; shaKey: string }
  | { kind: 'magic-url'; url: string }

function isAllowedScholarInboxHost(hostname: string): boolean {
  const lower = hostname.trim().toLowerCase()
  return lower === 'scholar-inbox.com' || lower.endsWith('.scholar-inbox.com')
}

/**
 * Validates and extracts a Scholar Inbox sha_key or official magic login URL.
 * Rejects non-https and non-scholar-inbox.com hosts to prevent SSRF.
 */
export function extractShaKeyFromInput(rawInput: string): ParsedMagicLoginInput {
  const trimmed = (rawInput ?? '').trim()
  if (!trimmed) {
    throw new ScholarInboxError('请粘贴 Scholar Inbox 登录链接或 sha_key')
  }

  if (/^https?:\/\//i.test(trimmed)) {
    let parsed: URL
    try {
      parsed = new URL(trimmed)
    } catch {
      throw new ScholarInboxError('登录链接格式无效，请粘贴完整的 Scholar Inbox 登录 URL')
    }
    if (parsed.protocol !== 'https:') {
      throw new ScholarInboxError('仅支持安全的 HTTPS Scholar Inbox 登录链接')
    }
    if (!isAllowedScholarInboxHost(parsed.hostname)) {
      throw new ScholarInboxError('仅支持 scholar-inbox.com 官方域名的登录链接')
    }

    const fromQuery = parsed.searchParams.get('sha_key')?.trim()
    if (fromQuery) {
      return { kind: 'sha-key', shaKey: fromQuery }
    }
    const pathMatch = parsed.pathname.match(/\/(?:api\/)?login\/([A-Za-z0-9._-]{8,256})\/?$/i)
    if (pathMatch?.[1]) {
      return { kind: 'sha-key', shaKey: pathMatch[1] }
    }
    return { kind: 'magic-url', url: parsed.toString() }
  }

  // Allow direct sha_key paste
  if (/^[A-Za-z0-9._-]{8,256}$/.test(trimmed)) {
    return { kind: 'sha-key', shaKey: trimmed }
  }

  throw new ScholarInboxError(
    '无法识别该登录链接。请复制 Scholar Inbox 邮件或网页中包含 sha_key= 的完整登录链接'
  )
}

export function parseSetCookieHeaders(headers: Headers): ScholarInboxCookie[] {
  let rawLines: string[] = []
  const headersWithGetSetCookie = headers as Headers & { getSetCookie?: () => string[] }
  if (typeof headersWithGetSetCookie.getSetCookie === 'function') {
    rawLines = headersWithGetSetCookie.getSetCookie()
  } else {
    const combined = headers.get('set-cookie')
    if (combined) {
      // Split combined Set-Cookie headers safely without splitting Expires=Wed, 21 Oct ...
      rawLines = combined.split(/,(?=\s*[A-Za-z0-9_.-]+=)/)
    }
  }

  const parsed: ScholarInboxCookie[] = []
  for (const line of rawLines) {
    const parts = line
      .split(';')
      .map((p) => p.trim())
      .filter(Boolean)
    if (parts.length === 0) continue
    const eqIdx = parts[0].indexOf('=')
    if (eqIdx <= 0) continue
    const name = parts[0].slice(0, eqIdx).trim()
    const value = parts[0].slice(eqIdx + 1).trim()
    if (!name) continue

    const cookie: ScholarInboxCookie = { name, value, path: '/' }
    for (const attr of parts.slice(1)) {
      const attrEq = attr.indexOf('=')
      const attrKey = (attrEq >= 0 ? attr.slice(0, attrEq) : attr).trim().toLowerCase()
      const attrVal = attrEq >= 0 ? attr.slice(attrEq + 1).trim() : ''
      if (attrKey === 'domain' && attrVal) cookie.domain = attrVal
      else if (attrKey === 'path' && attrVal) cookie.path = attrVal
      else if (attrKey === 'secure') cookie.secure = true
      else if (attrKey === 'httponly') cookie.httpOnly = true
      else if (attrKey === 'expires' && attrVal) {
        const ts = Date.parse(attrVal)
        if (Number.isFinite(ts)) cookie.expires = Math.floor(ts / 1000)
      }
    }
    parsed.push(cookie)
  }
  return parsed
}

export function mergeCookies(
  existing: ScholarInboxCookie[],
  incoming: ScholarInboxCookie[]
): ScholarInboxCookie[] {
  const byName = new Map<string, ScholarInboxCookie>()
  for (const c of existing) {
    if (c.name && c.value) byName.set(c.name, c)
  }
  for (const c of incoming) {
    if (!c.name) continue
    if (!c.value || c.value === '""') {
      byName.delete(c.name)
    } else {
      byName.set(c.name, c)
    }
  }
  return Array.from(byName.values())
}

function buildCookieHeader(cookies: ScholarInboxCookie[]): string {
  return cookies
    .filter((c) => c.name && c.value)
    .map((c) => `${c.name}=${c.value}`)
    .join('; ')
}

export function extractAccountLabelFromSessionInfo(data: unknown): string | null {
  if (!data || typeof data !== 'object') return null
  const obj = data as Record<string, unknown>
  const nestedUser =
    obj.user && typeof obj.user === 'object' ? (obj.user as Record<string, unknown>) : null

  const candidates = [
    obj.email,
    obj.user_email,
    obj.username,
    obj.name,
    obj.user_name,
    nestedUser?.email,
    nestedUser?.username,
    nestedUser?.name
  ]
  for (const val of candidates) {
    if (typeof val === 'string' && val.trim()) {
      return val.trim()
    }
  }
  if (obj.user_id !== undefined && obj.user_id !== null && String(obj.user_id).trim()) {
    return `UID ${String(obj.user_id).trim()}`
  }
  if (obj.is_logged_in === true || obj.authenticated === true || obj.logged_in === true) {
    return 'Scholar Inbox 用户'
  }
  return null
}

function isSessionInfoAuthenticated(data: unknown): boolean {
  if (!data || typeof data !== 'object') return false
  const obj = data as Record<string, unknown>
  if (obj.is_logged_in === false || obj.authenticated === false || obj.logged_in === false) {
    return false
  }
  if (
    obj.is_logged_in === true ||
    obj.authenticated === true ||
    obj.logged_in === true ||
    Boolean(extractAccountLabelFromSessionInfo(obj))
  ) {
    return true
  }
  // Some deployments return user profile keys directly when authenticated
  const authKeys = ['email', 'user_email', 'user_id', 'sha_key', 'username', 'first_name']
  return authKeys.some((k) => Boolean(obj[k]))
}

function parseAuthorsField(raw: unknown): string[] {
  if (Array.isArray(raw)) {
    const out: string[] = []
    for (const item of raw) {
      if (typeof item === 'string' && item.trim()) {
        out.push(item.trim())
      } else if (item && typeof item === 'object') {
        const rec = item as Record<string, unknown>
        const name = rec.name ?? rec.author ?? rec.display_name
        if (typeof name === 'string' && name.trim()) out.push(name.trim())
      }
    }
    return out
  }
  if (typeof raw === 'string' && raw.trim()) {
    return raw
      .split(/,\s*|\s+and\s+/i)
      .map((s) => s.trim())
      .filter(Boolean)
  }
  return []
}

function parseYearField(paper: Record<string, unknown>): number | null {
  for (const key of ['year', 'publication_year', 'conference_year']) {
    const val = paper[key]
    if (typeof val === 'number' && Number.isFinite(val) && val >= 1900 && val <= 2100) {
      return Math.round(val)
    }
    if (typeof val === 'string' && /^\d{4}$/.test(val.trim())) {
      return Number.parseInt(val.trim(), 10)
    }
  }

  const pubDate = paper.publication_date ?? paper.date ?? paper.published_date
  if (typeof pubDate === 'string') {
    const m = pubDate.match(/\b(19\d{2}|20\d{2})\b/)
    if (m) return Number.parseInt(m[1], 10)
  } else if (typeof pubDate === 'number' && Number.isFinite(pubDate)) {
    const ts = pubDate > 10_000_000_000 ? pubDate : pubDate * 1000
    const year = new Date(ts).getUTCFullYear()
    if (year >= 1900 && year <= 2100) return year
  }
  return null
}

function parseNumericField(paper: Record<string, unknown>, keys: string[]): number | null {
  for (const key of keys) {
    const val = paper[key]
    if (typeof val === 'number' && Number.isFinite(val)) return val
    if (typeof val === 'string' && val.trim()) {
      const parsed = Number(val.trim())
      if (Number.isFinite(parsed)) return parsed
    }
  }
  return null
}

function normalizeDoi(raw: unknown): string | null {
  if (typeof raw !== 'string') return null
  const cleaned = raw
    .trim()
    .replace(/^https?:\/\/(?:dx\.)?doi\.org\//i, '')
    .replace(/^doi:\s*/i, '')
    .trim()
  return /^10\.\d{4,9}\/.+/i.test(cleaned) ? cleaned : null
}

function extractArxivIdFromPaper(paper: Record<string, unknown>): string | null {
  const directCandidates = [paper.arxiv_id, paper.arxivId, paper.arxiv]
  for (const cand of directCandidates) {
    if (typeof cand !== 'string' || !cand.trim()) continue
    const fromUrl = extractArxivIdFromUrlOrString(cand)
    if (fromUrl) return fromUrl
    const raw = cand
      .trim()
      .replace(/^arxiv:\s*/i, '')
      .replace(/\.pdf$/i, '')
    if (/^(?:\d{4}\.\d{4,5}(?:v\d+)?|[a-z-]+\/\d{7}(?:v\d+)?)$/i.test(raw)) {
      return raw
    }
  }

  const urlCandidates = [
    paper.pdf_url,
    paper.pdfUrl,
    paper.url,
    paper.paper_url,
    paper.landing_url,
    paper.arxiv_url,
    paper.link,
    paper.doi
  ]
  for (const cand of urlCandidates) {
    if (typeof cand !== 'string' || !cand.trim()) continue
    const hit = extractArxivIdFromUrlOrString(cand)
    if (hit) return hit
  }
  return null
}

function normalizeTitleSlug(title: string): string {
  return title
    .toLowerCase()
    .replace(/[^a-z0-9\u4e00-\u9fa5]+/g, ' ')
    .trim()
    .slice(0, 96)
}

function extractRawPaperObjects(data: unknown): Array<Record<string, unknown>> {
  if (Array.isArray(data)) {
    return data.filter((d): d is Record<string, unknown> => Boolean(d && typeof d === 'object'))
  }
  if (!data || typeof data !== 'object') return []
  const obj = data as Record<string, unknown>

  for (const key of ['digest_df', 'papers', 'results', 'items', 'data']) {
    const val = obj[key]
    if (Array.isArray(val)) {
      return val.filter((d): d is Record<string, unknown> => Boolean(d && typeof d === 'object'))
    }
  }

  if (Array.isArray(obj.collections)) {
    const collected: Array<Record<string, unknown>> = []
    for (const col of obj.collections) {
      if (!col || typeof col !== 'object') continue
      const colObj = col as Record<string, unknown>
      for (const key of ['papers', 'digest_df', 'items']) {
        const val = colObj[key]
        if (Array.isArray(val)) {
          for (const item of val) {
            if (item && typeof item === 'object') {
              collected.push(item as Record<string, unknown>)
            }
          }
        }
      }
    }
    if (collected.length > 0) return collected
  }
  return []
}

export function normalizeScholarInboxPapers(
  rawPayload: unknown,
  alignedVia: DiscoveryPaperItem['alignedVia'] = 'digest'
): DiscoveryPaperItem[] {
  const rows = extractRawPaperObjects(rawPayload)
  const seenKeys = new Set<string>()
  const items: DiscoveryPaperItem[] = []

  for (const paper of rows) {
    const titleRaw = paper.title ?? paper.paper_title ?? paper.name
    const title = typeof titleRaw === 'string' ? titleRaw.replace(/\s+/g, ' ').trim() : ''
    if (!title) continue

    const scholarInboxIdRaw =
      paper.paper_id ?? paper.paperId ?? paper.id ?? paper.corpusid ?? paper.corpus_id
    const scholarInboxId =
      scholarInboxIdRaw !== undefined &&
      scholarInboxIdRaw !== null &&
      String(scholarInboxIdRaw).trim()
        ? String(scholarInboxIdRaw).trim()
        : null

    const arxivId = extractArxivIdFromPaper(paper)
    const externalIds =
      paper.externalIds && typeof paper.externalIds === 'object'
        ? (paper.externalIds as Record<string, unknown>)
        : null
    const doi = normalizeDoi(paper.doi ?? externalIds?.DOI ?? externalIds?.doi)

    const rawPdfUrl =
      typeof paper.pdf_url === 'string' && paper.pdf_url.trim()
        ? paper.pdf_url.trim()
        : typeof paper.pdfUrl === 'string' && paper.pdfUrl.trim()
          ? paper.pdfUrl.trim()
          : null
    const pdfUrl = rawPdfUrl || (arxivId ? `https://arxiv.org/pdf/${arxivId}.pdf` : null)

    const rawLandingUrl =
      [paper.url, paper.paper_url, paper.landing_url, paper.link].find(
        (u): u is string => typeof u === 'string' && /^https?:\/\//i.test(u.trim())
      ) ?? null
    const landingUrl =
      rawLandingUrl ||
      (arxivId
        ? `https://arxiv.org/abs/${arxivId}`
        : scholarInboxId
          ? `${SCHOLAR_INBOX_WEB_BASE}/paper/${encodeURIComponent(scholarInboxId)}`
          : null)

    const cleanArxiv = arxivId ? arxivId.toLowerCase().replace(/v\d+$/i, '') : null
    const key = cleanArxiv
      ? `arxiv:${cleanArxiv}`
      : doi
        ? `doi:${doi.toLowerCase()}`
        : scholarInboxId
          ? `si:${scholarInboxId}`
          : `si-title:${normalizeTitleSlug(title)}`

    if (seenKeys.has(key)) continue
    seenKeys.add(key)

    const abstractRaw = paper.abstract ?? paper.summary ?? paper.tldr ?? ''
    const abstract = typeof abstractRaw === 'string' ? abstractRaw.replace(/\s+/g, ' ').trim() : ''
    const venueRaw = paper.venue ?? paper.conference ?? paper.journal ?? paper.category ?? null
    const venue = typeof venueRaw === 'string' && venueRaw.trim() ? venueRaw.trim() : null

    const citationCount = parseNumericField(paper, [
      'citation_count',
      'citationCount',
      'citations',
      'num_citations'
    ])
    const relevanceScore = parseNumericField(paper, [
      'ranking_score',
      'score',
      'relevance_score',
      'relevance',
      'similarity_score',
      'similarity'
    ])
    const hypeScore = parseNumericField(paper, ['hype', 'hype_score', 'trending_score'])
    const bookmarked = Boolean(
      paper.bookmarked ?? paper.is_bookmarked ?? paper.isBookmarked ?? false
    )

    items.push({
      key,
      title,
      authors: parseAuthorsField(paper.authors ?? paper.author ?? paper.authorNames),
      year: parseYearField(paper),
      venue,
      citationCount: citationCount !== null ? Math.max(0, Math.round(citationCount)) : null,
      abstract,
      arxivId,
      doi,
      pdfUrl,
      landingUrl,
      sources: arxivId ? ['scholar-inbox', 'arxiv'] : ['scholar-inbox'],
      scholarInboxId,
      relevanceScore,
      hypeScore,
      bookmarked,
      alignedVia
    })
  }

  return items
}

export function extractCollectionsFromPayload(data: unknown): ScholarInboxCollection[] {
  const out: ScholarInboxCollection[] = []
  const seen = new Set<string>()

  const pushCol = (id: string, name: string, paperCount?: number | null) => {
    const cleanName = name.trim()
    const cleanId = id.trim()
    if (!cleanName || !cleanId) return
    const key = `${cleanId}::${cleanName.toLowerCase()}`
    if (seen.has(key)) return
    seen.add(key)
    out.push({
      id: cleanId,
      name: cleanName,
      paperCount: typeof paperCount === 'number' && Number.isFinite(paperCount) ? paperCount : null,
      isBookmarks: cleanName.toLowerCase() === 'bookmarks'
    })
  }

  const scanList = (list: unknown[]) => {
    for (const item of list) {
      if (!item || typeof item !== 'object') continue
      const rec = item as Record<string, unknown>
      const name = String(rec.name ?? rec.collection_name ?? '').trim()
      const idVal = rec.id ?? rec.collection_id
      const id = idVal !== undefined && idVal !== null ? String(idVal).trim() : ''
      const count = parseNumericField(rec, ['paper_count', 'count', 'num_papers'])
      if (name && id) {
        pushCol(id, name, count)
      }
    }
  }

  if (Array.isArray(data)) {
    scanList(data)
  } else if (data && typeof data === 'object') {
    const obj = data as Record<string, unknown>
    for (const key of ['collections', 'expanded_collections']) {
      const val = obj[key]
      if (Array.isArray(val)) scanList(val)
    }
    const mapping = obj.collection_names_to_ids_dict
    if (mapping && typeof mapping === 'object' && !Array.isArray(mapping)) {
      for (const [name, cid] of Object.entries(mapping as Record<string, unknown>)) {
        if (cid !== undefined && cid !== null) {
          pushCol(String(cid), name, null)
        }
      }
    }
  }

  // Put Bookmarks first, then alphabetical
  out.sort((a, b) => {
    if (a.isBookmarks && !b.isBookmarks) return -1
    if (!a.isBookmarks && b.isBookmarks) return 1
    return a.name.localeCompare(b.name, undefined, { sensitivity: 'base' })
  })
  return out
}

export class ScholarInboxClient {
  private readonly db: PaperLensDatabase
  private readonly apiBase: string
  private readonly fetchImpl: typeof fetch
  private readonly sleepImpl: (ms: number) => Promise<void>
  private readonly maxRetries: number
  private cachedBookmarksCollectionId: string | null = null

  constructor(db: PaperLensDatabase, options: ScholarInboxClientOptions = {}) {
    this.db = db
    this.apiBase = (options.apiBase || SCHOLAR_INBOX_API_BASE).replace(/\/+$/, '')
    this.fetchImpl = options.fetchImpl ?? fetch
    this.sleepImpl = options.sleepImpl ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)))
    this.maxRetries = options.maxRetries ?? 2
  }

  private async fetchWithTimeout(
    url: string,
    init: RequestInit,
    timeoutMs = REQUEST_TIMEOUT_MS
  ): Promise<Response> {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), timeoutMs)
    try {
      return await this.fetchImpl(url, {
        ...init,
        signal: controller.signal
      })
    } catch (err) {
      if (err instanceof Error && err.name === 'AbortError') {
        throw new ScholarInboxError('连接 Scholar Inbox 超时，请检查网络后重试')
      }
      throw new ScholarInboxError(
        `无法连接 Scholar Inbox：${err instanceof Error ? err.message : String(err)}`
      )
    } finally {
      clearTimeout(timer)
    }
  }

  private async requestWithCookies(
    method: 'GET' | 'POST',
    endpointOrUrl: string,
    cookies: ScholarInboxCookie[],
    options?: { json?: unknown; form?: Record<string, string>; allowUnauthenticated?: boolean }
  ): Promise<{ data: unknown; cookies: ScholarInboxCookie[]; status: number }> {
    const isAbsolute = /^https?:\/\//i.test(endpointOrUrl)
    const targetUrl = isAbsolute
      ? endpointOrUrl
      : `${this.apiBase}${endpointOrUrl.startsWith('/') ? '' : '/'}${endpointOrUrl}`

    let activeCookies = [...cookies]
    let retries = 0

    while (true) {
      const headers: Record<string, string> = {
        'User-Agent': USER_AGENT,
        Accept: 'application/json, text/plain, */*'
      }
      const cookieHeader = buildCookieHeader(activeCookies)
      if (cookieHeader) {
        headers.Cookie = cookieHeader
      }

      let body: string | undefined
      if (options?.json !== undefined) {
        headers['Content-Type'] = 'application/json'
        body = JSON.stringify(options.json)
      } else if (options?.form !== undefined) {
        headers['Content-Type'] = 'application/x-www-form-urlencoded'
        body = new URLSearchParams(options.form).toString()
      }

      const resp = await this.fetchWithTimeout(targetUrl, {
        method,
        headers,
        body,
        redirect: 'manual'
      })

      const incomingCookies = parseSetCookieHeaders(resp.headers)
      if (incomingCookies.length > 0) {
        activeCookies = mergeCookies(activeCookies, incomingCookies)
      }

      // Detect logout redirect or unauthorized response
      const location = resp.headers.get('location') ?? ''
      if (resp.status >= 300 && resp.status < 400) {
        if (location.includes('/api/logout')) {
          throw new ScholarInboxError('Scholar Inbox 会话已失效，请重新登录', {
            statusCode: resp.status,
            sessionExpired: true
          })
        }
        // Follow safe intra-scholar-inbox redirects (e.g., magic login redirect)
        if (location) {
          const resolved = new URL(location, targetUrl)
          if (resolved.protocol === 'https:' && isAllowedScholarInboxHost(resolved.hostname)) {
            const nextResp = await this.fetchWithTimeout(resolved.toString(), {
              method: 'GET',
              headers: {
                'User-Agent': USER_AGENT,
                Accept: 'application/json, text/plain, */*',
                ...(buildCookieHeader(activeCookies)
                  ? { Cookie: buildCookieHeader(activeCookies) }
                  : {})
              },
              redirect: 'manual'
            })
            const nextCookies = parseSetCookieHeaders(nextResp.headers)
            if (nextCookies.length > 0) {
              activeCookies = mergeCookies(activeCookies, nextCookies)
            }
            const nextText = await nextResp.text().catch(() => '')
            let nextData: unknown = nextText
            try {
              nextData = nextText ? JSON.parse(nextText) : null
            } catch {
              // Keep raw text
            }
            return { data: nextData, cookies: activeCookies, status: nextResp.status }
          }
        }
      }

      if (resp.status === 429 && retries < this.maxRetries) {
        await this.sleepImpl(800 * Math.pow(2, retries))
        retries += 1
        continue
      }

      if (resp.status === 401 || resp.status === 403) {
        throw new ScholarInboxError('Scholar Inbox 未登录或会话已过期，请重新登录', {
          statusCode: resp.status,
          sessionExpired: true
        })
      }

      const rawText = await resp.text().catch(() => '')
      if (resp.status >= 400) {
        throw new ScholarInboxError(
          `Scholar Inbox 请求失败（HTTP ${resp.status}）${rawText ? `：${rawText.slice(0, 140)}` : ''}`,
          { statusCode: resp.status }
        )
      }

      let data: unknown = rawText
      if (rawText) {
        try {
          data = JSON.parse(rawText)
        } catch {
          // Keep plain text when server returns non-JSON
        }
      }
      return { data, cookies: activeCookies, status: resp.status }
    }
  }

  private async requestAuthenticated(
    method: 'GET' | 'POST',
    endpoint: string,
    options?: { json?: unknown; form?: Record<string, string> }
  ): Promise<unknown> {
    const session = this.db.getScholarInboxSession()
    if (session.cookies.length === 0) {
      throw new ScholarInboxError('尚未连接 Scholar Inbox 账号，请先登录', {
        statusCode: 401,
        sessionExpired: true
      })
    }

    const { data, cookies } = await this.requestWithCookies(
      method,
      endpoint,
      session.cookies,
      options
    )
    // Persist refreshed cookies if server rotated them
    if (cookies.length > 0 && buildCookieHeader(cookies) !== buildCookieHeader(session.cookies)) {
      this.db.saveScholarInboxSession({
        cookies,
        accountLabel: session.accountLabel,
        updatedAt: Date.now()
      })
    }
    return data
  }

  private async postFirstCandidate(
    endpoints: string[],
    payload: Record<string, unknown>
  ): Promise<unknown> {
    let lastError: unknown = null
    for (const endpoint of endpoints) {
      try {
        return await this.requestAuthenticated('POST', endpoint, { json: payload })
      } catch (err) {
        if (err instanceof ScholarInboxError && err.sessionExpired) throw err
        lastError = err
      }
      try {
        const form: Record<string, string> = {}
        for (const [k, v] of Object.entries(payload)) {
          if (v !== undefined && v !== null) form[k] = String(v)
        }
        return await this.requestAuthenticated('POST', endpoint, { form })
      } catch (err) {
        if (err instanceof ScholarInboxError && err.sessionExpired) throw err
        lastError = err
      }
    }
    throw lastError instanceof Error ? lastError : new ScholarInboxError('Scholar Inbox 写入请求失败')
  }

  async getStatus(verifyRemote = false): Promise<ScholarInboxStatus> {
    const session = this.db.getScholarInboxSession()
    if (session.cookies.length === 0) {
      return { connected: false, accountLabel: null, updatedAt: null }
    }
    if (!verifyRemote) {
      return {
        connected: true,
        accountLabel: session.accountLabel ?? 'Scholar Inbox 用户',
        updatedAt: session.updatedAt
      }
    }

    try {
      const info = await this.requestAuthenticated('GET', '/api/session_info')
      if (!isSessionInfoAuthenticated(info)) {
        return {
          connected: false,
          accountLabel: session.accountLabel,
          updatedAt: session.updatedAt,
          lastError: '会话已过期，请重新登录'
        }
      }
      const label = extractAccountLabelFromSessionInfo(info) ?? session.accountLabel ?? 'Scholar Inbox 用户'
      if (label !== session.accountLabel) {
        this.db.saveScholarInboxSession({
          cookies: session.cookies,
          accountLabel: label,
          updatedAt: Date.now()
        })
      }
      return {
        connected: true,
        accountLabel: label,
        updatedAt: session.updatedAt ?? Date.now()
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : '会话校验失败'
      const expired = err instanceof ScholarInboxError && err.sessionExpired
      return {
        connected: !expired,
        accountLabel: session.accountLabel,
        updatedAt: session.updatedAt,
        lastError: msg
      }
    }
  }

  async loginWithMagicLink(rawInput: string): Promise<ScholarInboxLoginResult> {
    const parsed = extractShaKeyFromInput(rawInput)
    const loginTarget =
      parsed.kind === 'sha-key'
        ? `/api/login/${encodeURIComponent(parsed.shaKey)}/`
        : parsed.url

    const loginRes = await this.requestWithCookies('GET', loginTarget, [])
    if (loginRes.cookies.length === 0) {
      throw new ScholarInboxError('未能从该登录链接获取到有效会话，请确认链接未过期')
    }
    return this.verifyAndSaveCookies(loginRes.cookies)
  }

  async verifyAndSaveCookies(cookies: ScholarInboxCookie[]): Promise<ScholarInboxLoginResult> {
    const normalized = mergeCookies([], cookies)
    if (normalized.length === 0) {
      throw new ScholarInboxError('未获取到有效会话 Cookie')
    }

    const sessionRes = await this.requestWithCookies('GET', '/api/session_info', normalized)
    if (!isSessionInfoAuthenticated(sessionRes.data)) {
      throw new ScholarInboxError('Scholar Inbox 登录状态未生效或链接已失效，请重新获取登录链接', {
        statusCode: 401,
        sessionExpired: true
      })
    }

    const accountLabel =
      extractAccountLabelFromSessionInfo(sessionRes.data) ?? 'Scholar Inbox 用户'
    const updatedAt = Date.now()
    this.db.saveScholarInboxSession({
      cookies: sessionRes.cookies,
      accountLabel,
      updatedAt
    })

    return {
      ok: true,
      status: {
        connected: true,
        accountLabel,
        updatedAt
      },
      message: `已连接 Scholar Inbox（${accountLabel}）`
    }
  }

  async probeCookiesAuthenticated(
    cookies: ScholarInboxCookie[]
  ): Promise<{ ok: boolean; accountLabel: string | null; cookies: ScholarInboxCookie[] }> {
    const normalized = mergeCookies([], cookies)
    if (normalized.length === 0) return { ok: false, accountLabel: null, cookies: [] }
    try {
      const res = await this.requestWithCookies('GET', '/api/session_info', normalized)
      if (!isSessionInfoAuthenticated(res.data)) {
        return { ok: false, accountLabel: null, cookies: res.cookies }
      }
      return {
        ok: true,
        accountLabel: extractAccountLabelFromSessionInfo(res.data) ?? 'Scholar Inbox 用户',
        cookies: res.cookies
      }
    } catch {
      return { ok: false, accountLabel: null, cookies: normalized }
    }
  }

  logout(): ScholarInboxStatus {
    this.cachedBookmarksCollectionId = null
    this.db.clearScholarInboxSession()
    return { connected: false, accountLabel: null, updatedAt: null }
  }

  async getDigest(date?: string | null): Promise<{ items: DiscoveryPaperItem[]; date: string | null }> {
    const cleanDate = date?.trim() || ''
    const endpoint = cleanDate ? `/api/?date=${encodeURIComponent(cleanDate)}` : '/api/'
    const raw = await this.requestAuthenticated('GET', endpoint)
    const items = normalizeScholarInboxPapers(raw, 'digest')
    let resolvedDate: string | null = cleanDate || null
    if (!resolvedDate && raw && typeof raw === 'object') {
      const obj = raw as Record<string, unknown>
      const d = obj.date ?? obj.digest_date ?? obj.current_date
      if (typeof d === 'string' && d.trim()) resolvedDate = d.trim()
    }
    return { items, date: resolvedDate }
  }

  async getTrending(params?: {
    category?: string
    days?: number
    sort?: string
    asc?: boolean
  }): Promise<DiscoveryPaperItem[]> {
    const category = params?.category?.trim() || 'ALL'
    const days =
      typeof params?.days === 'number' && Number.isFinite(params.days)
        ? Math.max(1, Math.min(90, Math.round(params.days)))
        : 7
    const sort = params?.sort?.trim() || 'hype'
    const ascVal = params?.asc ? '1' : '0'
    const endpoint = `/api/trending?column=${encodeURIComponent(sort)}&category=${encodeURIComponent(category)}&ascending=${ascVal}&dates=${days}`
    const raw = await this.requestAuthenticated('GET', endpoint)
    return normalizeScholarInboxPapers(raw, 'trending')
  }

  async search(params: {
    query: string
    mode: ScholarInboxSearchMode
    limit?: number
    offset?: number
  }): Promise<DiscoveryPaperItem[]> {
    // Scholar Inbox /api/search enforces <= 3000 characters on `q`
    const cleanQuery = params.query.trim().slice(0, 2800)
    if (!cleanQuery) return []
    const limit =
      typeof params.limit === 'number' && Number.isFinite(params.limit)
        ? Math.max(1, Math.min(50, Math.round(params.limit)))
        : 20
    const page =
      typeof params.offset === 'number' && Number.isFinite(params.offset)
        ? Math.max(0, Math.round(params.offset))
        : 0

    const apiMode = params.mode === 'semantic' ? 'semantic' : 'text'
    const raw = await this.requestAuthenticated('POST', '/api/search', {
      json: {
        q: cleanQuery,
        mode: apiMode,
        include: ['papers'],
        page
      }
    })
    const items = normalizeScholarInboxPapers(
      raw,
      params.mode === 'semantic' ? 'semantic' : 'search'
    )
    return items.slice(0, limit)
  }

  async getSimilarPapers(paperId: string, limit = 12): Promise<DiscoveryPaperItem[]> {
    const pid = paperId.trim()
    if (!pid) return []
    const raw = await this.requestAuthenticated(
      'GET',
      `/api/get_similar_papers?paper_id=${encodeURIComponent(pid)}`
    )
    return normalizeScholarInboxPapers(raw, 'semantic').slice(0, Math.max(1, Math.min(30, limit)))
  }

  async listCollections(): Promise<ScholarInboxCollection[]> {
    const endpoints = [
      '/api/get_all_user_collections',
      '/api/get_expanded_collections',
      '/api/collections'
    ]
    let lastErr: unknown = null
    for (const ep of endpoints) {
      try {
        const raw = await this.requestAuthenticated('GET', ep)
        const cols = extractCollectionsFromPayload(raw)
        if (cols.length > 0) return cols
      } catch (err) {
        if (err instanceof ScholarInboxError && err.sessionExpired) throw err
        lastErr = err
      }
    }
    if (lastErr instanceof ScholarInboxError) throw lastErr
    return []
  }

  async getCollectionPapers(collectionId: string): Promise<DiscoveryPaperItem[]> {
    const cid = collectionId.trim()
    if (!cid) return []
    try {
      const raw = await this.requestAuthenticated('POST', '/api/get_collections', {
        json: { collection_ids: [cid] }
      })
      return normalizeScholarInboxPapers(raw, 'collection')
    } catch (err) {
      if (err instanceof ScholarInboxError && err.sessionExpired) throw err
      const raw = await this.requestAuthenticated(
        'GET',
        `/api/collection-papers?collection_id=${encodeURIComponent(cid)}`
      )
      return normalizeScholarInboxPapers(raw, 'collection')
    }
  }

  private async resolveBookmarksCollectionId(): Promise<string> {
    if (this.cachedBookmarksCollectionId) return this.cachedBookmarksCollectionId
    const cols = await this.listCollections()
    const bm = cols.find((c) => c.isBookmarks || c.name.trim().toLowerCase() === 'bookmarks')
    if (bm?.id) {
      this.cachedBookmarksCollectionId = bm.id
      return bm.id
    }
    // Create Bookmarks collection if account does not have one yet
    const created = await this.createCollection('Bookmarks')
    this.cachedBookmarksCollectionId = created.id
    return created.id
  }

  async toggleBookmark(paperId: string, bookmarked: boolean): Promise<boolean> {
    const pid = paperId.trim()
    if (!pid) {
      throw new ScholarInboxError('该论文缺少 Scholar Inbox 编号，无法同步云端书签')
    }
    const collectionId = await this.resolveBookmarksCollectionId()
    const numericOrStrCid = /^\d+$/.test(collectionId)
      ? Number.parseInt(collectionId, 10)
      : collectionId
    const numericOrStrPid = /^\d+$/.test(pid) ? Number.parseInt(pid, 10) : pid

    if (bookmarked) {
      await this.requestAuthenticated('POST', '/api/add_paper_to_collection/', {
        json: {
          collection_id: numericOrStrCid,
          collection_name: 'Bookmarks',
          paper_id: numericOrStrPid
        }
      })
      return true
    }

    await this.requestAuthenticated('POST', '/api/remove_paper_from_collection/', {
      json: {
        collection_id: numericOrStrCid,
        paper_id: numericOrStrPid
      }
    })
    return false
  }

  async createCollection(name: string): Promise<ScholarInboxCollection> {
    const cleanName = name.trim()
    if (!cleanName) throw new ScholarInboxError('合集名称不能为空')
    const raw = await this.postFirstCandidate(
      ['/api/create_collection/'],
      { collection_name: cleanName }
    )
    const cols = extractCollectionsFromPayload(raw)
    const directHit = cols.find((c) => c.name.toLowerCase() === cleanName.toLowerCase())
    if (directHit) return directHit
    if (raw && typeof raw === 'object') {
      const obj = raw as Record<string, unknown>
      const idVal = obj.collection_id ?? obj.id
      if (idVal !== undefined && idVal !== null && String(idVal).trim() && String(idVal) !== '0') {
        return { id: String(idVal).trim(), name: cleanName }
      }
    }
    const refreshed = await this.listCollections()
    const hit = refreshed.find((c) => c.name.toLowerCase() === cleanName.toLowerCase())
    if (hit) return hit
    throw new ScholarInboxError(`已尝试创建合集「${cleanName}」，但未能获取合集 ID`)
  }

  async addPaperToCollection(
    collectionId: string,
    paperId: string,
    collectionName?: string
  ): Promise<void> {
    const cid = /^\d+$/.test(collectionId) ? Number.parseInt(collectionId, 10) : collectionId
    const pid = /^\d+$/.test(paperId) ? Number.parseInt(paperId, 10) : paperId
    await this.postFirstCandidate(['/api/add_paper_to_collection/'], {
      collection_id: cid,
      ...(collectionName ? { collection_name: collectionName } : {}),
      paper_id: pid
    })
  }

  async addPapersToCollectionBatch(
    collectionId: string,
    paperIds: string[],
    collectionName?: string
  ): Promise<void> {
    const cleanIds = paperIds.map((p) => p.trim()).filter(Boolean)
    if (cleanIds.length === 0) return
    const cid = /^\d+$/.test(collectionId) ? Number.parseInt(collectionId, 10) : collectionId
    const parsedIds = cleanIds.map((p) => (/^\d+$/.test(p) ? Number.parseInt(p, 10) : p))
    try {
      await this.requestAuthenticated('POST', '/api/add_batch_paper_to_collection/', {
        json: {
          collection_id: cid,
          paper_ids: parsedIds
        }
      })
    } catch (err) {
      if (err instanceof ScholarInboxError && err.sessionExpired) throw err
      // Fallback to individual adds if batch endpoint rejects payload
      for (const pid of cleanIds) {
        await this.addPaperToCollection(collectionId, pid, collectionName)
      }
    }
  }

  async getCollectionsSimilarPapers(
    collectionIds: string[],
    limit = 20
  ): Promise<DiscoveryPaperItem[]> {
    const cleanIds = collectionIds.map((id) => id.trim()).filter(Boolean)
    if (cleanIds.length === 0) return []

    const attempts: Array<() => Promise<unknown>> = [
      () =>
        this.requestAuthenticated('POST', '/api/get_collections_similar_papers/', {
          json: { collectionIds: cleanIds, p: 0, n_results: limit }
        }),
      () =>
        this.requestAuthenticated('POST', '/api/get_collections_similar_papers/', {
          json: { collection_ids: cleanIds, limit, offset: 0 }
        }),
      () =>
        this.requestAuthenticated('POST', '/api/get_collections_similar_papers/', {
          form: { collection_ids: cleanIds.join(','), limit: String(limit), offset: '0' }
        }),
      () =>
        this.requestAuthenticated(
          'GET',
          `/api/get_collections_similar_papers/?collection_id=${encodeURIComponent(cleanIds.join(','))}&limit=${limit}&offset=0`
        )
    ]

    for (const run of attempts) {
      try {
        const raw = await run()
        const parsed = normalizeScholarInboxPapers(raw, 'collection-similar')
        if (parsed.length > 0) return parsed
      } catch (err) {
        if (err instanceof ScholarInboxError && err.sessionExpired) throw err
      }
    }
    return []
  }
}
