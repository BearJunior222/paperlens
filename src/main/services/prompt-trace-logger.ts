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

export interface PromptTraceSummaryStats {
  selectedChars: number
  quotedChars: number
  userQuestionChars: number
  promptMessageCount: number
  promptTotalChars: number
  promptImageCount: number
  outputChars: number
  parsedFollowUpCount: number
}

export interface PromptTraceEntry {
  timestamp: string
  kind: PromptTraceKind
  threadId: string
  paperId?: string
  pageNumber?: number
  modelId: string
  stats?: PromptTraceSummaryStats
  selectedText?: string
  quotedExcerpt?: string | null
  userQuestion?: string
  contextStats?: PromptTraceContextStats
  promptMessages?: Array<{ role: string; text: string; imageCount?: number }>
  outputPreview?: string
  parsedFollowUps?: string[]
  error?: string
}

export interface PromptTraceLoggerOptions {
  maxEntries?: number
  /**
   * When false (the safe default), logs store ONLY numeric/boolean telemetry stats and NEVER
   * persist paper excerpts, user questions, prompt text, or model reply previews on disk.
   * Set `PAPERLENS_VERBOSE_TRACE=1` or pass `{ includeContent: true }` explicitly for debugging.
   */
  includeContent?: boolean
}

const DEFAULT_MAX_ENTRIES = 40
const MAX_MESSAGE_TEXT_CHARS = 1600
const MAX_OUTPUT_PREVIEW_CHARS = 1000
const MAX_SELECTED_TEXT_CHARS = 600

export function redactTraceSecrets(text: string): string {
  return text
    .replace(/\b(sk-[A-Za-z0-9_-]{6,})\b/g, '[REDACTED_KEY]')
    .replace(/\b(Bearer\s+)[A-Za-z0-9._-]{8,}\b/gi, '$1[REDACTED_TOKEN]')
}

