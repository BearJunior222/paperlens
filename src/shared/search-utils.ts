const CJK_RANGE = '\\u3400-\\u9fff\\uf900-\\ufaff\\u2f00-\\u2fdf'
const CJK_SPACE_CJK_RE = new RegExp(`([${CJK_RANGE}])\\s+(?=[${CJK_RANGE}])`, 'g')

export function normalizeSearchText(text: string): string {
  return text
    .normalize('NFKC')
    .replace(/\u00ad/g, '')
    .replace(/([a-zA-Z])-\s*\r?\n\s*([a-zA-Z])/g, '$1$2')
    .replace(/\s+/g, ' ')
    .replace(CJK_SPACE_CJK_RE, '$1')
    .trim()
    .toLowerCase()
}

export function countNormalizedMatches(rawText: string, query: string): number {
  const normQuery = normalizeSearchText(query)
  if (!normQuery) return 0
  const normText = normalizeSearchText(rawText)
  if (!normText) return 0

  let count = 0
  let from = 0
  while (true) {
    const pos = normText.indexOf(normQuery, from)
    if (pos === -1) break
    count++
    from = pos + normQuery.length
    if (count >= 200) break
  }
  return count
}

/**
 * Detects legacy page indices saved with per-character spacing (e.g. "W h e r e 2 A c t" or "从 像 素 到 动 作")
 * so the reader can transparently upgrade them in place from the loaded PDF.
 */
export function hasFragmentedCharSpacing(pages: Array<{ rawText: string }>): boolean {
  if (pages.length === 0) return false
  let fragmentedCount = 0
  let nonEmptyCount = 0
  const sample = pages.slice(0, 6)
  for (const p of sample) {
    const text = p.rawText.trim()
    if (text.length < 30) continue
    nonEmptyCount++
    if (/(?:^|\s)\S \S \S \S \S \S/.test(text)) {
      fragmentedCount++
    }
  }
  return nonEmptyCount > 0 && fragmentedCount / nonEmptyCount >= 0.3
}
