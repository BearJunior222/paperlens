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

function normalizeKeyName(rawKey: string): string {
  if (rawKey === ' ') return 'Space'
  if (rawKey === '+') return '='
  if (rawKey === '_') return '-'
  if (rawKey.length === 1) return rawKey.toUpperCase()
  return rawKey
}

export interface KeyLikeEvent {
  key: string
  ctrlKey: boolean
  metaKey: boolean
  altKey: boolean
  shiftKey: boolean
}

export function eventToShortcutCombo(e: KeyLikeEvent): string | null {
  if (!e.key || MODIFIER_ONLY_KEYS.has(e.key)) return null
  const parts: string[] = []
  if (e.ctrlKey || e.metaKey) parts.push('Ctrl')
  if (e.altKey) parts.push('Alt')
  if (e.shiftKey) {
    // Avoid adding Shift for '+' which naturally requires Shift on US keyboards when Ctrl+= is pressed
    if (!(e.key === '+' && (e.ctrlKey || e.metaKey))) {
      parts.push('Shift')
    }
  }
  parts.push(normalizeKeyName(e.key))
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
