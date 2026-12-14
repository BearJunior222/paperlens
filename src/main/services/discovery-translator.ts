import type {
  DiscoveryTranslateInputItem,
  DiscoveryTranslationEntry,
  ModelProfile
} from '@shared/types'
import type { PaperLensDatabase } from '../db/database'
import { streamOpenAIChat } from './llm-client'

export const DISCOVERY_TRANSLATE_EXTENSION_ID = 'discovery-translate'
const BATCH_SIZE = 6
const MAX_ABSTRACT_CHARS = 1800
const TRANSLATE_REQUEST_TIMEOUT_MS = 25_000

const SYSTEM_PROMPT = [
  '你是严谨的学术论文翻译助手，负责将英文学术论文的标题和摘要准确、流畅地翻译为简体中文。',
  '规则：',
  '1. 保留关键专有名词、模型/方法缩写（如 Transformer、LoRA、Diffusion、LLM）与数学符号，避免生硬直译。',
  '2. 如果原文已经是简体中文，直接保留原内容。',
  '3. 严格只输出一个 JSON 数组，不要输出 Markdown 代码块标记以外的任何解释、前缀或后缀。',
  '4. 数组每项格式为 {"key": "原样返回输入key", "titleZh": "中文标题", "abstractZh": "中文摘要"}；若输入 abstract 为空，abstractZh 返回空字符串 ""。'
].join('\n')

/**
 * 判断一段文本是否需要翻译为中文：
 * - 含英文字母，且中文字符占比低于 25% 时视为需要翻译。
 */
export function needsChineseTranslation(text: string): boolean {
  const trimmed = text.trim()
  if (!trimmed) return false
  const latinMatches = trimmed.match(/[A-Za-z]/g)
  if (!latinMatches || latinMatches.length < 3) return false
  const cjkMatches = trimmed.match(/[\u4e00-\u9fff]/g)
  const cjkCount = cjkMatches ? cjkMatches.length : 0
  const alphaTotal = cjkCount + latinMatches.length
  if (alphaTotal === 0) return false
  return cjkCount / alphaTotal < 0.25
}

const SINGLE_ITEM_SYSTEM_PROMPT = [
  '你是严谨的学术论文翻译助手，负责将英文论文的标题和摘要准确、流畅地翻译为简体中文。',
  '规则：',
  '1. 保留关键专有名词、模型/方法缩写（如 Transformer、LoRA、KV Cache、LLM）与数学符号，避免生硬直译。',
  '2. 若原文已经是简体中文则直接保留；若输入摘要为空，则 <abstract_zh> 内留空。',
  '3. 严格只按以下 XML 标签格式输出，不要输出任何额外解释、Markdown 代码块或前后缀：',
  '<title_zh>中文标题</title_zh>',
  '<abstract_zh>中文摘要</abstract_zh>'
].join('\n')

function stripReasoningBlocks(raw: string): string {
  return raw
    .replace(/<think>[\s\S]*?<\/think>/gi, '')
    .replace(/<think>[\s\S]*$/gi, '')
    .trim()
}

/**
 * Repairs unescaped single LaTeX backslashes (e.g. `\alpha`, `\mathcal`, `\times`)
 * inside JSON text so `JSON.parse` does not throw SyntaxError on academic abstracts.
 */
function repairInvalidJsonBackslashes(text: string): string {
  let out = ''
  let i = 0
  while (i < text.length) {
    const ch = text[i]
    if (ch === '\\' && i + 1 < text.length) {
      const next = text[i + 1]
      if (
        next === '"' ||
        next === '\\' ||
        next === '/' ||
        next === 'b' ||
        next === 'f' ||
        next === 'n' ||
        next === 'r' ||
        next === 't'
      ) {
        out += ch + next
        i += 2
        continue
      }
      if (next === 'u' && /^[0-9a-fA-F]{4}$/.test(text.slice(i + 2, i + 6))) {
        out += text.slice(i, i + 6)
        i += 6
        continue
      }
      out += '\\\\' + next
      i += 2
      continue
    }
    out += ch
    i++
  }
  return out
}

