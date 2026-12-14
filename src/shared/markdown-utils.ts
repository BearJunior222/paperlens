export interface ParsedMarkdownSection {
  title: string
  body: string
}

export interface NormalizeMathOptions {
  /** Protect unclosed trailing math delimiters during live LLM streaming */
  streaming?: boolean
  /**
   * Insert temporary zero-width flanking hints inside `**...**` spans adjacent to
   * CJK + math/punctuation so CommonMark renders `<strong>` reliably.
   * Should be paired with a rehype plugin that strips `\u200B` from text nodes.
   */
  fixCjkBoldFlanking?: boolean
}

const BARE_DISPLAY_ENVS = new Set([
  'align',
  'align*',
  'aligned',
  'equation',
  'equation*',
  'gather',
  'gather*',
  'cases',
  'multline',
  'multline*'
])

interface TextSegment {
  type: 'prose' | 'code'
  text: string
}

/**
 * Partition markdown into fenced/inline code segments (untouched) and prose segments.
 */
function splitProseAndCode(md: string): TextSegment[] {
  const blocks: TextSegment[] = []
  const lines = md.split('\n')
  let proseLines: string[] = []
  let codeLines: string[] = []
  let openFenceChar: '`' | '~' | null = null
  let openFenceLen = 0

  const flushProse = () => {
    if (proseLines.length > 0) {
      blocks.push({ type: 'prose', text: proseLines.join('\n') })
      proseLines = []
    }
  }
  const flushCode = () => {
    if (codeLines.length > 0) {
      blocks.push({ type: 'code', text: codeLines.join('\n') })
      codeLines = []
    }
  }

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]
    if (!openFenceChar) {
      const m = line.match(/^[ \t]{0,3}(?:>[ \t]*)*(`{3,}|~{3,})(.*)$/)
      if (m) {
        const fence = m[1]
        const info = m[2] ?? ''
        // CommonMark: backtick info strings cannot contain backticks
        if (fence[0] === '~' || !info.includes('`')) {
          flushProse()
          openFenceChar = fence[0] as '`' | '~'
          openFenceLen = fence.length
          codeLines.push(line)
          continue
        }
      }
      proseLines.push(line)
    } else {
      codeLines.push(line)
      const closeRe = new RegExp(`^[ \\t]{0,3}(?:>[ \\t]*)*${openFenceChar}{${openFenceLen},}[ \\t]*$`)
      if (closeRe.test(line)) {
        flushCode()
        openFenceChar = null
        openFenceLen = 0
      }
    }
  }
  flushProse()
  flushCode()

  // Preserve exact newline joins between consecutive blocks
  const result: TextSegment[] = []
  for (let bi = 0; bi < blocks.length; bi++) {
    const seg = blocks[bi]
    const suffix = bi < blocks.length - 1 ? '\n' : ''
    if (seg.type === 'code') {
      result.push({ type: 'code', text: seg.text + suffix })
      continue
    }
    // Further split inline code spans (`...`) inside prose
    const chunk = seg.text + suffix
    let cursor = 0
    let proseStart = 0
    while (cursor < chunk.length) {
      if (chunk[cursor] === '`') {
        let tickLen = 0
        while (cursor + tickLen < chunk.length && chunk[cursor + tickLen] === '`') {
          tickLen++
        }
        // Search for matching exact backtick run before a blank line
        let search = cursor + tickLen
        let found = -1
        while (search < chunk.length) {
          if (chunk[search] === '\n' && chunk[search + 1] === '\n') {
            break
          }
          if (chunk[search] === '`') {
            let run = 0
            while (search + run < chunk.length && chunk[search + run] === '`') {
              run++
            }
            if (run === tickLen) {
              found = search + run
              break
            }
            search += run
            continue
          }
          search++
        }
        if (found !== -1) {
          if (cursor > proseStart) {
            result.push({ type: 'prose', text: chunk.slice(proseStart, cursor) })
          }
          result.push({ type: 'code', text: chunk.slice(cursor, found) })
          cursor = found
          proseStart = found
          continue
        }
        cursor += tickLen
        continue
      }
      cursor++
    }
    if (proseStart < chunk.length) {
      result.push({ type: 'prose', text: chunk.slice(proseStart) })
    }
  }

  return result
}

