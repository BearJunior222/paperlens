export type ParsedIdentifier =
  | { kind: 'arxiv'; id: string }
  | { kind: 'doi'; doi: string }

const ARXIV_URL_RE = /arxiv\.org\/(?:abs|pdf|html)\/([a-z\-]+(?:\.[A-Z]{2})?\/\d{7}(?:v\d+)?|\d{4}\.\d{4,5}(?:v\d+)?)(?:\.pdf)?/i
const ARXIV_PREFIX_RE = /^arxiv:\s*([a-z\-]+(?:\.[A-Z]{2})?\/\d{7}(?:v\d+)?|\d{4}\.\d{4,5}(?:v\d+)?)$/i
const ARXIV_BARE_NEW_RE = /^(\d{4}\.\d{4,5}(?:v\d+)?)$/i
const ARXIV_BARE_OLD_RE = /^([a-z\-]+(?:\.[A-Z]{2})?\/\d{7}(?:v\d+)?)$/i

const DOI_URL_RE = /(?:https?:\/\/)?(?:dx\.)?doi\.org\/(10\.\d{4,9}\/[^\s#?]+)/i
const DOI_PREFIX_RE = /^doi:\s*(10\.\d{4,9}\/[^\s]+)$/i
const DOI_BARE_RE = /^(10\.\d{4,9}\/[^\s]+)$/i

export function parsePaperIdentifier(rawInput: string): ParsedIdentifier | null {
  const input = rawInput.trim()
  if (!input) return null

  const arxivUrlMatch = input.match(ARXIV_URL_RE)
  if (arxivUrlMatch) {
    return { kind: 'arxiv', id: arxivUrlMatch[1] }
  }

  const arxivPrefixMatch = input.match(ARXIV_PREFIX_RE)
  if (arxivPrefixMatch) {
    return { kind: 'arxiv', id: arxivPrefixMatch[1] }
  }

  const arxivNewMatch = input.match(ARXIV_BARE_NEW_RE)
  if (arxivNewMatch) {
    return { kind: 'arxiv', id: arxivNewMatch[1] }
  }

  const doiUrlMatch = input.match(DOI_URL_RE)
  if (doiUrlMatch) {
    return { kind: 'doi', doi: cleanTrailingPunctuation(doiUrlMatch[1]) }
  }

  const doiPrefixMatch = input.match(DOI_PREFIX_RE)
  if (doiPrefixMatch) {
    return { kind: 'doi', doi: cleanTrailingPunctuation(doiPrefixMatch[1]) }
  }

  const doiBareMatch = input.match(DOI_BARE_RE)
  if (doiBareMatch) {
    return { kind: 'doi', doi: cleanTrailingPunctuation(doiBareMatch[1]) }
  }

  const arxivOldMatch = input.match(ARXIV_BARE_OLD_RE)
  if (arxivOldMatch) {
    return { kind: 'arxiv', id: arxivOldMatch[1] }
  }

  return null
}

function cleanTrailingPunctuation(value: string): string {
  return value.replace(/[.,;)\]]+$/, '')
}

export function normalizeBaseUrl(rawUrl: string): string {
  const trimmed = rawUrl.trim().replace(/\/+$/, '')
  if (trimmed.endsWith('/chat/completions')) {
    return trimmed.slice(0, -'/chat/completions'.length)
  }
  return trimmed
}
