import fs from 'fs'
import path from 'path'
import { createRequire } from 'module'
import initSqlJs from 'sql.js'
import { afterEach, describe, expect, it } from 'vitest'
import { PaperLensDatabase } from '../src/main/db/database'

const tmpDir = path.resolve(process.cwd(), '.app-data', 'test-migration')

afterEach(() => {
  if (fs.existsSync(tmpDir)) {
    fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 })
  }
})

describe('Database upgrade & preservation across versions', () => {
  it('backs up v0.1 database and preserves all model profiles, papers, threads, and messages on upgrade', async () => {
    fs.mkdirSync(tmpDir, { recursive: true })
    const dbPath = path.join(tmpDir, 'paperlens.db')

    // Build an authentic v0.1 schema database (user_version = 0, no section_summaries_json, no thread_attachments, no app_settings)
    const req = createRequire(import.meta.url)
    const SQL = await initSqlJs({
      locateFile: () => req.resolve('sql.js/dist/sql-wasm.wasm')
    })
    const legacyDb = new SQL.Database()
    legacyDb.run(`
      CREATE TABLE papers (
        id TEXT PRIMARY KEY,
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
        notations_json TEXT NOT NULL DEFAULT '[]',
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE TABLE paper_pages (
        paper_id TEXT NOT NULL,
        page_number INTEGER NOT NULL,
        raw_text TEXT NOT NULL,
        blocks_json TEXT NOT NULL DEFAULT '[]',
        PRIMARY KEY (paper_id, page_number)
      );
      CREATE TABLE threads (
        id TEXT PRIMARY KEY,
        paper_id TEXT NOT NULL,
        page_number INTEGER NOT NULL,
        selection_type TEXT NOT NULL,
        selected_text TEXT NOT NULL DEFAULT '',
        image_path TEXT,
        rects_json TEXT NOT NULL DEFAULT '[]',
        content_kind TEXT NOT NULL DEFAULT 'concept',
        depth_mode TEXT NOT NULL DEFAULT 'technical',
        title TEXT NOT NULL,
        color TEXT NOT NULL DEFAULT '#6366f1',
        pinned INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE TABLE messages (
        id TEXT PRIMARY KEY,
        paper_id TEXT NOT NULL,
        thread_id TEXT,
        scope TEXT NOT NULL DEFAULT 'thread',
        role TEXT NOT NULL,
        content TEXT NOT NULL,
        quoted_excerpt TEXT,
        model_used TEXT,
        created_at INTEGER NOT NULL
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

    const encKey = Buffer.from('sk-existing-user-key', 'utf8').toString('base64')
    legacyDb.run(
      `INSERT INTO model_profiles VALUES ('m1', 'My DeepSeek', 'https://api.deepseek.com/v1', ?, 'deepseek-chat', 0, 1, 0, 1000)`,
      [encKey]
    )
    legacyDb.run(
      `INSERT INTO papers VALUES ('p1', 'Existing Local Paper', '["Author A"]', 'Abs', 'local', NULL, 'source.pdf', 12, 4, '[]', '[]', '[]', 1000, 1000)`
    )
    legacyDb.run(
      `INSERT INTO threads VALUES ('t1', 'p1', 4, 'text', 'Attention equation', NULL, '[]', 'formula', 'technical', 'Attn', '#6366f1', 1, 1000, 1000)`
    )
    legacyDb.run(
      `INSERT INTO messages VALUES ('msg1', 'p1', 't1', 'thread', 'assistant', 'Saved breakdown', NULL, 'My DeepSeek', 1000)`
    )

    fs.writeFileSync(dbPath, Buffer.from(legacyDb.export()))
    legacyDb.close()

    // Open with v6 PaperLensDatabase — should auto-backup and migrate losslessly
    const upgraded = new PaperLensDatabase(dbPath)
    await upgraded.init()

    expect(upgraded.getSchemaVersion()).toBe(6)

    // Verify automatic pre-migration backup exists
    const backupsDir = path.join(tmpDir, 'backups')
    expect(fs.existsSync(backupsDir)).toBe(true)
    const backups = fs.readdirSync(backupsDir).filter((f) => f.startsWith('paperlens-v0-'))
    expect(backups.length).toBeGreaterThanOrEqual(1)

    // Verify ALL legacy user data is preserved
    const profiles = upgraded.listModelProfiles()
    expect(profiles).toHaveLength(1)
    expect(profiles[0].name).toBe('My DeepSeek')
    expect(profiles[0].apiKey).toBe('sk-existing-user-key')
    expect(profiles[0].isDefaultText).toBe(true)

    const papers = upgraded.listPapers()
    expect(papers).toHaveLength(1)
    expect(papers[0].title).toBe('Existing Local Paper')
    expect(papers[0].lastReadPage).toBe(4)
    expect(papers[0].sectionSummaries).toEqual([])

    const threads = upgraded.listThreads('p1')
    expect(threads).toHaveLength(1)
    expect(threads[0].pinned).toBe(true)

    const msgs = upgraded.listThreadMessages('t1')
    expect(msgs).toHaveLength(1)
    expect(msgs[0].content).toBe('Saved breakdown')

    // Verify new v0.2 features work on top of migrated DB
    upgraded.saveAppSettings({ readerPersona: 'Keep my persona' })
    expect(upgraded.getAppSettings().readerPersona).toBe('Keep my persona')

    upgraded.close()
  })
})
