import { describe, expect, it } from 'vitest'
import {
  clearThreadFollowUpQueue,
  dequeueNextFollowUp,
  enqueueFollowUp,
  removeQueuedFollowUp,
  type FollowUpQueueMap
} from '../src/shared/followup-queue'

describe('Follow-up question FIFO queue helpers', () => {
  it('enqueues and dequeues questions strictly in FIFO order per thread without cross-thread leakage', () => {
    let queues: FollowUpQueueMap = {}
    queues = enqueueFollowUp(queues, {
      id: 'q1',
      threadId: 't1',
      question: '第一个排队问题',
      quotedExcerpt: '引用句 A',
      createdAt: 100
    })
    queues = enqueueFollowUp(queues, {
      id: 'q2',
      threadId: 't1',
      question: '第二个排队问题',
      createdAt: 200
    })
    queues = enqueueFollowUp(queues, {
      id: 'q3',
      threadId: 't2',
      question: '另一线程的问题',
      createdAt: 300
    })

    expect(queues.t1).toHaveLength(2)
    expect(queues.t2).toHaveLength(1)

    const first = dequeueNextFollowUp(queues, 't1')
    expect(first.next?.id).toBe('q1')
    expect(first.next?.quotedExcerpt).toBe('引用句 A')
    expect(first.queues.t1).toHaveLength(1)
    expect(first.queues.t2).toHaveLength(1)

    const second = dequeueNextFollowUp(first.queues, 't1')
    expect(second.next?.id).toBe('q2')
    expect(second.queues.t1).toBeUndefined()
    expect(second.queues.t2).toHaveLength(1)

    const empty = dequeueNextFollowUp(second.queues, 't1')
    expect(empty.next).toBeNull()
  })

  it('supports removing a single queued question and clearing a thread queue cleanly', () => {
    let queues: FollowUpQueueMap = {}
    queues = enqueueFollowUp(queues, {
      id: 'a',
      threadId: 't1',
      question: 'Q1',
      createdAt: 1
    })
    queues = enqueueFollowUp(queues, {
      id: 'b',
      threadId: 't1',
      question: 'Q2',
      createdAt: 2
    })
    queues = enqueueFollowUp(queues, {
      id: 'c',
      threadId: 't1',
      question: 'Q3',
      createdAt: 3
    })

    queues = removeQueuedFollowUp(queues, 't1', 'b')
    expect(queues.t1.map((q) => q.id)).toEqual(['a', 'c'])

    queues = clearThreadFollowUpQueue(queues, 't1')
    expect(queues.t1).toBeUndefined()
  })
})
