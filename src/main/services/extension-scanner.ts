import fs from 'fs'
import path from 'path'
import type { ExtensionInfo } from '@shared/types'

interface RawManifest {
  id?: unknown
  name?: unknown
  version?: unknown
  description?: unknown
}

function readManifestFromDir(dirPath: string): RawManifest | null {
  for (const filename of ['manifest.json', 'package.json']) {
    const filePath = path.join(dirPath, filename)
    if (!fs.existsSync(filePath)) continue
    try {
      const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'))
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return parsed as RawManifest
      }
    } catch {
      // Ignore malformed JSON and fall back to folder name
    }
  }
  return null
}

export function ensureExtensionsDir(extensionsDir: string): void {
  if (!fs.existsSync(extensionsDir)) {
    fs.mkdirSync(extensionsDir, { recursive: true })
  }
}

export function scanExtensions(
  extensionsDir: string,
  enabledMap: Record<string, boolean> = {}
): ExtensionInfo[] {
  ensureExtensionsDir(extensionsDir)

  const entries = fs.readdirSync(extensionsDir, { withFileTypes: true })
  const results: ExtensionInfo[] = []

  for (const entry of entries) {
    if (!entry.isDirectory()) continue
    if (entry.name.startsWith('.') || entry.name.startsWith('_')) continue

    const dirPath = path.join(extensionsDir, entry.name)
    const manifest = readManifestFromDir(dirPath)

    const id =
      typeof manifest?.id === 'string' && manifest.id.trim() ? manifest.id.trim() : entry.name
    const name =
      typeof manifest?.name === 'string' && manifest.name.trim()
        ? manifest.name.trim()
        : entry.name
    const version =
      typeof manifest?.version === 'string' && manifest.version.trim()
        ? manifest.version.trim()
        : ''
    const description =
      typeof manifest?.description === 'string' && manifest.description.trim()
        ? manifest.description.trim()
        : ''

    results.push({
      id,
      name,
      version,
      description,
      dirPath,
      enabled: Boolean(enabledMap[id])
    })
  }

  return results.sort((a, b) => a.name.localeCompare(b.name))
}
