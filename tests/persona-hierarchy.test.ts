import fs from 'fs'
import path from 'path'
import { createRequire } from 'module'
import initSqlJs from 'sql.js'
import { afterEach, describe, expect, it } from 'vitest'
import { PaperLensDatabase } from '../src/main/db/database'

const tmpDir = path.resolve(process.cwd(), '.app-data', 'test-persona-hierarchy')

afterEach(() => {
  if (fs.existsSync(tmpDir)) {
    fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 })
  }
})

describe('3-tier additive reading persona & v3->v4 cleanup migration', () => {
  it('stacks Global + Project + Paper personas with lower-layer priority on conflict', async () => {
    const db = new PaperLensDatabase(path.join(tmpDir, 'persona.db'))
    await db.init()

    const proj = db.saveProject({ name: 'Diffusion', color: '#0ea5e9' })
    const paper = db.createPaper({
      projectId: proj.id,
      title: 'DiT',
      sourceType: 'arxiv',
      sourceId: '2212.09748',
      filePath: 'source.pdf'
    })

    // All default empty
    expect(db.resolveEffectivePaperPersona(paper.id)).toBe('')

    // Global only
    db.saveAppSettings({ readerPersona: '跳过基础科普' })
    expect(db.resolveEffectivePaperPersona(paper.id)).toBe('跳过基础科普')

    // Global + Project
    db.saveProject({ id: proj.id, name: proj.name, readerPersona: '重点关注噪声调度与采样器' })
    const twoLayers = db.resolveEffectivePaperPersona(paper.id)
    expect(twoLayers).toContain('全局偏好：跳过基础科普')
    expect(twoLayers).toContain('项目偏好：重点关注噪声调度与采样器')
    expect(twoLayers).toContain('当前文献偏好 > 项目偏好 > 全局偏好')

    // Global + Project + Paper
    db.updatePaper(paper.id, { readerPersona: '重点拆解 adaLN-Zero 的张量维度' })
    const threeLayers = db.resolveEffectivePaperPersona(paper.id)
    expect(threeLayers).toContain('全局偏好：跳过基础科普')
    expect(threeLayers).toContain('项目偏好：重点关注噪声调度与采样器')
    expect(threeLayers).toContain('当前文献偏好：重点拆解 adaLN-Zero 的张量维度')

    db.close()
  })

  it('migrates v3->v4 with backup, removes legacy auto notations, and preserves manual notations & data', async () => {
    fs.mkdirSync(tmpDir, { recursive: true })
    const dbPath = path.join(tmpDir, 'v3-legacy.db')

    const req = createRequire(import.meta.url)
    const SQL = await initSqlJs({
      locateFile: () => req.resolve('sql.js/dist/sql-wasm.wasm')
    })
    const legacy = new SQL.Database()
    legacy.run(`
      PRAGMA user_version = 3;
      CREATE TABLE projects (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        description TEXT NOT NULL DEFAULT '',
        color TEXT NOT NULL DEFAULT '#6366f1',
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE TABLE papers (
        id TEXT PRIMARY KEY,
        project_id TEXT,
        title TEXT NOT NULL,
        authors_json TEXT NOT NULL DEFAULT '[]',
        abstract TEXT NOT NULL DEFAULT '',
        source_type TEXT NOT NULL,
        source_id TEXT,
        file_path TEXT NOT NULL,
        page_count INTEGER NOT NULL DEFAULT 0,
        last_read_page INTEGER NOT NULL DEFAULT 1,
        tags_json TEXT NOT NULL DEFAULT '[]',
        outline_json TEXT NOT NULL DEFAULT '[]',
        section_summaries_json TEXT NOT NULL DEFAULT '[]',
        notations_json TEXT NOT NULL DEFAULT '[]',
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE TABLE model_profiles (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        base_url TEXT NOT NULL,
        api_key_enc TEXT NOT NULL,
        model_id TEXT NOT NULL,
        supports_vision INTEGER NOT NULL DEFAULT 0,
        is_default_text INTEGER NOT NULL DEFAULT 0,
        is_default_vision INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL
      );
    `)

    const mixedNotations = JSON.stringify([
      { symbol: 'junk_auto', meaning: 'Auto junk', source: 'auto' },
      { symbol: 'd_k', meaning: 'Manual key dim', source: 'manual' },
      { symbol: 'Q', meaning: 'Legacy manual without source field' }
    ])
    legacy.run(`INSERT INTO projects VALUES ('pr1', 'Proj', '', '#6366f1', 100, 100)`)
    legacy.run(
      `INSERT INTO papers VALUES ('pa1', 'pr1', 'Keep Me', '[]', '', 'local', NULL, 'source.pdf', 10, 1, '[]', '[]', '[]', ?, 100, 100)`,
      [mixedNotations]
    )
    fs.writeFileSync(dbPath, Buffer.from(legacy.export()))
    legacy.close()

    const upgraded = new PaperLensDatabase(dbPath)
    await upgraded.init()

    expect(upgraded.getSchemaVersion()).toBe(6)
    expect(fs.readdirSync(path.join(tmpDir, 'backups')).some((f) => f.startsWith('paperlens-v3-'))).toBe(true)

    const paper = upgraded.getPaper('pa1')!
    expect(paper.title).toBe('Keep Me')
    expect(paper.folderId).toBeNull()
    expect(paper.readerPersona).toBe('')
    expect(paper.notations.map((n) => n.symbol)).toEqual(['d_k', 'Q'])

    const project = upgraded.getProject('pr1')!
    expect(project.readerPersona).toBe('')

    upgraded.close()
  })
})
