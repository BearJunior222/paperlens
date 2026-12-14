export const DISCOVERY_TRANSLATE_CONCURRENCY = 3

export interface TranslationQueueSignal {
  aborted: boolean
}

export interface OrderedTranslationQueueOptions<T, R> {
  items: T[]
  getKey: (item: T) => string
  translateOne: (item: T) => Promise<R | null>
  concurrency?: number
  signal?: TranslationQueueSignal
  onItemStart?: (key: string, index: number) => void
  onItemReady?: (key: string, result: R, completedCount: number, totalCount: number) => void
  onItemError?: (key: string, error: unknown, completedCount: number, totalCount: number) => void
}

/**
 * Runs an asynchronous translation queue with bounded concurrency (default 2)
 * while committing/emitting results strictly in top-to-bottom index order (`0, 1, 2, ...`).
 * - First paper appears immediately as soon as index 0 finishes (no waiting for whole page).
 * - If item #1 finishes slightly ahead of #0, it buffers briefly and flushes right after #0.
 * - Single-item errors never stall subsequent items.
 * - Setting `signal.aborted = true` immediately stops launching new items and ignores late results.
 */
export async function runOrderedTranslationQueue<T, R>(
  options: OrderedTranslationQueueOptions<T, R>
): Promise<void> {
  const {
    items,
    getKey,
    translateOne,
    concurrency = 2,
    signal,
    onItemStart,
    onItemReady,
    onItemError
  } = options

  const total = items.length
  if (total === 0 || signal?.aborted) return

  const workerCount = Math.max(1, Math.min(concurrency, total))
  let nextDispatchIndex = 0
  let nextCommitIndex = 0
  let completedCount = 0

  type BufferedOutcome =
    | { ok: true; key: string; value: R | null }
    | { ok: false; key: string; error: unknown }

  const buffered = new Map<number, BufferedOutcome>()

  const flushOrdered = () => {
    while (!signal?.aborted && buffered.has(nextCommitIndex)) {
      const outcome = buffered.get(nextCommitIndex)!
      buffered.delete(nextCommitIndex)
      nextCommitIndex++
      completedCount++

      if (outcome.ok) {
        if (outcome.value !== null) {
          onItemReady?.(outcome.key, outcome.value, completedCount, total)
        } else {
          onItemError?.(outcome.key, new Error('翻译返回内容为空'), completedCount, total)
        }
      } else {
        onItemError?.(outcome.key, outcome.error, completedCount, total)
      }
    }
  }

  const worker = async () => {
    while (!signal?.aborted) {
      const idx = nextDispatchIndex
      if (idx >= total) return
      nextDispatchIndex++

      const item = items[idx]
      const key = getKey(item)
      onItemStart?.(key, idx)

      try {
        const value = await translateOne(item)
        if (signal?.aborted) return
        buffered.set(idx, { ok: true, key, value })
      } catch (err) {
        if (signal?.aborted) return
        buffered.set(idx, { ok: false, key, error: err })
      }

      flushOrdered()
    }
  }

  await Promise.all(Array.from({ length: workerCount }, () => worker()))
}