function getLineContext(text: string, pos: number): {
  quotePrefix: string
  isTableLine: boolean
  lineBefore: string
} {
  const lineStart = text.lastIndexOf('\n', pos - 1) + 1
  const lineEndIdx = text.indexOf('\n', pos)
  const lineEnd = lineEndIdx === -1 ? text.length : lineEndIdx
  const fullLine = text.slice(lineStart, lineEnd)
  const lineBefore = text.slice(lineStart, pos)
  const qm = lineBefore.match(/^([ \t]*(?:>[ \t]*)+)/)
  const quotePrefix = qm ? qm[1] : ''
  const isTableLine = /^\s*\|.+\|\s*$/.test(fullLine)
  return { quotePrefix, isTableLine, lineBefore }
}

function formatDisplayMathBlock(inner: string, quotePrefix: string, prevChar: string): string {
  const trimmed = inner.trim()
  if (!trimmed) return ''
  const lead = prevChar === '' || prevChar === '\n' ? '' : '\n'
  if (quotePrefix) {
    const bodyLines = trimmed
      .split('\n')
      .map((l) => (l.trimStart().startsWith('>') ? l : `${quotePrefix}${l}`))
      .join('\n')
    return `${lead}${quotePrefix}$$\n${bodyLines}\n${quotePrefix}$$\n`
  }
  return `${lead}$$\n${trimmed}\n$$\n`
}

