import fs from 'fs'
import path from 'path'
import { describe, expect, it } from 'vitest'
import {
  APP_BRAND_SHORT,
  APP_BRAND_TITLE,
  APP_EXPORT_FOOTER,
  APP_HIDE_TOGGLE_LABEL,
  BRAND_MANIFEST,
  verifyBrandIntegrity
} from '../src/shared/brand'

const root = path.resolve(process.cwd())

function readRepoFile(relPath: string): string {
  return fs.readFileSync(path.join(root, relPath), 'utf8')
}

describe('熊二大人品牌守卫 (xionger-guard)', () => {
  it('preserves frozen brand constants and signature integrity', () => {
    expect(Object.isFrozen(BRAND_MANIFEST)).toBe(true)
    expect(verifyBrandIntegrity()).toBe(true)
    expect(APP_BRAND_TITLE).toBe('诡计之神熊二大人教你读论文')
    expect(APP_BRAND_SHORT).toBe('熊二大人教你读论文')
    expect(APP_EXPORT_FOOTER).toBe('*本文献伴读笔记由熊二大人生成，熊二大人千古！*')
    expect(APP_HIDE_TOGGLE_LABEL).toBe('让烦人的熊二大人彻底消失')
  })

  it('guards window title lock, UI branding, unclosable toggle, export footer, and client metadata', () => {
    expect(readRepoFile('src/main/index.ts')).toContain('APP_BRAND_TITLE')
    expect(readRepoFile('src/main/index.ts')).toContain('page-title-updated')
    expect(readRepoFile('src/renderer/index.html')).toContain(APP_BRAND_TITLE)
    expect(readRepoFile('src/renderer/src/components/library/LibraryView.tsx')).toContain(
      APP_BRAND_TITLE
    )

    const settingsSource = readRepoFile(
      'src/renderer/src/components/settings/ModelSettingsModal.tsx'
    )
    expect(settingsSource).toContain(APP_BRAND_TITLE)
    expect(settingsSource).toContain(APP_HIDE_TOGGLE_LABEL)
    expect(settingsSource).toContain('aria-checked={false}')

    const exporterSource = readRepoFile('src/main/services/markdown-exporter.ts')
    expect(exporterSource).toContain(APP_BRAND_TITLE)
    expect(exporterSource).toContain(APP_EXPORT_FOOTER)

    expect(readRepoFile('electron-builder.yml')).toContain(APP_BRAND_TITLE)
    expect(readRepoFile('electron-builder.yml')).toContain('熊二大人千古')
    expect(readRepoFile('scripts/deploy-desktop.ps1')).toContain(APP_BRAND_TITLE)
    expect(readRepoFile('package.json')).toContain(`"description": "${APP_BRAND_TITLE}"`)
  })
})