function parseSingleTaggedTranslation(cleaned: string, key: string): DiscoveryTranslationEntry | null {
  const titleTag =
    cleaned.match(/<title_zh>([\s\S]*?)<\/title_zh>/i) ??
    cleaned.match(/<title>([\s\S]*?)<\/title>/i)
  const absTag =
    cleaned.match(/<abstract_zh>([\s\S]*?)<\/abstract_zh>/i) ??
    cleaned.match(/<abstract>([\s\S]*?)<\/abstract>/i)

  if (titleTag || absTag) {
    const titleZh = (titleTag?.[1] ?? '').trim()
    const abstractZh = (absTag?.[1] ?? '').trim()
    if (titleZh || abstractZh) {
      return { key, titleZh, abstractZh }
    }
  }

  // Fallback for plain labeled lines ("标题：...\n摘要：...") when a model ignores XML/JSON
  if (!cleaned.startsWith('{') && !cleaned.startsWith('[')) {
    const labeledTitle = cleaned.match(/(?:^|\n)\s*(?:中文)?标题\s*[:：]\s*(.+)/)
    const labeledAbs = cleaned.match(/(?:^|\n)\s*(?:中文)?摘要\s*[:：]\s*([\s\S]+)$/)
    if (labeledTitle || labeledAbs) {
      const titleZh = (labeledTitle?.[1] ?? '').trim()
      const abstractZh = (labeledAbs?.[1] ?? '').trim()
      if (titleZh || abstractZh) {
        return { key, titleZh, abstractZh }
      }
    }
  }

  return null
}

function readStringField(rec: Record<string, unknown>, keys: string[]): string {
  for (const k of keys) {
    const v = rec[k]
    if (typeof v === 'string' && v.trim()) return v.trim()
  }
  return ''
}

function tryParseJsonWithRepair(candidate: string): unknown {
  try {
    return JSON.parse(candidate)
  } catch {
    const repaired = repairInvalidJsonBackslashes(candidate)
    try {
      return JSON.parse(repaired)
    } catch {
      return undefined
    }
  }
}

/**
 * 容错解析大模型返回的翻译结果（兼容免转义 XML 标签、JSON 数组、单对象、```json 代码块、
 * 推理模型 <think> 块、LaTeX 单反斜杠修复与蛇形/通用字段别名）。
 */
