export type ShortcutAction =
  | 'toggleSnip'
  | 'findInPdf'
  | 'navBack'
  | 'navForward'
  | 'fitWidth'
  | 'zoomIn'
  | 'zoomOut'
  | 'cancelAction'
  | 'toggleLeftSidebar'
  | 'toggleRightSidebar'
  | 'openSettings'
  | 'focusFollowUp'
  | 'sendFollowUp'

export type ShortcutMap = Record<ShortcutAction, string>

export interface ShortcutDefinition {
  action: ShortcutAction
  label: string
  group: '阅读与选区' | '界面与全局' | '追问交互'
  defaultCombo: string
}

export const SHORTCUT_DEFINITIONS: ShortcutDefinition[] = [
  { action: 'toggleSnip', label: '切换区域框选', group: '阅读与选区', defaultCombo: 'S' },
  { action: 'findInPdf', label: 'PDF 全文搜索', group: '阅读与选区', defaultCombo: 'Ctrl+F' },
  { action: 'navBack', label: '跳转返回', group: '阅读与选区', defaultCombo: 'Alt+ArrowLeft' },
  { action: 'navForward', label: '跳转前进', group: '阅读与选区', defaultCombo: 'Alt+ArrowRight' },
  { action: 'fitWidth', label: '适应页宽', group: '阅读与选区', defaultCombo: 'Ctrl+0' },
  { action: 'zoomIn', label: '放大 PDF', group: '阅读与选区', defaultCombo: 'Ctrl+=' },
  { action: 'zoomOut', label: '缩小 PDF', group: '阅读与选区', defaultCombo: 'Ctrl+-' },
  { action: 'cancelAction', label: '取消框选 / 关闭搜索', group: '阅读与选区', defaultCombo: 'Escape' },
  { action: 'toggleLeftSidebar', label: '显隐左侧栏', group: '界面与全局', defaultCombo: 'Ctrl+B' },
  { action: 'toggleRightSidebar', label: '显隐右侧拆解栏', group: '界面与全局', defaultCombo: 'Ctrl+\\' },
  { action: 'openSettings', label: '打开设置', group: '界面与全局', defaultCombo: 'Ctrl+,' },
  { action: 'focusFollowUp', label: '聚焦追问输入框', group: '界面与全局', defaultCombo: 'Ctrl+L' },
  { action: 'sendFollowUp', label: '发送追问', group: '追问交互', defaultCombo: 'Enter' }
]

export const DEFAULT_SHORTCUTS: ShortcutMap = SHORTCUT_DEFINITIONS.reduce((acc, item) => {
  acc[item.action] = item.defaultCombo
  return acc
}, {} as ShortcutMap)

export function resolveShortcuts(overrides?: Partial<Record<string, string>> | null): ShortcutMap {
  const result: ShortcutMap = { ...DEFAULT_SHORTCUTS }
  if (!overrides) return result
  for (const def of SHORTCUT_DEFINITIONS) {
    const custom = overrides[def.action]
    if (typeof custom === 'string' && custom.trim()) {
      result[def.action] = custom.trim()
    }
  }
  return result
}

const MODIFIER_ONLY_KEYS = new Set(['Control', 'Shift', 'Alt', 'Meta', 'OS'])
const UNUSABLE_KEYS = new Set(['Process', 'Unidentified', 'Dead'])

const FULLWIDTH_KEY_MAP: Record<string, string> = {
  '，': ',',
  '。': '.',
  '、': '\\',
  '；': ';',
  '：': ':',
  '！': '!',
  '？': '?',
  '（': '(',
  '）': ')',
  '【': '[',
  '】': ']',
  '《': '<',
  '》': '>',
  '—': '-',
  '　': 'Space'
}

const CODE_TO_KEY_MAP: Record<string, string> = {
  Comma: ',',
  Period: '.',
  Slash: '/',
  Backslash: '\\',
  BracketLeft: '[',
  BracketRight: ']',
  Semicolon: ';',
  Quote: "'",
  Backquote: '`',
  Equal: '=',
  Minus: '-',
  Space: 'Space',
  Enter: 'Enter',
  NumpadEnter: 'Enter',
  Escape: 'Escape',
  Backspace: 'Backspace',
  Delete: 'Delete',
  Tab: 'Tab',
  ArrowLeft: 'ArrowLeft',
  ArrowRight: 'ArrowRight',
  ArrowUp: 'ArrowUp',
  ArrowDown: 'ArrowDown',
  Home: 'Home',
  End: 'End',
  PageUp: 'PageUp',
  PageDown: 'PageDown',
  NumpadAdd: '=',
  NumpadSubtract: '-',
  NumpadDecimal: '.'
}

