import { describe, expect, it } from 'vitest'
import { getPaperRecencyScore, sortLibraryPapers } from '@shared/paper-sorting'

describe('paper-sorting (recently read first, recently imported first)', () => {
  it('orders papers by max(lastReadAt, createdAt) descending, then createdAt descending', () => {
    const items = [
      { id: 'old-unread', createdAt: 1000, lastReadAt: null },
      { id: 'old-read-recently', createdAt: 1200, lastReadAt: 5000 },
      { id: 'newly-imported', createdAt: 6000, lastReadAt: null },
      { id: 'older-read', createdAt: 2000, lastReadAt: 3500 }
    ]

    expect(getPaperRecencyScore(items[1])).toBe(5000)
    expect(getPaperRecencyScore(items[2])).toBe(6000)

    const sorted = sortLibraryPapers(items)
    expect(sorted.map((p) => p.id)).toEqual([
      'newly-imported',
      'old-read-recently',
      'older-read',
      'old-unread'
    ])
  })

  it('promotes an older paper to the very top once read later than newly imported papers', () => {
    const items = [
      { id: 'newly-imported', createdAt: 6000, lastReadAt: null },
      { id: 'old-just-opened', createdAt: 1000, lastReadAt: 7000 }
    ]
    const sorted = sortLibraryPapers(items)
    expect(sorted.map((p) => p.id)).toEqual(['old-just-opened', 'newly-imported'])
  })
})