export function parseDiscoveryTranslationJson(
  raw: string,
  expectedKeys: string[]
): DiscoveryTranslationEntry[] {
  const expectedSet = new Set(expectedKeys)
  const singleExpectedKey = expectedKeys.length === 1 ? expectedKeys[0] : ''
  let cleaned = stripReasoningBlocks(raw)
  if (!cleaned) return []

  // Strip fenced markdown blocks like ```json ... ``` or ```xml ... ```
  const fenceMatch = cleaned.match(/```(?:json|xml)?\s*([\s\S]*?)```/i)
  if (fenceMatch && fenceMatch[1]) {
    cleaned = fenceMatch[1].trim()
  }

  // Priority 1 for single-item mode: escape-free XML tags (immune to LaTeX backslashes & quotes)
  if (singleExpectedKey) {
    const tagged = parseSingleTaggedTranslation(cleaned, singleExpectedKey)
    if (tagged) return [tagged]
  }

  // Priority 2: JSON parsing with single-object priority over `[...]` in single-item mode
  let parsed: unknown = tryParseJsonWithRepair(cleaned)
  if (parsed === undefined) {
    const objStart = cleaned.indexOf('{')
    const objEnd = cleaned.lastIndexOf('}')
    const arrStart = cleaned.indexOf('[')
    const arrEnd = cleaned.lastIndexOf(']')

    const slices: string[] = []
    if (singleExpectedKey) {
      if (objStart >= 0 && objEnd > objStart) slices.push(cleaned.slice(objStart, objEnd + 1))
      if (arrStart >= 0 && arrEnd > arrStart) slices.push(cleaned.slice(arrStart, arrEnd + 1))
    } else {
      if (arrStart >= 0 && arrEnd > arrStart) slices.push(cleaned.slice(arrStart, arrEnd + 1))
      if (objStart >= 0 && objEnd > objStart) slices.push(cleaned.slice(objStart, objEnd + 1))
    }

    for (const slice of slices) {
      const attempt = tryParseJsonWithRepair(slice)
      if (attempt !== undefined) {
        parsed = attempt
        break
      }
    }
  }

  if (parsed === undefined) {
    return []
  }

  let list: unknown[] = []
  if (Array.isArray(parsed)) {
    list = parsed
  } else if (parsed && typeof parsed === 'object') {
    const obj = parsed as Record<string, unknown>
    if (Array.isArray(obj.items)) list = obj.items
    else if (Array.isArray(obj.translations)) list = obj.translations
    else if (Array.isArray(obj.results)) list = obj.results
    else if (Array.isArray(obj.data)) list = obj.data
    else if (
      readStringField(obj, ['titleZh', 'title_zh', 'zhTitle', 'title', 'chinese_title']) ||
      readStringField(obj, ['abstractZh', 'abstract_zh', 'zhAbstract', 'abstract', 'chinese_abstract'])
    ) {
      list = [
        {
          ...obj,
          key:
            typeof obj.key === 'string' && obj.key.trim()
              ? obj.key.trim()
              : singleExpectedKey
        }
      ]
    }
  }

  const results: DiscoveryTranslationEntry[] = []
  const seen = new Set<string>()
  for (const item of list) {
    if (!item || typeof item !== 'object') continue
    const rec = item as Record<string, unknown>
    let key = typeof rec.key === 'string' ? rec.key.trim() : ''
    if (singleExpectedKey && list.length === 1 && (!key || !expectedSet.has(key))) {
      key = singleExpectedKey
    }
    if (!key || (expectedSet.size > 0 && !expectedSet.has(key)) || seen.has(key)) {
      continue
    }
    const titleZh = readStringField(rec, ['titleZh', 'title_zh', 'zhTitle', 'title', 'chinese_title'])
    const abstractZh = readStringField(rec, [
      'abstractZh',
      'abstract_zh',
      'zhAbstract',
      'abstract',
      'chinese_abstract'
    ])
    if (!titleZh && !abstractZh) continue
    seen.add(key)
    results.push({ key, titleZh, abstractZh })
  }

  return results
}

function resolveTranslatorProfile(db: PaperLensDatabase): ModelProfile {
  const config = db.getDiscoveryTranslateConfig()
  const allProfiles = db.listModelProfiles()
  if (config.modelProfileId) {
    const matched = allProfiles.find((p) => p.id === config.modelProfileId)
    if (matched) return matched
  }
  const preferred = db.getPreferredProfile(false)
  if (preferred) return preferred
  throw new Error('请先在「设置 → AI 模型配置」中配置可用的文本模型后再使用探索翻译插件。')
}

export function getCachedDiscoveryTranslationsForUi(
  db: PaperLensDatabase,
  keys: string[]
): Record<string, DiscoveryTranslationEntry> {
  if (!db.getAppSettings().enabledExtensions[DISCOVERY_TRANSLATE_EXTENSION_ID]) {
    return {}
  }
  return db.getCachedDiscoveryTranslations(keys)
}

