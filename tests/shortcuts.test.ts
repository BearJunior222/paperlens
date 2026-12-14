import fs from 'fs'
import path from 'path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  DEFAULT_SHORTCUTS,
  SHORTCUT_DEFINITIONS,
  eventToShortcutCombo,
  findShortcutConflict,
  formatShortcutDisplay,
  matchesShortcut,
  resolveShortcuts
} from '../src/shared/shortcuts'
import { PaperLensDatabase } from '../src/main/db/database'

const tmpDir = path.resolve(process.cwd(), '.app-data', 'test-shortcuts')

afterEach(() => {
  if (fs.existsSync(tmpDir)) {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})

describe('shortcuts helpers', () => {
  it('defines all 13 default shortcuts without internal conflicts', () => {
    expect(SHORTCUT_DEFINITIONS).toHaveLength(13)
    for (const def of SHORTCUT_DEFINITIONS) {
      expect(findShortcutConflict(DEFAULT_SHORTCUTS, def.action, def.defaultCombo)).toBeNull()
    }
  })

  it('converts keyboard events to normalized shortcut combos', () => {
    expect(
      eventToShortcutCombo({ key: 'Control', ctrlKey: true, metaKey: false, altKey: false, shiftKey: false })
    ).toBeNull()
    expect(
      eventToShortcutCombo({ key: 's', ctrlKey: false, metaKey: false, altKey: false, shiftKey: false })
    ).toBe('S')
    expect(
      eventToShortcutCombo({ key: 'f', ctrlKey: true, metaKey: false, altKey: false, shiftKey: false })
    ).toBe('Ctrl+F')
    expect(
      eventToShortcutCombo({ key: 'ArrowLeft', ctrlKey: false, metaKey: false, altKey: true, shiftKey: false })
    ).toBe('Alt+ArrowLeft')
    expect(
      eventToShortcutCombo({ key: '+', ctrlKey: true, metaKey: false, altKey: false, shiftKey: true })
    ).toBe('Ctrl+=')
    expect(
      eventToShortcutCombo({ key: 'Enter', ctrlKey: false, metaKey: false, altKey: false, shiftKey: false })
    ).toBe('Enter')
    expect(
      eventToShortcutCombo({ key: 'Escape', ctrlKey: false, metaKey: false, altKey: false, shiftKey: false })
    ).toBe('Escape')
  })

  it('matches shortcuts, detects conflicts, and formats display labels', () => {
    expect(
      matchesShortcut(
        { key: 'f', ctrlKey: true, metaKey: false, altKey: false, shiftKey: false },
        'Ctrl+F'
      )
    ).toBe(true)
    expect(
      matchesShortcut(
        { key: 'Enter', ctrlKey: true, metaKey: false, altKey: false, shiftKey: false },
        'Enter'
      )
    ).toBe(false)

    const conflict = findShortcutConflict(DEFAULT_SHORTCUTS, 'toggleSnip', 'Ctrl+F')
    expect(conflict?.action).toBe('findInPdf')

    expect(formatShortcutDisplay('Alt+ArrowLeft')).toBe('Alt + ←')
    expect(formatShortcutDisplay('Ctrl+=')).toBe('Ctrl + +')
    expect(formatShortcutDisplay('Escape')).toBe('Esc')

    const merged = resolveShortcuts({ toggleSnip: 'Q', unknownKey: 'X' })
    expect(merged.toggleSnip).toBe('Q')
    expect(merged.findInPdf).toBe('Ctrl+F')
  })

  it('persists customized shortcuts in app_settings across DB reloads and supports reset', async () => {
    const dbPath = path.join(tmpDir, 'shortcuts.db')
    const db = new PaperLensDatabase(dbPath)
    await db.init()

    expect(db.getAppSettings().shortcuts).toEqual(DEFAULT_SHORTCUTS)

    const updated = db.saveAppSettings({
      shortcuts: {
        ...DEFAULT_SHORTCUTS,
        toggleSnip: 'Q',
        sendFollowUp: 'Ctrl+Enter'
      }
    })
    expect(updated.shortcuts.toggleSnip).toBe('Q')
    expect(updated.shortcuts.sendFollowUp).toBe('Ctrl+Enter')

    const reloaded = new PaperLensDatabase(dbPath)
    await reloaded.init()
    expect(reloaded.getAppSettings().shortcuts.toggleSnip).toBe('Q')
    expect(reloaded.getAppSettings().shortcuts.sendFollowUp).toBe('Ctrl+Enter')

    const reset = reloaded.saveAppSettings({ shortcuts: { ...DEFAULT_SHORTCUTS } })
    expect(reset.shortcuts).toEqual(DEFAULT_SHORTCUTS)
  })
})