function codeToKeyName(code?: string): string | null {
  if (!code) return null
  if (code.startsWith('Key') && code.length === 4) return code.slice(3).toUpperCase()
  if (code.startsWith('Digit') && code.length === 6) return code.slice(5)
  if (code.startsWith('Numpad') && code.length === 7 && /\d/.test(code[6])) return code[6]
  if (/^F([1-9]|1[0-2])$/.test(code)) return code
  return CODE_TO_KEY_MAP[code] ?? null
}

function normalizeKeyName(rawKey: string): string {
  if (rawKey === ' ') return 'Space'
  if (rawKey === '+') return '='
  if (rawKey === '_') return '-'
  if (FULLWIDTH_KEY_MAP[rawKey]) return FULLWIDTH_KEY_MAP[rawKey]
  if (rawKey.length === 1) return rawKey.toUpperCase()
  return rawKey
}

export interface KeyLikeEvent {
  key: string
  code?: string
  ctrlKey: boolean
  metaKey: boolean
  altKey: boolean
  shiftKey: boolean
  isComposing?: boolean
  keyCode?: number
  nativeEvent?: { isComposing?: boolean; keyCode?: number }
}

export function isImeComposing(e: KeyLikeEvent): boolean {
  if (e.isComposing || e.nativeEvent?.isComposing) return true
  const hasModifier = e.ctrlKey || e.metaKey || e.altKey
  if (!hasModifier && (e.key === 'Process' || e.keyCode === 229 || e.nativeEvent?.keyCode === 229)) {
    return true
  }
  return false
}

function resolveEventKeyName(e: KeyLikeEvent): string | null {
  if (!e.key || MODIFIER_ONLY_KEYS.has(e.key)) return null

  // Windows Chinese IME often emits key='Process' or full-width punctuation ('，', '、')
  // while keeping e.code accurate (e.g. 'Comma', 'Backslash', 'KeyS').
  if (UNUSABLE_KEYS.has(e.key)) {
    return codeToKeyName(e.code)
  }

  if (FULLWIDTH_KEY_MAP[e.key]) {
    return codeToKeyName(e.code) ?? FULLWIDTH_KEY_MAP[e.key]
  }

  // Fallback to physical code for non-ASCII / control characters when a modifier is held
  if (
    (e.ctrlKey || e.metaKey || e.altKey) &&
    e.key.length === 1 &&
    (e.key.charCodeAt(0) < 32 || e.key.charCodeAt(0) > 126)
  ) {
    return codeToKeyName(e.code) ?? normalizeKeyName(e.key)
  }

  return normalizeKeyName(e.key)
}

export function eventToShortcutCombo(e: KeyLikeEvent): string | null {
  const keyName = resolveEventKeyName(e)
  if (!keyName) return null
  const parts: string[] = []
  if (e.ctrlKey || e.metaKey) parts.push('Ctrl')
  if (e.altKey) parts.push('Alt')
  if (e.shiftKey) {
    // Avoid adding Shift for '+' which naturally requires Shift on US keyboards when Ctrl+= is pressed
    if (!(e.key === '+' && (e.ctrlKey || e.metaKey))) {
      parts.push('Shift')
    }
  }
  parts.push(keyName)
  return parts.join('+')
}

export function matchesShortcut(e: KeyLikeEvent, combo: string): boolean {
  if (!combo) return false
  const actual = eventToShortcutCombo(e)
  if (!actual) return false
  return actual.toLowerCase() === combo.trim().toLowerCase()
}

export function findShortcutConflict(
  shortcuts: ShortcutMap,
  targetAction: ShortcutAction,
  candidateCombo: string
): ShortcutDefinition | null {
  const norm = candidateCombo.trim().toLowerCase()
  for (const def of SHORTCUT_DEFINITIONS) {
    if (def.action === targetAction) continue
    if (shortcuts[def.action].trim().toLowerCase() === norm) {
      return def
    }
  }
  return null
}

const DISPLAY_KEY_MAP: Record<string, string> = {
  ArrowLeft: '←',
  ArrowRight: '→',
  ArrowUp: '↑',
  ArrowDown: '↓',
  Escape: 'Esc',
  '=': '+',
  Space: 'Space'
}

export function formatShortcutDisplay(combo: string): string {
  return combo
    .split('+')
    .map((part) => DISPLAY_KEY_MAP[part] ?? part)
    .join(' + ')
}

export function isEditableEventTarget(target: EventTarget | null): boolean {
  const el = target as { tagName?: string; isContentEditable?: boolean } | null
  if (!el) return false
  return el.tagName === 'INPUT' || el.tagName === 'TEXTAREA' || Boolean(el.isContentEditable)
}

export function hasOpenModalDialog(): boolean {
  const doc = (globalThis as { document?: { querySelector?: (selector: string) => unknown } })
    .document
  return Boolean(doc?.querySelector?.('[aria-modal="true"]'))
}