export async function translateDiscoveryPapers(
  db: PaperLensDatabase,
  items: DiscoveryTranslateInputItem[],
  deps?: {
    chatFn?: typeof streamOpenAIChat
  }
): Promise<DiscoveryTranslationEntry[]> {
  const settings = db.getAppSettings()
  if (!settings.enabledExtensions[DISCOVERY_TRANSLATE_EXTENSION_ID]) {
    throw new Error('「探索论文标题与摘要翻译」插件未启用，请先在「全局设置 → 插件」中开启。')
  }

  if (!Array.isArray(items) || items.length === 0) {
    return []
  }

  const normalizedItems = items
    .map((item) => ({
      key: String(item.key ?? '').trim(),
      title: String(item.title ?? '').trim(),
      abstract: String(item.abstract ?? '')
        .trim()
        .slice(0, MAX_ABSTRACT_CHARS)
    }))
    .filter((item) => Boolean(item.key) && Boolean(item.title || item.abstract))

  if (normalizedItems.length === 0) {
    return []
  }

  const cachedMap = db.getCachedDiscoveryTranslations(normalizedItems.map((it) => it.key))
  const resolved: DiscoveryTranslationEntry[] = []
  const toTranslate: DiscoveryTranslateInputItem[] = []
  for (const item of normalizedItems) {
    const cachedHit = cachedMap[item.key]
    if (cachedHit) {
      resolved.push(cachedHit)
      continue
    }
    const titleNeeds = needsChineseTranslation(item.title)
    const abstractNeeds = needsChineseTranslation(item.abstract)
    if (!titleNeeds && !abstractNeeds) {
      resolved.push({
        key: item.key,
        titleZh: item.title,
        abstractZh: item.abstract
      })
    } else {
      toTranslate.push(item)
    }
  }

  if (toTranslate.length === 0) {
    return resolved
  }

  const profile = resolveTranslatorProfile(db)
  const chatFn = deps?.chatFn ?? streamOpenAIChat
  const translated: DiscoveryTranslationEntry[] = [...resolved]

  for (let offset = 0; offset < toTranslate.length; offset += BATCH_SIZE) {
    const batch = toTranslate.slice(offset, offset + BATCH_SIZE)
    const isSingle = batch.length === 1
    const userContent = isSingle
      ? [
          '请将以下论文标题与摘要翻译为简体中文，并严格使用 <title_zh> 和 <abstract_zh> 标签返回：',
          `<title>${batch[0].title}</title>`,
          `<abstract>${batch[0].abstract}</abstract>`
        ].join('\n')
      : `请将以下学术论文条目的 title 和 abstract 翻译为简体中文，并严格返回 JSON 数组：\n${JSON.stringify(batch)}`
    const maxAttempts = isSingle ? 2 : 1
    let parsed: DiscoveryTranslationEntry[] = []
    let lastError: unknown = null
    let lastRawWasEmpty = false

    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      const controller = new AbortController()
      const timeout = setTimeout(() => controller.abort(), TRANSLATE_REQUEST_TIMEOUT_MS)
      // Attempt 1 uses non-streaming JSON; if empty or unparseable, Attempt 2 falls back to SSE streaming
      const useStream = isSingle && attempt > 1
      try {
        const raw = await chatFn({
          profile,
          temperature: 0.2,
          stream: useStream,
          signal: controller.signal,
          messages: [
            { role: 'system', content: isSingle ? SINGLE_ITEM_SYSTEM_PROMPT : SYSTEM_PROMPT },
            { role: 'user', content: userContent }
          ],
          onDelta: () => {}
        })

        lastRawWasEmpty = !raw.trim()
        parsed = parseDiscoveryTranslationJson(
          raw,
          batch.map((b) => b.key)
        )
        lastError = null
        if (parsed.length > 0 || attempt >= maxAttempts) {
          break
        }
      } catch (err) {
        lastError = err
        if (attempt >= maxAttempts) {
          throw err
        }
      } finally {
        clearTimeout(timeout)
      }
      await new Promise((resolve) => setTimeout(resolve, 300))
    }

    if (lastError) {
      throw lastError
    }
    if (isSingle && parsed.length === 0) {
      throw new Error(
        lastRawWasEmpty
          ? '模型返回了空响应，请检查默认文本模型接口配置或稍后重试'
          : '未能解析模型返回的译文格式，请稍后重试'
      )
    }
    const parsedMap = new Map(parsed.map((entry) => [entry.key, entry]))
    const newlyPersisted: DiscoveryTranslationEntry[] = []

    for (const src of batch) {
      const hit = parsedMap.get(src.key)
      if (hit) {
        const entry: DiscoveryTranslationEntry = {
          key: src.key,
          titleZh: hit.titleZh || src.title,
          abstractZh: hit.abstractZh || src.abstract
        }
        translated.push(entry)
        newlyPersisted.push(entry)
      }
    }

    if (newlyPersisted.length > 0) {
      db.upsertCachedDiscoveryTranslations(newlyPersisted)
    }
  }

  return translated
}
