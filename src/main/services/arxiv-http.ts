import type { DiscoverySort } from '@shared/types'
import { parsePaperIdentifier } from './identifier-parser'

const ARXIV_USER_AGENT = 'PaperLens/0.2 (mailto:paperlens@local.app)'
const DEFAULT_ARXIV_TIMEOUT_MS = 14000
const MIN_ARXIV_INTERVAL_MS = 1200

let lastArxivRequestAt = 0

export class ArxivRateLimitError extends Error {
  readonly status = 429

  constructor(message = 'arXiv 请求触发限流 (429)') {
    super(message)
    this.name = 'ArxivRateLimitError'
  }
}

export interface ArxivRetryOptions {
  maxRetries?: number
  baseDelayMs?: number
  timeoutMs?: number
  minIntervalMs?: number
  sleep?: (ms: number) => Promise<void>
}

const defaultSleep = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms))

/**
 * Builds a properly formatted arXiv API query URL:
 * - Direct arXiv IDs use `id_list=` for instant exact lookup.
 * - Multi-word queries are tokenized into Lucene `all:w1+AND+all:w2` so arXiv never stalls/times out.
 */
export function buildArxivSearchUrl(
  rawQuery: string,
  sort: DiscoverySort = 'relevance',
  limit = 15
): string {
  const trimmed = rawQuery.trim()
  const parsedId = parsePaperIdentifier(trimmed)
  if (parsedId?.kind === 'arxiv') {
    return `https://export.arxiv.org/api/query?id_list=${encodeURIComponent(parsedId.id)}`
  }

  const sanitized = trimmed
    .replace(/[:"()[\]{},;!?/\\]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  const tokens = sanitized
    .split(' ')
    .map((t) => t.trim())
    .filter((t) => t.length > 0 && !/^(?:AND|OR|ANDNOT)$/i.test(t))
    .slice(0, 8)

  const searchExpr =
    tokens.length <= 1
      ? `all:${encodeURIComponent(tokens[0] || trimmed)}`
      : tokens.map((tok) => `all:${encodeURIComponent(tok)}`).join('+AND+')

  const sortBy = sort === 'recent' ? 'submittedDate' : 'relevance'
  return `https://export.arxiv.org/api/query?search_query=${searchExpr}&start=0&max_results=${limit}&sortBy=${sortBy}&sortOrder=descending`
}

function parseRetryAfterMs(headerVal: string | null): number | null {
  if (!headerVal) return null
  const secs = Number.parseFloat(headerVal.trim())
  if (!Number.isFinite(secs) || secs <= 0) return null
  return Math.max(800, Math.min(3500, Math.round(secs * 1000)))
}

/**
 * Fetches an arXiv API URL with lightweight polite spacing and short backoff retries
 * on HTTP 429 / 503 or transient network timeouts.
 */
export async function fetchArxivWithRetry(
  url: string,
  options: ArxivRetryOptions = {}
): Promise<Response> {
  const maxRetries = options.maxRetries ?? 2
  const baseDelayMs = options.baseDelayMs ?? 1500
  const timeoutMs = options.timeoutMs ?? DEFAULT_ARXIV_TIMEOUT_MS
  const minIntervalMs = options.minIntervalMs ?? MIN_ARXIV_INTERVAL_MS
  const sleep = options.sleep ?? defaultSleep

  let lastError: unknown = null

  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    // Polite spacing between consecutive arXiv calls
    const now = Date.now()
    const elapsed = now - lastArxivRequestAt
    if (lastArxivRequestAt > 0 && elapsed < minIntervalMs && minIntervalMs > 0) {
      await sleep(minIntervalMs - elapsed)
    }
    lastArxivRequestAt = Date.now()

    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), timeoutMs)
    try {
      const res = await fetch(url, {
        headers: { 'User-Agent': ARXIV_USER_AGENT },
        signal: controller.signal
      })
      clearTimeout(timer)

      if (res.ok) {
        return res
      }

      if (res.status === 429 || res.status === 503) {
        const retryAfterMs = parseRetryAfterMs(res.headers.get('retry-after'))
        const backoffMs = retryAfterMs ?? Math.min(3500, baseDelayMs * (attempt + 1))
        lastError =
          res.status === 429
            ? new ArxivRateLimitError('arXiv 请求触发限流 (429)')
            : new Error(`arXiv 服务暂时不可用 (${res.status})`)
        if (attempt < maxRetries) {
          await sleep(backoffMs)
          continue
        }
        throw lastError
      }

      throw new Error(`arXiv 请求失败 (${res.status})`)
    } catch (err) {
      clearTimeout(timer)
      if (err instanceof ArxivRateLimitError) {
        throw err
      }
      lastError = err
      if (attempt < maxRetries) {
        const backoffMs = Math.min(3000, baseDelayMs * (attempt + 1))
        await sleep(backoffMs)
        continue
      }
      throw err
    }
  }

  throw lastError ?? new Error('arXiv 请求失败')
}
