export interface QueuedFollowUpItem {
  id: string
  threadId: string
  question: string
  quotedExcerpt?: string | null
  profileId?: string | null
  createdAt: number
}

export type FollowUpQueueMap = Record<string, QueuedFollowUpItem[]>

export function enqueueFollowUp(
  queues: FollowUpQueueMap,
  item: QueuedFollowUpItem
): FollowUpQueueMap {
  const existing = queues[item.threadId] ?? []
  return {
    ...queues,
    [item.threadId]: [...existing, item]
  }
}

export function dequeueNextFollowUp(
  queues: FollowUpQueueMap,
  threadId: string
): { next: QueuedFollowUpItem | null; queues: FollowUpQueueMap } {
  const list = queues[threadId]
  if (!list || list.length === 0) {
    return { next: null, queues }
  }
  const [next, ...rest] = list
  const nextQueues: FollowUpQueueMap = { ...queues }
  if (rest.length === 0) {
    delete nextQueues[threadId]
  } else {
    nextQueues[threadId] = rest
  }
  return { next, queues: nextQueues }
}

export function removeQueuedFollowUp(
  queues: FollowUpQueueMap,
  threadId: string,
  itemId: string
): FollowUpQueueMap {
  const list = queues[threadId]
  if (!list || list.length === 0) return queues
  const filtered = list.filter((it) => it.id !== itemId)
  if (filtered.length === list.length) return queues
  const nextQueues: FollowUpQueueMap = { ...queues }
  if (filtered.length === 0) {
    delete nextQueues[threadId]
  } else {
    nextQueues[threadId] = filtered
  }
  return nextQueues
}

export function clearThreadFollowUpQueue(
  queues: FollowUpQueueMap,
  threadId: string
): FollowUpQueueMap {
  if (!queues[threadId]) return queues
  const nextQueues: FollowUpQueueMap = { ...queues }
  delete nextQueues[threadId]
  return nextQueues
}