export function sanitizeMessagesForTrace(
  messages: OpenAIChatMessage[]
): Array<{ role: string; text: string; imageCount?: number }> {
  return messages.map((msg) => {
    if (typeof msg.content === 'string') {
      return {
        role: msg.role,
        text: redactTraceSecrets(msg.content).slice(0, MAX_MESSAGE_TEXT_CHARS)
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
      text: redactTraceSecrets(textParts.join('\n')).slice(0, MAX_MESSAGE_TEXT_CHARS),
      ...(imageCount > 0 ? { imageCount } : {})
    }
  })
}

/**
 * Lightweight, self-capping ring-buffer JSONL logger stored strictly inside `<dataRoot>/logs/`.
 * By default records ONLY statistical telemetry (counts, lengths, match flags, error status)
 * without persisting paper excerpts, questions, prompts, or reply text on disk.
 */
export class PromptTraceLogger {
  private readonly filePath: string
  private readonly maxEntries: number
  private readonly includeContent: boolean

  constructor(filePath: string, maxEntriesOrOptions?: number | PromptTraceLoggerOptions) {
    this.filePath = filePath
    const opts: PromptTraceLoggerOptions =
      typeof maxEntriesOrOptions === 'number'
        ? { maxEntries: maxEntriesOrOptions }
        : (maxEntriesOrOptions ?? {})
    this.maxEntries = Math.max(5, Math.min(200, Math.floor(opts.maxEntries ?? DEFAULT_MAX_ENTRIES)))
    this.includeContent = opts.includeContent ?? process.env.PAPERLENS_VERBOSE_TRACE === '1'
  }

  getFilePath(): string {
    return this.filePath
  }

  isVerbose(): boolean {
    return this.includeContent
  }

  append(
    entry: Omit<PromptTraceEntry, 'timestamp' | 'stats'> & { timestamp?: string }
  ): void {
    try {
      const dir = path.dirname(this.filePath)
      fs.mkdirSync(dir, { recursive: true })

      const msgs = entry.promptMessages ?? []
      const summaryStats: PromptTraceSummaryStats = {
        selectedChars: entry.selectedText?.length ?? 0,
        quotedChars: entry.quotedExcerpt?.length ?? 0,
        userQuestionChars: entry.userQuestion?.length ?? 0,
        promptMessageCount: msgs.length,
        promptTotalChars: msgs.reduce((sum, m) => sum + (m.text?.length ?? 0), 0),
        promptImageCount: msgs.reduce((sum, m) => sum + (m.imageCount ?? 0), 0),
        outputChars: entry.outputPreview?.length ?? 0,
        parsedFollowUpCount: entry.parsedFollowUps?.length ?? 0
      }

      const safeContextStats: PromptTraceContextStats | undefined = entry.contextStats
        ? {
            selectedLen: entry.contextStats.selectedLen,
            ...(entry.contextStats.surroundingMatched !== undefined
              ? { surroundingMatched: entry.contextStats.surroundingMatched }
              : {}),
            ...(entry.contextStats.surroundingLen !== undefined
              ? { surroundingLen: entry.contextStats.surroundingLen }
              : {}),
            ...(entry.contextStats.abstractLen !== undefined
              ? { abstractLen: entry.contextStats.abstractLen }
              : {}),
            ...(entry.contextStats.outlineCount !== undefined
              ? { outlineCount: entry.contextStats.outlineCount }
              : {}),
            ...(entry.contextStats.historyReplayedCount !== undefined
              ? { historyReplayedCount: entry.contextStats.historyReplayedCount }
              : {}),
            ...(entry.contextStats.focusedMode !== undefined
              ? { focusedMode: entry.contextStats.focusedMode }
              : {}),
            ...(this.includeContent
              ? {
                  ...(entry.contextStats.surroundingPreview !== undefined
                    ? {
                        surroundingPreview: redactTraceSecrets(
                          entry.contextStats.surroundingPreview
                        ).slice(0, 400)
                      }
                    : {}),
                  ...(entry.contextStats.notations ? { notations: entry.contextStats.notations } : {}),
                  ...(entry.contextStats.crossRefs ? { crossRefs: entry.contextStats.crossRefs } : {}),
                  ...(entry.contextStats.relatedDefs
                    ? { relatedDefs: entry.contextStats.relatedDefs }
                    : {})
                }
              : {})
          }
        : undefined

      const sanitized: PromptTraceEntry = {
        timestamp: entry.timestamp ?? new Date().toISOString(),
        kind: entry.kind,
        threadId: entry.threadId,
        ...(entry.paperId !== undefined ? { paperId: entry.paperId } : {}),
        ...(entry.pageNumber !== undefined ? { pageNumber: entry.pageNumber } : {}),
        modelId: entry.modelId,
        stats: summaryStats,
        ...(safeContextStats ? { contextStats: safeContextStats } : {}),
        ...(entry.error !== undefined ? { error: redactTraceSecrets(entry.error).slice(0, 300) } : {}),
        ...(this.includeContent
          ? {
              ...(entry.selectedText !== undefined
                ? { selectedText: redactTraceSecrets(entry.selectedText).slice(0, MAX_SELECTED_TEXT_CHARS) }
                : {}),
              ...(entry.quotedExcerpt !== undefined
                ? {
                    quotedExcerpt: entry.quotedExcerpt
                      ? redactTraceSecrets(entry.quotedExcerpt).slice(0, 400)
                      : null
                  }
                : {}),
              ...(entry.userQuestion !== undefined
                ? { userQuestion: redactTraceSecrets(entry.userQuestion).slice(0, 600) }
                : {}),
              ...(entry.promptMessages !== undefined
                ? {
                    promptMessages: entry.promptMessages.map((m) => ({
                      ...m,
                      text: redactTraceSecrets(m.text).slice(0, MAX_MESSAGE_TEXT_CHARS)
                    }))
                  }
                : {}),
              ...(entry.outputPreview !== undefined
                ? { outputPreview: redactTraceSecrets(entry.outputPreview).slice(0, MAX_OUTPUT_PREVIEW_CHARS) }
                : {}),
              ...(entry.parsedFollowUps !== undefined
                ? { parsedFollowUps: entry.parsedFollowUps }
                : {})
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
