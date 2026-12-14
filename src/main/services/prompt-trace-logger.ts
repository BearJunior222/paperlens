import fs from 'fs'
import path from 'path'
import type { OpenAIChatMessage } from './llm-client'

export type PromptTraceKind = 'breakdown' | 'followup' | 'recommended_followups'

export interface PromptTraceContextStats {
  selectedLen: number
  surroundingMatched?: boolean
  surroundingLen?: number
  surroundingPreview?: string
  abstractLen?: number
  notations?: string[]
  crossRefs?: string[]
  relatedDefs?: string[]
  outlineCount?: number
  historyReplayedCount?: number
  focusedMode?: boolean
}

export interface PromptTraceEntry {
  timestamp: string
  kind: PromptTraceKind
  threadId: string
  paperId?: string
  pageNumber?: number
  modelId: string
  selectedText?: string
  quotedExcerpt?: string | null
  userQuestion?: string
  contextStats?: PromptTraceContextStats
  promptMessages: Array<{ role: string; text: string; imageCount?: number }>
  outputPreview?: string
  parsedFollowUps?: string[]
  error?: string
}

const DEFAULT_MAX_ENTRIES = 40
const MAX_MESSAGE_TEXT_CHARS = 1600
const MAX_OUTPUT_PREVIEW_CHARS = 1000
const MAX_SELECTED_TEXT_CHARS = 600

export function sanitizeMessagesForTrace(
  messages: OpenAIChatMessage[]
): Array<{ role: string; text: string; imageCount?: number }> {
  return messages.map((msg) => {
    if (typeof msg.content === 'string') {
      return {
        role: msg.role,
        text: msg.content.slice(0, MAX_MESSAGE_TEXT_CHARS)
      }
    }
    const textParts: string[] = []
    let imageCount = 0
    for (const part of msg.content) {
      if (part.type === 'text') {
        textParts.push(part.text)
      } else if (part.type === 'image_url') {
        imageCount += 1
      }
    }
    return {
      role: msg.role,
      text: textParts.join('\n').slice(0, MAX_MESSAGE_TEXT_CHARS),
      ...(imageCount > 0 ? { imageCount } : {})
    }
  })
}

/**
 * Lightweight, self-capping ring-buffer JSONL logger stored strictly inside `<dataRoot>/logs/`.
 * Keeps only the most recent `maxEntries` (default 40, typically < 150 KB total), strips image base64
 * payloads and secrets, and fails silently so logging can never disrupt reading or streaming.
 */
export class PromptTraceLogger {
  private readonly filePath: string
  private readonly maxEntries: number

  constructor(filePath: string, maxEntries = DEFAULT_MAX_ENTRIES) {
    this.filePath = filePath
    this.maxEntries = Math.max(5, Math.min(200, Math.floor(maxEntries)))
  }

  getFilePath(): string {
    return this.filePath
  }

  append(entry: Omit<PromptTraceEntry, 'timestamp'> & { timestamp?: string }): void {
    try {
      const dir = path.dirname(this.filePath)
      fs.mkdirSync(dir, { recursive: true })

      const sanitized: PromptTraceEntry = {
        ...entry,
        timestamp: entry.timestamp ?? new Date().toISOString(),
        ...(entry.selectedText !== undefined
          ? { selectedText: entry.selectedText.slice(0, MAX_SELECTED_TEXT_CHARS) }
          : {}),
        ...(entry.outputPreview !== undefined
          ? { outputPreview: entry.outputPreview.slice(0, MAX_OUTPUT_PREVIEW_CHARS) }
          : {}),
        ...(entry.contextStats?.surroundingPreview !== undefined
          ? {
              contextStats: {
                ...entry.contextStats,
                surroundingPreview: entry.contextStats.surroundingPreview.slice(0, 400)
              }
            }
          : {})
      }

      const existingLines = fs.existsSync(this.filePath)
        ? fs
            .readFileSync(this.filePath, 'utf8')
            .split(/\r?\n/)
            .filter((line) => line.trim().length > 0)
        : []

      existingLines.push(JSON.stringify(sanitized))
      const trimmed = existingLines.slice(-this.maxEntries)
      fs.writeFileSync(this.filePath, `${trimmed.join('\n')}\n`, 'utf8')
    } catch {
      // Never allow diagnostic logging errors to interrupt user workflows
    }
  }

  readRecent(limit = this.maxEntries): PromptTraceEntry[] {
    try {
      if (!fs.existsSync(this.filePath)) return []
      const lines = fs
        .readFileSync(this.filePath, 'utf8')
        .split(/\r?\n/)
        .filter((line) => line.trim().length > 0)
        .slice(-Math.max(1, limit))
      const out: PromptTraceEntry[] = []
      for (const line of lines) {
        try {
          out.push(JSON.parse(line) as PromptTraceEntry)
        } catch {
          // Skip malformed line
        }
      }
      return out
    } catch {
      return []
    }
  }
}