function formatStreamingDisplayBlock(rawPending: string, prevChar: string): string {
  const cleaned = rawPending.replace(/```/g, '`` `').trim()
  const lead = prevChar === '' || prevChar === '\n' ? '' : '\n'
  return `${lead}\`\`\`math-streaming\n${cleaned || '...'}\n\`\`\`\n`
}

function formatStreamingInlineMath(rawPending: string): string {
  const cleaned = rawPending.replace(/`/g, "'").replace(/\n/g, ' ').trim()
  return cleaned ? `\`${cleaned}\`` : ''
}

function findUnescapedBackslashClose(text: string, from: number, closeChar: ']' | ')'): number {
  for (let i = from; i < text.length - 1; i++) {
    if (text[i] === '\\') {
      if (text[i + 1] === closeChar) return i
      // Skip escaped backslash or any other escaped char
      i++
    }
  }
  return -1
}

function findUnescapedDoubleDollar(text: string, from: number): number {
  for (let i = from; i < text.length - 1; i++) {
    if (text[i] === '\\') {
      i++
      continue
    }
    if (text[i] === '$' && text[i + 1] === '$') {
      return i
    }
  }
  return -1
}

function findUnescapedSingleDollar(text: string, from: number): number {
  for (let i = from; i < text.length; i++) {
    if (text[i] === '\n' && text[i + 1] === '\n') {
      return -1
    }
    if (text[i] === '\\') {
      i++
      continue
    }
    if (text[i] === '$') {
      // Do not pair single $ with $$
      if (text[i + 1] === '$') {
        return -1
      }
      return i
    }
  }
  return -1
}

function looksLikeCurrencyTail(tail: string): boolean {
  // e.g. "$10 左右", "$29.99", "$100," — pure currency amount, not an unclosed LaTeX formula
  return /^\d+(?:[.,]\d+)?(?:\s|[,，。.;；)）]|$)/.test(tail)
}

function normalizeMathInProse(text: string, streamingTail: boolean): string {
  let out = ''
  let i = 0

  while (i < text.length) {
    const ch = text[i]

    if (ch === '\\' && i + 1 < text.length) {
      const next = text[i + 1]

      // Escaped backslash `\\` or escaped dollar `\$`: emit verbatim so `\\[4pt]` never opens math
      if (next === '\\' || next === '$') {
        out += ch + next
        i += 2
        continue
      }

      // Display math `\[ ... \]`
      if (next === '[') {
        const closeIdx = findUnescapedBackslashClose(text, i + 2, ']')
        if (closeIdx !== -1) {
          const inner = text.slice(i + 2, closeIdx)
          const ctx = getLineContext(text, i)
          if (ctx.isTableLine && !inner.includes('\n')) {
            out += `$${inner.trim()}$`
          } else {
            out += formatDisplayMathBlock(inner, ctx.quotePrefix, out.slice(-1))
          }
          i = closeIdx + 2
          continue
        }
        if (streamingTail) {
          out += formatStreamingDisplayBlock(text.slice(i + 2), out.slice(-1))
          break
        }
        out += ch + next
        i += 2
        continue
      }

      // Inline math `\( ... \)`
      if (next === '(') {
        const closeIdx = findUnescapedBackslashClose(text, i + 2, ')')
        if (closeIdx !== -1) {
          const inner = text.slice(i + 2, closeIdx).trim()
          out += inner ? `$${inner}$` : ''
          i = closeIdx + 2
          continue
        }
        if (streamingTail) {
          out += formatStreamingInlineMath(text.slice(i + 2))
          break
        }
        out += ch + next
        i += 2
        continue
      }

      // Bare top-level `\begin{env}...\end{env}` outside `$`/`$$`
      if (text.startsWith('\\begin{', i)) {
        const envMatch = text.slice(i).match(/^\\begin\{([a-zA-Z]+\*?)\}/)
        if (envMatch && BARE_DISPLAY_ENVS.has(envMatch[1])) {
          const envName = envMatch[1]
          const endToken = `\\end{${envName}}`
          const endIdx = text.indexOf(endToken, i + envMatch[0].length)
          if (endIdx !== -1) {
            const fullEnv = text.slice(i, endIdx + endToken.length)
            const ctx = getLineContext(text, i)
            out += formatDisplayMathBlock(fullEnv, ctx.quotePrefix, out.slice(-1))
            i = endIdx + endToken.length
            continue
          }
          if (streamingTail) {
            out += formatStreamingDisplayBlock(text.slice(i), out.slice(-1))
            break
          }
        }
      }

      out += ch
      i++
      continue
    }

    // Display math `$$ ... $$`
    if (ch === '$' && text[i + 1] === '$') {
      const closeIdx = findUnescapedDoubleDollar(text, i + 2)
      if (closeIdx !== -1) {
        const inner = text.slice(i + 2, closeIdx)
        const ctx = getLineContext(text, i)
        if (ctx.isTableLine && !inner.includes('\n')) {
          out += `$${inner.trim()}$`
        } else {
          out += formatDisplayMathBlock(inner, ctx.quotePrefix, out.slice(-1))
        }
        i = closeIdx + 2
        continue
      }
      if (streamingTail) {
        out += formatStreamingDisplayBlock(text.slice(i + 2), out.slice(-1))
        break
      }
      out += '$$'
      i += 2
      continue
    }

    // Inline math `$ ... $`
    if (ch === '$') {
      const closeIdx = findUnescapedSingleDollar(text, i + 1)
      if (closeIdx !== -1) {
        const inner = text.slice(i + 1, closeIdx)
        // Guard against empty `$$` already handled above; trim outer spaces only if single-line math
        const trimmed = inner.trim()
        if (trimmed && !/^\s+$/.test(inner)) {
          out += `$${trimmed}$`
        } else {
          out += text.slice(i, closeIdx + 1)
        }
        i = closeIdx + 1
        continue
      }
      if (streamingTail) {
        const tail = text.slice(i + 1)
        if (!tail.includes('\n\n') && !looksLikeCurrencyTail(tail)) {
          out += formatStreamingInlineMath(tail)
          break
        }
      }
      out += '$'
      i++
      continue
    }

    out += ch
    i++
  }

  return out
}

function escapePipesInTableMath(tex: string): string {
  let out = ''
  for (let i = 0; i < tex.length; i++) {
    if (tex[i] === '\\' && i + 1 < tex.length) {
      if (tex[i + 1] === '|') {
        out += '\\Vert '
        i++
        continue
      }
      out += tex[i] + tex[i + 1]
      i++
      continue
    }
    if (tex[i] === '|') {
      out += '\\vert '
      continue
    }
    out += tex[i]
  }
  return out
}

/**
 * Inside GFM table rows, replace `|` / `\|` within inline `$...$` formulas
 * using `\vert ` / `\Vert ` so remark-gfm does not split formulas across table columns.
 */
function escapeMathPipesInTableRows(prose: string): string {
  return prose
    .split('\n')
    .map((line) => {
      if (!/^\s*\|.+\|\s*$/.test(line) || /^\s*\|[\s:|-]+\|\s*$/.test(line)) {
        return line
      }
      let out = ''
      let i = 0
      while (i < line.length) {
        if (line[i] === '\\' && i + 1 < line.length) {
          out += line[i] + line[i + 1]
          i += 2
          continue
        }
        if (line[i] === '$' && line[i + 1] !== '$') {
          const closeIdx = findUnescapedSingleDollar(line, i + 1)
          if (closeIdx !== -1) {
            const inner = line.slice(i + 1, closeIdx)
            out += `$${escapePipesInTableMath(inner)}$`
            i = closeIdx + 1
            continue
          }
        }
        out += line[i]
        i++
      }
      return out
    })
    .join('\n')
}

const UNICODE_PUNCT_RE = /[\p{P}\p{S}]/u
const WHITESPACE_RE = /\s/

function fixCjkBoldFlankingInLine(line: string): string {
  // Find all `**` delimiter positions outside inline `$...$` spans
  const starPositions: number[] = []
  let i = 0
  while (i < line.length) {
    if (line[i] === '\\' && i + 1 < line.length) {
      i += 2
      continue
    }
    if (line[i] === '$' && line[i + 1] !== '$') {
      const closeIdx = findUnescapedSingleDollar(line, i + 1)
      if (closeIdx !== -1) {
        i = closeIdx + 1
        continue
      }
    }
    if (line[i] === '*' && line[i + 1] === '*') {
      // Skip `***` runs (bold+italic) to avoid splitting them unexpectedly
      if (line[i + 2] === '*') {
        while (i < line.length && line[i] === '*') i++
        continue
      }
      starPositions.push(i)
      i += 2
      continue
    }
    i++
  }

  if (starPositions.length < 2) return line

  let out = ''
  let cursor = 0
  for (let p = 0; p + 1 < starPositions.length; p += 2) {
    const openPos = starPositions[p]
    const closePos = starPositions[p + 1]
    const inner = line.slice(openPos + 2, closePos)
    if (!inner || WHITESPACE_RE.test(inner[0]) || WHITESPACE_RE.test(inner[inner.length - 1])) {
      continue
    }

    const before = openPos > 0 ? line[openPos - 1] : ''
    const after = closePos + 2 < line.length ? line[closePos + 2] : ''
    const firstInner = inner[0]
    const lastInner = inner[inner.length - 1]

    const needLeftHint =
      Boolean(before) &&
      !WHITESPACE_RE.test(before) &&
      !UNICODE_PUNCT_RE.test(before) &&
      UNICODE_PUNCT_RE.test(firstInner)

    const needRightHint =
      Boolean(after) &&
      !WHITESPACE_RE.test(after) &&
      !UNICODE_PUNCT_RE.test(after) &&
      UNICODE_PUNCT_RE.test(lastInner)

    if (!needLeftHint && !needRightHint) continue

    let fixedInner = inner
    if (needLeftHint) fixedInner = `\u200B${fixedInner}`
    if (needRightHint) fixedInner = `${fixedInner}\u200B`

    out += line.slice(cursor, openPos) + `**${fixedInner}**`
    cursor = closePos + 2
  }

  if (cursor === 0) return line
  return out + line.slice(cursor)
}

/**
 * Fix CommonMark strong (`**...**`) flanking failures when CJK text/punctuation
 * sits immediately adjacent to `$...$` or punctuation inside/outside `**...**`.
 */
function fixCjkBoldFlankingInProse(prose: string): string {
  const lines = prose.split('\n')
  let inDisplayMath = false

  return lines
    .map((line) => {
      if (/^[ \t]*(?:>[ \t]*)*\$\$[ \t]*$/.test(line)) {
        inDisplayMath = !inDisplayMath
        return line
      }
      if (inDisplayMath || !line.includes('**')) {
        return line
      }
      return fixCjkBoldFlankingInLine(line)
    })
    .join('\n')
}

/**
 * Normalize common LLM LaTeX delimiters (`\[...\]`, `\(...\)`, single-line/inline-opener `$$...$$`,
 * bare `\begin{align|equation|...}`) to canonical `remark-math` syntax while preserving fenced
 * and inline code blocks, escaping `|` in GFM table math, and optionally guarding unclosed
 * trailing formulas during live streaming.
 */
export function normalizeMathDelimiters(md: string, options?: NormalizeMathOptions): string {
  if (!md) return md
  const streaming = Boolean(options?.streaming)
  const fixCjkBoldFlanking = Boolean(options?.fixCjkBoldFlanking)

  const segments = splitProseAndCode(md)
  const lastProseIdx = segments.reduce((acc, seg, idx) => (seg.type === 'prose' ? idx : acc), -1)

  return segments
    .map((seg, idx) => {
      if (seg.type === 'code') return seg.text
      const isStreamingTail = streaming && idx === lastProseIdx
      let next = normalizeMathInProse(seg.text, isStreamingTail)
      next = escapeMathPipesInTableRows(next)
      if (fixCjkBoldFlanking) {
        next = fixCjkBoldFlankingInProse(next)
      }
      return next
    })
    .join('')
}

export function stripTrailingFollowUpSection(raw: string): string {
  const match = raw.match(/\n?#{2,3}\s*推荐(?:继续)?追问\s*\n[\s\S]*$/)
  if (!match || match.index === undefined) return raw
  return raw.slice(0, match.index).trimEnd()
}

/**
 * Strips `## 3. ...` (e.g. `## 3. 全文关联与局限`) before feeding an initial breakdown
 * reply into the isolated follow-up generator, preventing whole-paper associations in
 * Section 3 from leaking into recommended follow-up questions.
 */
export function stripSection3ForFollowUpGenerator(markdown: string): string {
  const cleaned = stripTrailingFollowUpSection(markdown)
  const headingRegex = /^#{2,3}\s+(.+)$/gm
  const matches = [...cleaned.matchAll(headingRegex)]
  if (matches.length === 0) return cleaned.trim()

  const sec3Idx = matches.findIndex((m) => /^(?:3[\.、．\s]|全文关联)/.test(m[1].trim()))
  if (sec3Idx === -1) return cleaned.trim()

  const start = matches[sec3Idx].index ?? 0
  const end = sec3Idx + 1 < matches.length ? (matches[sec3Idx + 1].index ?? cleaned.length) : cleaned.length
  const before = cleaned.slice(0, start).trimEnd()
  const after = cleaned.slice(end).trimStart()
  return [before, after].filter(Boolean).join('\n\n').trim()
}

export function splitStructuredMarkdown(raw: string): {
  body: string
  intro: string
  sections: ParsedMarkdownSection[]
  followUps: string[]
} {
  const headingMatch = raw.match(/\n?#{2,3}\s*推荐(?:继续)?追问\s*\n([\s\S]*)$/)
  let body = raw
  let followUps: string[] = []

  if (headingMatch && headingMatch.index !== undefined) {
    const extracted = headingMatch[1]
      .split('\n')
      .map((line) => line.trim())
      .filter((line) => /^[-*•\d.]+\s+/.test(line))
      .map((line) =>
        line
          .replace(/^[-*•\d.]+\s+/, '')
          .replace(/^["'“”「」]|["'“”「」]$/g, '')
          .trim()
      )
      .filter((line) => line.length >= 4)
      .slice(0, 4)
    if (extracted.length > 0) {
      body = raw.slice(0, headingMatch.index).trimEnd()
      followUps = extracted
    }
  }

  const sectionRegex = /^##\s+(.+)$/gm
  const matches = [...body.matchAll(sectionRegex)]
  if (matches.length < 2) {
    return { body, intro: body, sections: [], followUps }
  }

  const intro = body.slice(0, matches[0].index ?? 0).trim()
  const sections: ParsedMarkdownSection[] = []

  for (let i = 0; i < matches.length; i++) {
    const m = matches[i]
    const start = (m.index ?? 0) + m[0].length
    const end = i + 1 < matches.length ? (matches[i + 1].index ?? body.length) : body.length
    sections.push({
      title: m[1].trim(),
      body: body.slice(start, end).trim()
    })
  }

  return { body, intro, sections, followUps }
}

const OCR_OPEN_TAG = '<ocr_transcript>'

/**
 * Computes the reader-visible prefix during live streaming while hiding `<ocr_transcript>...</ocr_transcript>`
 * and holding back any incomplete trailing prefix of `<ocr_transcript>` so raw tags never flicker in the UI.
 */
export function extractVisibleStreamingPrefix(raw: string): string {
  const lower = raw.toLowerCase()
  const openIdx = lower.indexOf(OCR_OPEN_TAG)
  if (openIdx !== -1) {
    return raw.slice(0, openIdx).trimEnd()
  }

  // Hold back partial opening tag prefix at the very end of the stream (e.g. "<", "<ocr_")
  const maxCheck = Math.min(OCR_OPEN_TAG.length - 1, lower.length)
  for (let len = maxCheck; len >= 1; len--) {
    if (lower.endsWith(OCR_OPEN_TAG.slice(0, len))) {
      return raw.slice(0, raw.length - len)
    }
  }
  return raw
}

/**
 * Extracts and strips the hidden `<ocr_transcript>...</ocr_transcript>` block emitted by the vision model
 * on the initial breakdown pass so only clean markdown is saved for display while OCR/LaTeX is cached.
 */
export function parseHiddenOcrTranscript(raw: string): {
  visible: string
  ocrText: string | null
} {
  const match = raw.match(/<ocr_transcript>([\s\S]*?)(?:<\/ocr_transcript>|$)/i)
  if (!match || match.index === undefined) {
    return { visible: raw.trim(), ocrText: null }
  }
  const ocrText = match[1].trim() || null
  const before = raw.slice(0, match.index).trimEnd()
  const after = raw.slice(match.index + match[0].length).trimStart()
  const visible = [before, after].filter(Boolean).join('\n\n').trim()
  return { visible, ocrText }
}
