import { describe, expect, it } from 'vitest'
import {
  DISCOVERY_TRANSLATE_CONCURRENCY,
  runOrderedTranslationQueue,
  type TranslationQueueSignal
} from '../src/shared/translation-queue'

const delay = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

describe('runOrderedTranslationQueue', () => {
  it('commits items strictly in top-to-bottom order while keeping concurrency bounded', async () => {
    const items = [
      { key: 'p1', ms: 40 },
      { key: 'p2', ms: 10 }, // Finishes faster than p1, must flush right after p1
      { key: 'p3', ms: 15 },
      { key: 'p4', ms: 5 }
    ]

    let inFlight = 0
    let maxInFlight = 0
    const committed: string[] = []

    await runOrderedTranslationQueue({
      items,
      getKey: (it) => it.key,
      concurrency: 2,
      translateOne: async (it) => {
        inFlight++
        maxInFlight = Math.max(maxInFlight, inFlight)
        await delay(it.ms)
        inFlight--
        return `zh:${it.key}`
      },
      onItemReady: (key, val) => {
        committed.push(`${key}->${val}`)
      }
    })

    expect(maxInFlight).toBeLessThanOrEqual(2)
    expect(committed).toEqual(['p1->zh:p1', 'p2->zh:p2', 'p3->zh:p3', 'p4->zh:p4'])
  })

  it('continues remaining queue items when a single item fails', async () => {
    const ready: string[] = []
    const failed: string[] = []

    await runOrderedTranslationQueue({
      items: ['a', 'b', 'c'],
      getKey: (k) => k,
      concurrency: 2,
      translateOne: async (k) => {
        if (k === 'b') throw new Error('network hiccup')
        return k.toUpperCase()
      },
      onItemReady: (k, val) => ready.push(`${k}:${val}`),
      onItemError: (k) => failed.push(k)
    })

    expect(failed).toEqual(['b'])
    expect(ready).toEqual(['a:A', 'c:C'])
  })

  it('aborts remaining items cleanly when signal is triggered mid-flight', async () => {
    const signal: TranslationQueueSignal = { aborted: false }
    const started: string[] = []
    const ready: string[] = []

    await runOrderedTranslationQueue({
      items: ['p1', 'p2', 'p3', 'p4'],
      getKey: (k) => k,
      concurrency: 1,
      signal,
      translateOne: async (k) => {
        started.push(k)
        await delay(5)
        return `zh:${k}`
      },
      onItemReady: (k) => {
        ready.push(k)
        if (k === 'p1') {
          signal.aborted = true
        }
      }
    })

    expect(ready).toEqual(['p1'])
    expect(started).toEqual(['p1'])
  })

  it('invokes onItemError when translateOne returns null so top items never stay stuck spinning', async () => {
    const ready: string[] = []
    const failed: string[] = []

    await runOrderedTranslationQueue({
      items: ['p1', 'p2'],
      getKey: (k) => k,
      concurrency: 1,
      translateOne: async (k) => (k === 'p1' ? null : `zh:${k}`),
      onItemReady: (k, val) => ready.push(`${k}->${val}`),
      onItemError: (k) => failed.push(k)
    })

    expect(failed).toEqual(['p1'])
    expect(ready).toEqual(['p2->zh:p2'])
  })

  it('runs 3 parallel paper translation workers while committing results strictly top-to-bottom', async () => {
    expect(DISCOVERY_TRANSLATE_CONCURRENCY).toBe(3)
    const items = [
      { key: 'p0', ms: 45 },
      { key: 'p1', ms: 10 },
      { key: 'p2', ms: 15 },
      { key: 'p3', ms: 25 },
      { key: 'p4', ms: 5 },
      { key: 'p5', ms: 10 }
    ]

    let inFlight = 0
    let maxInFlight = 0
    const committed: string[] = []

    await runOrderedTranslationQueue({
      items,
      getKey: (it) => it.key,
      concurrency: DISCOVERY_TRANSLATE_CONCURRENCY,
      translateOne: async (it) => {
        inFlight++
        maxInFlight = Math.max(maxInFlight, inFlight)
        await delay(it.ms)
        inFlight--
        return `zh:${it.key}`
      },
      onItemReady: (key) => committed.push(key)
    })

    expect(maxInFlight).toBe(3)
    expect(committed).toEqual(['p0', 'p1', 'p2', 'p3', 'p4', 'p5'])
  })
})
