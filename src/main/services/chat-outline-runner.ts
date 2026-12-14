import fs from 'fs'
import path from 'path'
import { createRequire } from 'module'
import type {
  BuildChatOutlineInput,
  ChatMessage,
  ChatOutlineEntry,
  ContentKind,
  ModelProfile
} from '@shared/types'
import type { PaperLensDatabase } from '../db/database'
import { completeQuickText } from './llm-client'

interface ChatOutlineTurn {
  messageId: string
  kind: 'initial' | 'followup'
  content: string
  quotedExcerpt: string | null
}

interface ChatOutlinePluginModule {
  extractCompletedTurns: (messages: ChatMessage[]) => ChatOutlineTurn[]
  buildTitlePrompt: (
    turn: ChatOutlineTurn,
    meta: { threadTitle: string; contentKind: ContentKind; selectedText: string }
  ) => { system: string; user: string }
  summarizeLocally: (
    turn: ChatOutlineTurn,
    meta: { threadTitle: string; contentKind: ContentKind; selectedText: string }
  ) => string
  sanitizeTitle: (raw: string, kind: 'initial' | 'followup') => string
}

const PLUGIN_ID = 'chat-outline'
const MAX_CONCURRENT_TITLES = 2
const inFlightTitles = new Map<string, Promise<string>>()

export function cleanupChatOutlineCacheForMessages(
  db: PaperLensDatabase,
  messageIds: string[]
): void {
  if (messageIds.length === 0) return
  const cached = db.getPluginData<Record<string, string>>(PLUGIN_ID, 'titles', {})
  let dirty = false
  for (const id of messageIds) {
    if (id in cached) {
      delete cached[id]
      dirty = true
    }
  }
  if (dirty) {
    db.setPluginData(PLUGIN_ID, 'titles', cached)
  }
}

async function mapWithConcurrency<T, R>(
  items: T[],
  limit: number,
  worker: (item: T, index: number) => Promise<R>
): Promise<R[]> {
  const results = new Array<R>(items.length)
  let nextIdx = 0

  const runNext = async () => {
    while (nextIdx < items.length) {
      const idx = nextIdx++
      results[idx] = await worker(items[idx], idx)
    }
  }

  const poolSize = Math.min(Math.max(1, limit), items.length)
  await Promise.all(Array.from({ length: poolSize }, () => runNext()))
  return results
}

function loadChatOutlinePlugin(extensionsDir: string): ChatOutlinePluginModule | null {
  const entryPath = path.join(extensionsDir, PLUGIN_ID, 'index.js')
  if (!fs.existsSync(entryPath)) return null
  try {
    const req = createRequire(entryPath)
    const mod = req(entryPath) as Partial<ChatOutlinePluginModule>
    if (
      typeof mod.extractCompletedTurns === 'function' &&
      typeof mod.buildTitlePrompt === 'function' &&
      typeof mod.summarizeLocally === 'function' &&
      typeof mod.sanitizeTitle === 'function'
    ) {
      return mod as ChatOutlinePluginModule
    }
    return null
  } catch {
    return null
  }
}

export async function buildChatOutlineForThread(params: {
  db: PaperLensDatabase
  extensionsDir: string
  input: BuildChatOutlineInput
  aiCompleter?: (args: {
    profile: ModelProfile
    system: string
    user: string
  }) => Promise<string>
}): Promise<ChatOutlineEntry[]> {
  const { db, extensionsDir, input, aiCompleter } = params
  const settings = db.getAppSettings()
  if (!settings.enabledExtensions[PLUGIN_ID]) {
    return []
  }

  const plugin = loadChatOutlinePlugin(extensionsDir)
  if (!plugin) return []

  const messages = db.listThreadMessages(input.threadId)
  const turns = plugin.extractCompletedTurns(messages)
  if (turns.length === 0) return []

  const cachedTitles = db.getPluginData<Record<string, string>>(PLUGIN_ID, 'titles', {})
  const defaultProfile = db.getPreferredProfile(false)
  const meta = {
    threadTitle: input.threadTitle,
    contentKind: input.contentKind,
    selectedText: input.selectedText
  }

  const resolveTitle = async (turn: ChatOutlineTurn): Promise<string> => {
    // Immutable once generated and cached
    const existing = cachedTitles[turn.messageId]
    if (typeof existing === 'string' && existing.trim()) {
      return existing
    }

    const pending = inFlightTitles.get(turn.messageId)
    if (pending) return pending

    const work = (async () => {
      let generated = ''
      if (defaultProfile) {
        try {
          const prompt = plugin.buildTitlePrompt(turn, meta)
          const rawAi = aiCompleter
            ? await aiCompleter({
                profile: defaultProfile,
                system: prompt.system,
                user: prompt.user
              })
            : await completeQuickText({
                profile: defaultProfile,
                system: prompt.system,
                user: prompt.user,
                maxTokens: 48,
                temperature: 0.2,
                timeoutMs: 8000
              })
          generated = plugin.sanitizeTitle(rawAi, turn.kind)
        } catch {
          // Fall back to local zero-token extraction when AI is unavailable or fails
        }
      }

      if (!generated) {
        generated = plugin.summarizeLocally(turn, meta)
      }

      const finalTitle = generated.trim() || (turn.kind === 'initial' ? '技术拆解' : '追问讨论')

      // Re-read latest cache before persisting to avoid clobbering concurrent threads
      const latest = db.getPluginData<Record<string, string>>(PLUGIN_ID, 'titles', {})
      if (!latest[turn.messageId]) {
        latest[turn.messageId] = finalTitle
        db.setPluginData(PLUGIN_ID, 'titles', latest)
        return finalTitle
      }
      return latest[turn.messageId]
    })()

    inFlightTitles.set(turn.messageId, work)
    try {
      return await work
    } finally {
      inFlightTitles.delete(turn.messageId)
    }
  }

  const titles = await mapWithConcurrency(turns, MAX_CONCURRENT_TITLES, (turn) =>
    resolveTitle(turn)
  )

  return turns.map((turn, idx) => ({
    messageId: turn.messageId,
    index: idx + 1,
    kind: turn.kind,
    title: titles[idx]
  }))
}
