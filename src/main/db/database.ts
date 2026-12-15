import fs from 'fs'
import path from 'path'
import { createRequire } from 'module'
import initSqlJs, { type Database, type SqlJsStatic } from 'sql.js'
import { v4 as uuidv4 } from 'uuid'
import type {
  AddAttachmentInput,
  AppSettings,
  BabelDocPluginConfig,
  BatchMovePapersResult,
  BreakdownDepth,
  BreakdownThread,
  ChatMessage,
  ContentKind,
  CreateThreadInput,
  DiscoveryPaperItem,
  DiscoveryTranslateConfig,
  DiscoveryTranslationEntry,
  LibrarySearchMatch,
  ModelProfile,
  NormalizedRect,
  NotationItem,
  OutlineNode,
  PaperDigest,
  PaperLocationScope,
  PaperPageBlock,
  PaperPageIndex,
  PaperRecord,
  PaperSourceType,
  ProjectFolderRecord,
  ProjectRecord,
  SaveModelProfileInput,
  SaveProjectFolderInput,
  SaveProjectInput,
  ScholarInboxDismissedPaper,
  ScholarInboxFreshnessMode,
  ScholarInboxPluginConfig,
  SectionSummary,
  SettingsTabId,
  ThreadAttachment
} from '@shared/types'
import {
  CONTENT_KIND_META,
  DEFAULT_FOLLOWUP_RETENTION_COUNT,
  DEFAULT_FOLLOWUP_SUGGESTIONS_ENABLED,
  MAX_FOLLOWUP_RETENTION_COUNT,
  normalizeFollowUpRetentionCount
} from '@shared/types'
import { stripTrailingFollowUpSection } from '@shared/markdown-utils'
import { resolveShortcuts, type ShortcutMap } from '@shared/shortcuts'

export interface SecretCipher {
  encrypt(plain: string): string
  decrypt(encoded: string): string
  needsMigration?(encoded: string): boolean
}

const passthroughCipher: SecretCipher = {
  encrypt: (plain) => Buffer.from(plain, 'utf8').toString('base64'),
  decrypt: (encoded) => {
    try {
      return Buffer.from(encoded, 'base64').toString('utf8')
    } catch {
      return encoded
    }
  }
}

let sqlJsPromise: Promise<SqlJsStatic> | null = null

async function getSqlJs(): Promise<SqlJsStatic> {
  if (!sqlJsPromise) {
    const req = createRequire(import.meta.url)
    const resolvedWasm = req.resolve('sql.js/dist/sql-wasm.wasm')
    const unpackedWasm = resolvedWasm.replace(
      `${path.sep}app.asar${path.sep}`,
      `${path.sep}app.asar.unpacked${path.sep}`
    )
    const wasmPath = fs.existsSync(unpackedWasm) ? unpackedWasm : resolvedWasm
    sqlJsPromise = initSqlJs({
      locateFile: () => wasmPath
    })
  }
  return sqlJsPromise
}

function safeJsonParse<T>(raw: string | null | undefined, fallback: T): T {
  if (!raw) return fallback
  try {
    return JSON.parse(raw) as T
  } catch {
    return fallback
  }
}

const CURRENT_SCHEMA_VERSION = 6
const MAX_BACKUPS = 3
const PERSIST_RETRY_DELAYS_MS = [25, 60, 120, 250] as const

function syncSleepMs(ms: number): void {
  if (ms <= 0) return
  try {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
  } catch {
    const end = Date.now() + ms
    while (Date.now() < end) {
      // Fallback short spin if SharedArrayBuffer is unavailable
    }
  }
}

export interface PersistAtomicHooks {
  renameSync?: (oldPath: string, newPath: string) => void
  sleepMs?: (ms: number) => void
  retryDelaysMs?: readonly number[]
}

/**
 * Atomically writes SQLite buffer via temp file + bounded backoff rename retries.
 * If the target DB remains locked across all retries, preserves a recoverable
 * `.pending-<timestamp>.db` copy instead of overwriting the live DB file in place.
 */
export function persistBufferAtomically(
  dbPath: string,
  buf: Buffer,
  seq: number,
  hooks?: PersistAtomicHooks
): void {
  const renameFn = hooks?.renameSync ?? fs.renameSync
  const sleepFn = hooks?.sleepMs ?? syncSleepMs
  const delays = hooks?.retryDelaysMs ?? PERSIST_RETRY_DELAYS_MS
  const tmpPath = `${dbPath}.${process.pid}.${seq}.tmp`
  fs.writeFileSync(tmpPath, buf)

  let lastLockErr: unknown = null
  const totalAttempts = delays.length + 1
  for (let attempt = 0; attempt < totalAttempts; attempt++) {
    try {
      renameFn(tmpPath, dbPath)
      return
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code
      if (code !== 'EPERM' && code !== 'EBUSY' && code !== 'EACCES') {
        try {
          fs.rmSync(tmpPath, { force: true })
        } catch {
          // Ignore cleanup failure
        }
        throw err
      }
      lastLockErr = err
      if (attempt < delays.length) {
        sleepFn(delays[attempt])
      }
    }
  }

  // Never overwrite dbPath in place when locked; preserve recoverable snapshot and report clearly
  const stamp = new Date().toISOString().replace(/[:.]/g, '-')
  const pendingPath = `${dbPath}.pending-${stamp}.db`
  try {
    fs.renameSync(tmpPath, pendingPath)
  } catch {
    // Keep tmpPath on disk as fallback recovery copy
  }
  const recoveryFile = fs.existsSync(pendingPath) ? pendingPath : tmpPath
  throw new Error(
    `数据库文件被占用导致落盘重试失败，原主库未被破坏；最新快照已保留至 ${recoveryFile}（${
      lastLockErr instanceof Error ? lastLockErr.message : String(lastLockErr)
    }）`
  )
}

export class PaperLensDatabase {
  private db!: Database
  private readonly dbPath: string
  private readonly cipher: SecretCipher
  private persistSeq = 0
  private lastPaperCreatedAt = 0

  constructor(dbPath: string, cipher: SecretCipher = passthroughCipher) {
    this.db = undefined as unknown as Database
    this.dbPath = dbPath
    this.cipher = cipher
  }

  async init(): Promise<void> {
    const SQL = await getSqlJs()
    fs.mkdirSync(path.dirname(this.dbPath), { recursive: true })
    const existed = fs.existsSync(this.dbPath)
    if (existed) {
      const fileBuffer = fs.readFileSync(this.dbPath)
      this.db = new SQL.Database(fileBuffer)
    } else {
      this.db = new SQL.Database()
    }
    this.db.run('PRAGMA foreign_keys = ON;')
    this.migrateSchema(existed)
    this.migrateLegacySecrets()
    this.persist()
  }

  private migrateLegacySecrets(): void {
    if (typeof this.cipher.needsMigration !== 'function') return
    let migratedCount = 0

    // 1. Upgrade legacy b64:/plaintext model profile keys to OS-encrypted enc:
    const profiles = this.queryAll<{ id: string; api_key_enc: string }>(
      'SELECT id, api_key_enc FROM model_profiles'
    )
    for (const row of profiles) {
      if (row.api_key_enc && this.cipher.needsMigration(row.api_key_enc)) {
        const plain = this.cipher.decrypt(row.api_key_enc)
        if (plain) {
          const upgraded = this.cipher.encrypt(plain)
          if (upgraded.startsWith('enc:')) {
            const stmt = this.db.prepare('UPDATE model_profiles SET api_key_enc = ? WHERE id = ?')
            stmt.run([upgraded, row.id])
            stmt.free()
            migratedCount += 1
          }
        }
      }
    }

    // 2. Upgrade legacy BabelDOC plugin API key if present
    const babelStored = this.getPluginData<Record<string, unknown>>(
      'babeldoc-translate',
      'config',
      {}
    )
    const rawKey = typeof babelStored.apiKeyEnc === 'string' ? babelStored.apiKeyEnc : ''
    if (rawKey && this.cipher.needsMigration(rawKey)) {
      const plain = this.cipher.decrypt(rawKey)
      if (plain) {
        const upgraded = this.cipher.encrypt(plain)
        if (upgraded.startsWith('enc:')) {
          const stmt = this.db.prepare(
            'INSERT INTO app_settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value'
          )
          stmt.run([
            'ext:babeldoc-translate:config',
            JSON.stringify({ ...babelStored, apiKeyEnc: upgraded })
          ])
          stmt.free()
          migratedCount += 1
        }
      }
    }

    // Physically scrub legacy b64: bytes from freed SQLite B-tree pages after secret migration
    if (migratedCount > 0) {
      this.db.run('VACUUM;')
    }
  }

  getSchemaVersion(): number {
    const row = this.queryOne<{ user_version: number }>('PRAGMA user_version')
    return Number(row?.user_version ?? 0)
  }

  private createPreMigrationBackup(fromVersion: number): void {
    if (!fs.existsSync(this.dbPath)) return
    const backupsDir = path.join(path.dirname(this.dbPath), 'backups')
    fs.mkdirSync(backupsDir, { recursive: true })
    const stamp = new Date().toISOString().replace(/[:.]/g, '-')
    const backupFile = path.join(backupsDir, `paperlens-v${fromVersion}-${stamp}.db`)
    fs.copyFileSync(this.dbPath, backupFile)

    // Keep only the latest MAX_BACKUPS files
    const entries = fs
      .readdirSync(backupsDir)
      .filter((f) => f.startsWith('paperlens-') && f.endsWith('.db'))
      .sort()
    while (entries.length > MAX_BACKUPS) {
      const oldest = entries.shift()
      if (oldest) {
        fs.rmSync(path.join(backupsDir, oldest), { force: true })
      }
    }
  }

  private migrateSchema(existed: boolean): void {
    const currentVersion = this.getSchemaVersion()
    if (existed && currentVersion < CURRENT_SCHEMA_VERSION) {
      this.createPreMigrationBackup(currentVersion)
    }
    this.createSchema()

    // v3 -> v4 cleanup: remove legacy auto-extracted notations (source === 'auto'), strictly keeping all manual notations
    if (existed && currentVersion < 4) {
      this.cleanupLegacyAutoNotations()
    }

    // v5 -> v6 migration: backfill last_read_at for legacy papers that already have reading progress (last_read_page > 1)
    if (existed && currentVersion < 6) {
      this.db.run(
        'UPDATE papers SET last_read_at = updated_at WHERE last_read_at IS NULL AND last_read_page > 1'
      )
    }

    if (currentVersion < CURRENT_SCHEMA_VERSION) {
      this.db.run(`PRAGMA user_version = ${CURRENT_SCHEMA_VERSION};`)
    }
  }

  private cleanupLegacyAutoNotations(): void {
    const rows = this.queryAll<{ id: string; notations_json: string }>(
      'SELECT id, notations_json FROM papers'
    )
    const updStmt = this.db.prepare('UPDATE papers SET notations_json = ? WHERE id = ?')
    for (const row of rows) {
      const items = safeJsonParse<NotationItem[]>(row.notations_json, [])
      const manualOnly = items.filter((n) => n.source !== 'auto')
      if (manualOnly.length !== items.length) {
        updStmt.run([JSON.stringify(manualOnly), row.id])
      }
    }
    updStmt.free()
  }

  close(): void {
    if (this.db) {
      this.persist()
      this.db.close()
    }
  }

  private createSchema(): void {
    this.db.run(`
      CREATE TABLE IF NOT EXISTS projects (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        description TEXT NOT NULL DEFAULT '',
        color TEXT NOT NULL DEFAULT '#6366f1',
        reader_persona TEXT NOT NULL DEFAULT '',
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS project_folders (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL,
        parent_id TEXT,
        name TEXT NOT NULL,
        sort_order INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        FOREIGN KEY (project_id) REFERENCES projects(id) ON DELETE CASCADE,
        FOREIGN KEY (parent_id) REFERENCES project_folders(id) ON DELETE SET NULL
      );

      CREATE TABLE IF NOT EXISTS papers (
        id TEXT PRIMARY KEY,
        project_id TEXT,
        folder_id TEXT,
        title TEXT NOT NULL,
        authors_json TEXT NOT NULL DEFAULT '[]',
        abstract TEXT NOT NULL DEFAULT '',
        source_type TEXT NOT NULL,
        source_id TEXT,
        content_hash TEXT,
        file_path TEXT NOT NULL,
        page_count INTEGER NOT NULL DEFAULT 0,
        last_read_page INTEGER NOT NULL DEFAULT 1,
        tags_json TEXT NOT NULL DEFAULT '[]',
        outline_json TEXT NOT NULL DEFAULT '[]',
        section_summaries_json TEXT NOT NULL DEFAULT '[]',
        digest_json TEXT,
        notations_json TEXT NOT NULL DEFAULT '[]',
        reader_persona TEXT NOT NULL DEFAULT '',
        last_read_at INTEGER,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        FOREIGN KEY (project_id) REFERENCES projects(id) ON DELETE SET NULL
      );

      CREATE TABLE IF NOT EXISTS paper_pages (
        paper_id TEXT NOT NULL,
        page_number INTEGER NOT NULL,
        raw_text TEXT NOT NULL,
        blocks_json TEXT NOT NULL DEFAULT '[]',
        PRIMARY KEY (paper_id, page_number),
        FOREIGN KEY (paper_id) REFERENCES papers(id) ON DELETE CASCADE
      );

      CREATE TABLE IF NOT EXISTS threads (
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
        updated_at INTEGER NOT NULL,
        FOREIGN KEY (paper_id) REFERENCES papers(id) ON DELETE CASCADE
      );

      CREATE TABLE IF NOT EXISTS thread_attachments (
        id TEXT PRIMARY KEY,
        thread_id TEXT NOT NULL,
        paper_id TEXT NOT NULL,
        message_id TEXT,
        page_number INTEGER NOT NULL,
        selection_type TEXT NOT NULL,
        selected_text TEXT NOT NULL DEFAULT '',
        image_path TEXT,
        rects_json TEXT NOT NULL DEFAULT '[]',
        label TEXT NOT NULL DEFAULT '',
        created_at INTEGER NOT NULL,
        FOREIGN KEY (thread_id) REFERENCES threads(id) ON DELETE CASCADE,
        FOREIGN KEY (paper_id) REFERENCES papers(id) ON DELETE CASCADE
      );

      CREATE TABLE IF NOT EXISTS messages (
        id TEXT PRIMARY KEY,
        paper_id TEXT NOT NULL,
        thread_id TEXT,
        scope TEXT NOT NULL DEFAULT 'thread',
        role TEXT NOT NULL,
        content TEXT NOT NULL,
        quoted_excerpt TEXT,
        model_used TEXT,
        created_at INTEGER NOT NULL,
        FOREIGN KEY (paper_id) REFERENCES papers(id) ON DELETE CASCADE,
        FOREIGN KEY (thread_id) REFERENCES threads(id) ON DELETE CASCADE
      );

      CREATE TABLE IF NOT EXISTS model_profiles (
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

      CREATE TABLE IF NOT EXISTS app_settings (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_threads_paper ON threads(paper_id, page_number);
      CREATE INDEX IF NOT EXISTS idx_attachments_thread ON thread_attachments(thread_id, created_at);
      CREATE INDEX IF NOT EXISTS idx_messages_thread ON messages(thread_id, created_at);
    `)

    // Safe migrations for earlier databases (never drop or overwrite user data)
    const paperCols = this.queryAll<{ name: string }>('PRAGMA table_info(papers)')
    if (!paperCols.some((c) => c.name === 'section_summaries_json')) {
      this.db.run("ALTER TABLE papers ADD COLUMN section_summaries_json TEXT NOT NULL DEFAULT '[]'")
    }
    if (!paperCols.some((c) => c.name === 'project_id')) {
      this.db.run('ALTER TABLE papers ADD COLUMN project_id TEXT')
    }
    if (!paperCols.some((c) => c.name === 'folder_id')) {
      this.db.run('ALTER TABLE papers ADD COLUMN folder_id TEXT')
    }
    if (!paperCols.some((c) => c.name === 'reader_persona')) {
      this.db.run("ALTER TABLE papers ADD COLUMN reader_persona TEXT NOT NULL DEFAULT ''")
    }
    if (!paperCols.some((c) => c.name === 'content_hash')) {
      this.db.run('ALTER TABLE papers ADD COLUMN content_hash TEXT')
    }
    if (!paperCols.some((c) => c.name === 'digest_json')) {
      this.db.run('ALTER TABLE papers ADD COLUMN digest_json TEXT')
    }
    if (!paperCols.some((c) => c.name === 'last_read_at')) {
      this.db.run('ALTER TABLE papers ADD COLUMN last_read_at INTEGER')
    }
    const projectCols = this.queryAll<{ name: string }>('PRAGMA table_info(projects)')
    if (!projectCols.some((c) => c.name === 'reader_persona')) {
      this.db.run("ALTER TABLE projects ADD COLUMN reader_persona TEXT NOT NULL DEFAULT ''")
    }
    const threadCols = this.queryAll<{ name: string }>('PRAGMA table_info(threads)')
    if (!threadCols.some((c) => c.name === 'model_profile_id')) {
      this.db.run('ALTER TABLE threads ADD COLUMN model_profile_id TEXT')
    }
    if (!threadCols.some((c) => c.name === 'ocr_text')) {
      this.db.run('ALTER TABLE threads ADD COLUMN ocr_text TEXT')
    }
    const attachmentCols = this.queryAll<{ name: string }>('PRAGMA table_info(thread_attachments)')
    let addedAttachmentMessageId = false
    if (!attachmentCols.some((c) => c.name === 'message_id')) {
      this.db.run('ALTER TABLE thread_attachments ADD COLUMN message_id TEXT')
      addedAttachmentMessageId = true
    }
    this.db.run('CREATE INDEX IF NOT EXISTS idx_papers_project ON papers(project_id)')
    this.db.run('CREATE INDEX IF NOT EXISTS idx_papers_folder ON papers(folder_id)')
    this.db.run('CREATE INDEX IF NOT EXISTS idx_project_folders_project ON project_folders(project_id, parent_id)')
    this.db.run('CREATE INDEX IF NOT EXISTS idx_papers_content_hash ON papers(content_hash)')
    this.db.run('CREATE INDEX IF NOT EXISTS idx_attachments_message ON thread_attachments(message_id)')
    if (addedAttachmentMessageId) {
      this.backfillLegacyAttachmentMessageIds()
    }
  }

  private backfillLegacyAttachmentMessageIds(): void {
    const threadRows = this.queryAll<{ thread_id: string }>(
      'SELECT DISTINCT thread_id FROM thread_attachments WHERE message_id IS NULL'
    )
    let updated = false
    for (const tr of threadRows) {
      const threadId = String(tr.thread_id)
      const msgs = this.queryAll<{ id: string; role: string; created_at: number }>(
        'SELECT id, role, created_at FROM messages WHERE thread_id = ? ORDER BY created_at ASC',
        [threadId]
      )
      if (msgs.length === 0) continue
      const atts = this.queryAll<{ id: string; created_at: number }>(
        'SELECT id, created_at FROM thread_attachments WHERE thread_id = ? AND message_id IS NULL ORDER BY created_at ASC',
        [threadId]
      )
      for (const att of atts) {
        const attTs = Number(att.created_at)
        const nextIdx = msgs.findIndex((m) => Number(m.created_at) >= attTs)
        if (nextIdx < 0) continue
        const nextMsg = msgs[nextIdx]
        let targetMessageId: string | null = null
        if (nextMsg.role === 'user') {
          targetMessageId = String(nextMsg.id)
        } else if (nextIdx === 0) {
          targetMessageId = '__initial__'
        } else {
          const nextUser = msgs.slice(nextIdx + 1).find((m) => m.role === 'user')
          if (nextUser) targetMessageId = String(nextUser.id)
        }
        if (targetMessageId) {
          const stmt = this.db.prepare('UPDATE thread_attachments SET message_id = ? WHERE id = ?')
          stmt.run([targetMessageId, String(att.id)])
          stmt.free()
          updated = true
        }
      }
    }
    if (updated) {
      this.persist()
    }
  }

  private persist(): void {
    const buf = Buffer.from(this.db.export())
    persistBufferAtomically(this.dbPath, buf, ++this.persistSeq)
  }

  private queryAll<T extends Record<string, unknown>>(sql: string, params: unknown[] = []): T[] {
    const stmt = this.db.prepare(sql)
    stmt.bind(params as (string | number | Uint8Array | null)[])
    const rows: T[] = []
    while (stmt.step()) {
      rows.push(stmt.getAsObject() as T)
    }
    stmt.free()
    return rows
  }

  private queryOne<T extends Record<string, unknown>>(sql: string, params: unknown[] = []): T | null {
    const rows = this.queryAll<T>(sql, params)
    return rows.length > 0 ? rows[0] : null
  }

  private execute(sql: string, params: unknown[] = []): void {
    const stmt = this.db.prepare(sql)
    stmt.run(params as (string | number | Uint8Array | null)[])
    stmt.free()
    this.persist()
  }

  // ---- Projects ----

  private mapProject(row: Record<string, unknown>): ProjectRecord {
    return {
      id: String(row.id),
      name: String(row.name),
      description: String(row.description ?? ''),
      color: String(row.color ?? '#6366f1'),
      readerPersona: String(row.reader_persona ?? ''),
      createdAt: Number(row.created_at),
      updatedAt: Number(row.updated_at)
    }
  }

  listProjects(): ProjectRecord[] {
    const rows = this.queryAll('SELECT * FROM projects ORDER BY updated_at DESC, created_at DESC')
    return rows.map((r) => this.mapProject(r))
  }

  getProject(id: string): ProjectRecord | null {
    const row = this.queryOne('SELECT * FROM projects WHERE id = ?', [id])
    return row ? this.mapProject(row) : null
  }

  saveProject(input: SaveProjectInput): ProjectRecord {
    const now = Date.now()
    const name = input.name.trim()
    if (!name) {
      throw new Error('项目名称不能为空')
    }
    const description = (input.description ?? '').trim()
    const color = input.color ?? '#6366f1'

    if (input.id) {
      const existing = this.getProject(input.id)
      if (existing) {
        const nextPersona =
          input.readerPersona !== undefined ? input.readerPersona : existing.readerPersona
        this.execute(
          'UPDATE projects SET name = ?, description = ?, color = ?, reader_persona = ?, updated_at = ? WHERE id = ?',
          [name, description, color, nextPersona, now, input.id]
        )
        return this.getProject(input.id)!
      }
    }

    const id = uuidv4()
    this.execute(
      'INSERT INTO projects (id, name, description, color, reader_persona, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
      [id, name, description, color, input.readerPersona ?? '', now, now]
    )
    return this.getProject(id)!
  }

  deleteProject(id: string): void {
    // Preserve all papers in the project by moving them to unassigned (project_id = NULL, folder_id = NULL)
    this.execute('UPDATE papers SET project_id = NULL, folder_id = NULL WHERE project_id = ?', [id])
    this.execute('DELETE FROM projects WHERE id = ?', [id])
  }

  // ---- Project Folders (Hierarchical Directory Organization Only) ----

  private mapProjectFolder(row: Record<string, unknown>): ProjectFolderRecord {
    return {
      id: String(row.id),
      projectId: String(row.project_id),
      parentId: row.parent_id ? String(row.parent_id) : null,
      name: String(row.name),
      sortOrder: Number(row.sort_order ?? 0),
      createdAt: Number(row.created_at),
      updatedAt: Number(row.updated_at)
    }
  }

  listProjectFolders(projectId?: string): ProjectFolderRecord[] {
    const rows = projectId
      ? this.queryAll(
          'SELECT * FROM project_folders WHERE project_id = ? ORDER BY sort_order ASC, created_at ASC',
          [projectId]
        )
      : this.queryAll('SELECT * FROM project_folders ORDER BY sort_order ASC, created_at ASC')
    return rows.map((r) => this.mapProjectFolder(r))
  }

  getProjectFolder(id: string): ProjectFolderRecord | null {
    const row = this.queryOne('SELECT * FROM project_folders WHERE id = ?', [id])
    return row ? this.mapProjectFolder(row) : null
  }

  private resolveValidFolderId(projectId: string | null, folderId: string | null | undefined): string | null {
    if (!projectId || !folderId) return null
    const folder = this.getProjectFolder(folderId)
    return folder && folder.projectId === projectId ? folder.id : null
  }

  normalizePaperLocation(
    projectId?: string | null,
    folderId?: string | null
  ): PaperLocationScope {
    const validProjectId = projectId && this.getProject(projectId) ? projectId : null
    const validFolderId = this.resolveValidFolderId(validProjectId, folderId)
    return { projectId: validProjectId, folderId: validFolderId }
  }

  private isDescendantFolder(ancestorId: string, candidateId: string): boolean {
    let cursor = this.getProjectFolder(candidateId)
    const visited = new Set<string>()
    while (cursor && cursor.parentId) {
      if (cursor.parentId === ancestorId) return true
      if (visited.has(cursor.parentId)) break
      visited.add(cursor.parentId)
      cursor = this.getProjectFolder(cursor.parentId)
    }
    return false
  }

  saveProjectFolder(input: SaveProjectFolderInput): ProjectFolderRecord {
    const now = Date.now()
    const name = input.name.trim()
    if (!name) {
      throw new Error('文件夹名称不能为空')
    }
    const project = this.getProject(input.projectId)
    if (!project) {
      throw new Error('所属研究项目不存在')
    }

    const parentId = input.parentId ? input.parentId.trim() || null : null
    if (parentId) {
      const parent = this.getProjectFolder(parentId)
      if (!parent || parent.projectId !== input.projectId) {
        throw new Error('目标父文件夹不存在或不属于当前项目')
      }
    }

    if (input.id) {
      const existing = this.getProjectFolder(input.id)
      if (existing) {
        if (existing.projectId !== input.projectId) {
          throw new Error('不支持将文件夹直接跨项目移动')
        }
        const nextParentId = input.parentId !== undefined ? parentId : existing.parentId
        if (nextParentId === existing.id) {
          throw new Error('不能将文件夹移动到自身下')
        }
        if (nextParentId && this.isDescendantFolder(existing.id, nextParentId)) {
          throw new Error('不能将文件夹移动到其子文件夹下')
        }
        this.execute(
          'UPDATE project_folders SET name = ?, parent_id = ?, updated_at = ? WHERE id = ?',
          [name, nextParentId, now, existing.id]
        )
        return this.getProjectFolder(existing.id)!
      }
    }

    const siblingCountRow = this.queryOne<{ cnt: number }>(
      parentId
        ? 'SELECT COUNT(*) AS cnt FROM project_folders WHERE project_id = ? AND parent_id = ?'
        : 'SELECT COUNT(*) AS cnt FROM project_folders WHERE project_id = ? AND parent_id IS NULL',
      parentId ? [input.projectId, parentId] : [input.projectId]
    )
    const sortOrder = Number(siblingCountRow?.cnt ?? 0)
    const id = uuidv4()
    this.execute(
      'INSERT INTO project_folders (id, project_id, parent_id, name, sort_order, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
      [id, input.projectId, parentId, name, sortOrder, now, now]
    )
    return this.getProjectFolder(id)!
  }

  deleteProjectFolder(id: string): boolean {
    const existing = this.getProjectFolder(id)
    if (!existing) return false

    const fallbackParentId = existing.parentId
    const now = Date.now()

    // Collect normalized titles already living in the destination parent directory
    const parentRows = this.queryAll<{ title: string }>(
      fallbackParentId
        ? 'SELECT title FROM papers WHERE project_id = ? AND folder_id = ?'
        : 'SELECT title FROM papers WHERE project_id = ? AND folder_id IS NULL',
      fallbackParentId ? [existing.projectId, fallbackParentId] : [existing.projectId]
    )
    const occupiedTitleKeys = new Set<string>()
    for (const r of parentRows) {
      const k = normalizePaperTitleKey(String(r.title ?? ''))
      if (k) occupiedTitleKeys.add(k)
    }

    // Safely move child papers up to parent folder (or project root when null),
    // preserving all notes and disambiguating colliding titles as `xxx (1)`, `xxx (2)`, ...
    const promotedPapers = this.queryAll<{ id: string; title: string }>(
      'SELECT id, title FROM papers WHERE folder_id = ? ORDER BY created_at ASC, id ASC',
      [id]
    )
    const moveRenameStmt = this.db.prepare(
      'UPDATE papers SET folder_id = ?, title = ?, updated_at = ? WHERE id = ?'
    )
    for (const p of promotedPapers) {
      const origTitle = String(p.title ?? '')
      const origKey = normalizePaperTitleKey(origTitle)
      let nextTitle = origTitle
      if (origKey && occupiedTitleKeys.has(origKey)) {
        nextTitle = disambiguatePaperTitle(origTitle, occupiedTitleKeys)
      }
      const nextKey = normalizePaperTitleKey(nextTitle)
      if (nextKey) occupiedTitleKeys.add(nextKey)
      moveRenameStmt.run([fallbackParentId, nextTitle, now, String(p.id)])
    }
    moveRenameStmt.free()

    const moveChildrenStmt = this.db.prepare(
      'UPDATE project_folders SET parent_id = ?, updated_at = ? WHERE parent_id = ?'
    )
    moveChildrenStmt.run([fallbackParentId, now, id])
    moveChildrenStmt.free()

    const delStmt = this.db.prepare('DELETE FROM project_folders WHERE id = ?')
    delStmt.run([id])
    delStmt.free()

    this.persist()
    return true
  }

  // ---- Papers ----

  private mapPaper(row: Record<string, unknown>): PaperRecord {
    return {
      id: String(row.id),
      projectId: row.project_id ? String(row.project_id) : null,
      folderId: row.folder_id ? String(row.folder_id) : null,
      title: String(row.title),
      authors: safeJsonParse<string[]>(row.authors_json as string, []),
      abstract: String(row.abstract ?? ''),
      sourceType: String(row.source_type) as PaperSourceType,
      sourceId: row.source_id ? String(row.source_id) : null,
      filePath: String(row.file_path),
      pageCount: Number(row.page_count ?? 0),
      lastReadPage: Number(row.last_read_page ?? 1),
      tags: safeJsonParse<string[]>(row.tags_json as string, []),
      outline: safeJsonParse<OutlineNode[]>(row.outline_json as string, []),
      sectionSummaries: safeJsonParse<SectionSummary[]>(row.section_summaries_json as string, []),
      digest: row.digest_json ? safeJsonParse<PaperDigest | null>(row.digest_json as string, null) : null,
      notations: safeJsonParse<NotationItem[]>(row.notations_json as string, []),
      readerPersona: String(row.reader_persona ?? ''),
      lastReadAt:
        row.last_read_at !== null && row.last_read_at !== undefined
          ? Number(row.last_read_at)
          : null,
      createdAt: Number(row.created_at),
      updatedAt: Number(row.updated_at)
    }
  }

  listPapers(): PaperRecord[] {
    const rows = this.queryAll(
      `SELECT * FROM papers
       ORDER BY
         CASE
           WHEN last_read_at IS NOT NULL AND last_read_at > created_at THEN last_read_at
           ELSE created_at
         END DESC,
         created_at DESC,
         id ASC`
    )
    return rows.map((r) => this.mapPaper(r))
  }

  getPaper(id: string): PaperRecord | null {
    const row = this.queryOne('SELECT * FROM papers WHERE id = ?', [id])
    return row ? this.mapPaper(row) : null
  }

  findPaperByContentHash(
    contentHash: string,
    location?: PaperLocationScope
  ): PaperRecord | null {
    if (!contentHash) return null
    if (location) {
      const loc = this.normalizePaperLocation(location.projectId, location.folderId)
      const row = this.queryOne(
        `SELECT * FROM papers
         WHERE content_hash = ?
           AND COALESCE(project_id, '') = COALESCE(?, '')
           AND COALESCE(folder_id, '') = COALESCE(?, '')
         LIMIT 1`,
        [contentHash, loc.projectId, loc.folderId]
      )
      return row ? this.mapPaper(row) : null
    }
    const row = this.queryOne('SELECT * FROM papers WHERE content_hash = ? LIMIT 1', [contentHash])
    return row ? this.mapPaper(row) : null
  }

  findPaperBySource(
    sourceType: PaperSourceType,
    normalizedSourceId: string,
    location?: PaperLocationScope
  ): PaperRecord | null {
    if (!normalizedSourceId || sourceType === 'local') return null
    const loc = location
      ? this.normalizePaperLocation(location.projectId, location.folderId)
      : null
    const rows = loc
      ? this.queryAll<Record<string, unknown>>(
          `SELECT * FROM papers
           WHERE source_type = ?
             AND source_id IS NOT NULL
             AND COALESCE(project_id, '') = COALESCE(?, '')
             AND COALESCE(folder_id, '') = COALESCE(?, '')`,
          [sourceType, loc.projectId, loc.folderId]
        )
      : this.queryAll<Record<string, unknown>>(
          'SELECT * FROM papers WHERE source_type = ? AND source_id IS NOT NULL',
          [sourceType]
        )
    for (const row of rows) {
      const rawId = typeof row.source_id === 'string' ? row.source_id.trim().toLowerCase() : ''
      if (!rawId) continue
      const candidate = sourceType === 'arxiv' ? rawId.replace(/v\d+$/i, '') : rawId
      if (candidate === normalizedSourceId) {
        return this.mapPaper(row)
      }
    }
    return null
  }

  findPaperByTitle(title: string, location?: PaperLocationScope): PaperRecord | null {
    const targetKey = normalizePaperTitleKey(title)
    if (!targetKey) return null
    const loc = location
      ? this.normalizePaperLocation(location.projectId, location.folderId)
      : null
    const rows = loc
      ? this.queryAll<Record<string, unknown>>(
          `SELECT * FROM papers
           WHERE COALESCE(project_id, '') = COALESCE(?, '')
             AND COALESCE(folder_id, '') = COALESCE(?, '')`,
          [loc.projectId, loc.folderId]
        )
      : this.queryAll<Record<string, unknown>>('SELECT * FROM papers')
    for (const row of rows) {
      if (normalizePaperTitleKey(String(row.title ?? '')) === targetKey) {
        return this.mapPaper(row)
      }
    }
    return null
  }

  listPapersMissingContentHash(
    location?: PaperLocationScope
  ): Array<{ id: string; filePath: string }> {
    const loc = location
      ? this.normalizePaperLocation(location.projectId, location.folderId)
      : null
    const rows = loc
      ? this.queryAll<{ id: string; file_path: string }>(
          `SELECT id, file_path FROM papers
           WHERE (content_hash IS NULL OR content_hash = '')
             AND COALESCE(project_id, '') = COALESCE(?, '')
             AND COALESCE(folder_id, '') = COALESCE(?, '')`,
          [loc.projectId, loc.folderId]
        )
      : this.queryAll<{ id: string; file_path: string }>(
          "SELECT id, file_path FROM papers WHERE content_hash IS NULL OR content_hash = ''"
        )
    return rows.map((r) => ({ id: String(r.id), filePath: String(r.file_path ?? '') }))
  }

  setPaperContentHash(id: string, contentHash: string): void {
    this.execute('UPDATE papers SET content_hash = ? WHERE id = ?', [contentHash, id])
  }

  /**
   * Fetches concatenated raw_text of pages 1..maxPage per paper in a single query
   * for zero-cache local TF-IDF paper similarity calculation.
   */
  getPaperHeadPagesTextMap(maxPage = 2): Map<string, string> {
    const rows = this.queryAll<{ paper_id: string; raw_text: string }>(
      'SELECT paper_id, raw_text FROM paper_pages WHERE page_number <= ? ORDER BY paper_id, page_number ASC',
      [maxPage]
    )
    const map = new Map<string, string>()
    for (const r of rows) {
      const pid = String(r.paper_id)
      const prev = map.get(pid)
      const text = String(r.raw_text ?? '')
      map.set(pid, prev ? `${prev}\n${text}` : text)
    }
    return map
  }

  /**
   * Zero-Token local deep search across papers (title, authors, sourceId, abstract, digest),
   * breakdown notes (threads + messages), and indexed PDF full text (paper_pages).
   */
  searchLibraryPapers(query: string): LibrarySearchMatch[] {
    const trimmed = query.trim()
    if (!trimmed) return []
    const tokens = trimmed
      .toLowerCase()
      .split(/\s+/)
      .map((t) => t.trim())
      .filter(Boolean)
    if (tokens.length === 0) return []

    const matchesAll = (text: string): boolean => {
      if (!text) return false
      const lower = text.toLowerCase()
      return tokens.every((tok) => lower.includes(tok))
    }

    const extractSnippet = (text: string): string => {
      const compact = text.replace(/\s+/g, ' ').trim()
      if (!compact) return ''
      const lower = compact.toLowerCase()
      let firstIdx = -1
      for (const tok of tokens) {
        const idx = lower.indexOf(tok)
        if (idx !== -1 && (firstIdx === -1 || idx < firstIdx)) {
          firstIdx = idx
        }
      }
      if (firstIdx === -1) return compact.slice(0, 96)
      const start = Math.max(0, firstIdx - 32)
      const end = Math.min(compact.length, firstIdx + 64)
      const prefix = start > 0 ? '…' : ''
      const suffix = end < compact.length ? '…' : ''
      return `${prefix}${compact.slice(start, end).trim()}${suffix}`
    }

    const matched = new Map<string, LibrarySearchMatch>()
    const papers = this.listPapers()

    // 1. Paper metadata (title / sourceId / authors / abstract / digest)
    for (const p of papers) {
      const titleSource = `${p.title} ${p.sourceId ?? ''}`
      if (matchesAll(titleSource)) {
        matched.set(p.id, { paperId: p.id, matchType: 'title' })
        continue
      }
      const authorsText = p.authors.join(' ')
      if (matchesAll(authorsText)) {
        matched.set(p.id, { paperId: p.id, matchType: 'author' })
        continue
      }
      if (p.abstract && matchesAll(p.abstract)) {
        matched.set(p.id, {
          paperId: p.id,
          matchType: 'abstract',
          snippet: extractSnippet(p.abstract)
        })
        continue
      }
      if (p.digest) {
        const digestText = [
          p.digest.tldr,
          p.digest.problem,
          p.digest.method,
          ...p.digest.keyContributions,
          ...p.digest.experiments,
          ...p.digest.limitations
        ]
          .filter(Boolean)
          .join(' ')
        if (matchesAll(digestText)) {
          matched.set(p.id, {
            paperId: p.id,
            matchType: 'digest',
            snippet: extractSnippet(digestText)
          })
          continue
        }
      }
      const combinedMeta = `${titleSource} ${authorsText} ${p.abstract}`
      if (matchesAll(combinedMeta)) {
        matched.set(p.id, {
          paperId: p.id,
          matchType: 'abstract',
          snippet: p.abstract ? extractSnippet(p.abstract) : undefined
        })
      }
    }

    // 2. Breakdown notes (threads & messages) for papers not yet matched
    if (matched.size < papers.length) {
      const threadRows = this.queryAll<{
        paper_id: string
        page_number: number
        title: string
        selected_text: string
      }>('SELECT paper_id, page_number, title, selected_text FROM threads ORDER BY updated_at DESC')

      for (const row of threadRows) {
        const pid = String(row.paper_id)
        if (matched.has(pid)) continue
        const text = `${String(row.title ?? '')} ${String(row.selected_text ?? '')}`.trim()
        if (matchesAll(text)) {
          matched.set(pid, {
            paperId: pid,
            matchType: 'note',
            pageNumber: Number(row.page_number) || null,
            snippet: extractSnippet(text)
          })
        }
      }
    }

    if (matched.size < papers.length) {
      const msgRows = this.queryAll<{
        paper_id: string
        content: string
        quoted_excerpt: string | null
      }>('SELECT paper_id, content, quoted_excerpt FROM messages ORDER BY created_at DESC')

      for (const row of msgRows) {
        const pid = String(row.paper_id)
        if (matched.has(pid)) continue
        const text = `${String(row.quoted_excerpt ?? '')} ${String(row.content ?? '')}`.trim()
        if (matchesAll(text)) {
          matched.set(pid, {
            paperId: pid,
            matchType: 'note',
            snippet: extractSnippet(text)
          })
        }
      }
    }

    // 3. Indexed PDF full text (paper_pages) for remaining unmatched papers
    if (matched.size < papers.length) {
      const pageRows = this.queryAll<{
        paper_id: string
        page_number: number
        raw_text: string
      }>('SELECT paper_id, page_number, raw_text FROM paper_pages ORDER BY page_number ASC')

      for (const row of pageRows) {
        const pid = String(row.paper_id)
        if (matched.has(pid)) continue
        const raw = String(row.raw_text ?? '')
        if (matchesAll(raw)) {
          matched.set(pid, {
            paperId: pid,
            matchType: 'fulltext',
            pageNumber: Number(row.page_number) || null,
            snippet: extractSnippet(raw)
          })
        }
      }
    }

    return Array.from(matched.values())
  }

  createPaper(input: {
    id?: string
    projectId?: string | null
    folderId?: string | null
    title: string
    authors?: string[]
    abstract?: string
    sourceType: PaperSourceType
    sourceId?: string | null
    contentHash?: string | null
    filePath: string
    pageCount?: number
    tags?: string[]
  }): PaperRecord {
    const id = input.id ?? uuidv4()
    const now = Math.max(Date.now(), this.lastPaperCreatedAt + 1)
    this.lastPaperCreatedAt = now
    const projectId = input.projectId ?? null
    const folderId = this.resolveValidFolderId(projectId, input.folderId ?? null)
    this.execute(
      `INSERT INTO papers (
        id, project_id, folder_id, title, authors_json, abstract, source_type, source_id, content_hash,
        file_path, page_count, last_read_page, tags_json, outline_json, notations_json,
        last_read_at, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, '[]', '[]', NULL, ?, ?)`,
      [
        id,
        projectId,
        folderId,
        input.title,
        JSON.stringify(input.authors ?? []),
        input.abstract ?? '',
        input.sourceType,
        input.sourceId ?? null,
        input.contentHash ?? null,
        input.filePath,
        input.pageCount ?? 0,
        JSON.stringify(input.tags ?? []),
        now,
        now
      ]
    )
    return this.getPaper(id)!
  }

  markPaperRead(id: string, readAt = Date.now()): PaperRecord | null {
    const existing = this.getPaper(id)
    if (!existing) return null
    const nextReadAt = Math.max(readAt, existing.lastReadAt ?? 0, existing.createdAt)
    this.execute('UPDATE papers SET last_read_at = ? WHERE id = ?', [nextReadAt, id])
    return this.getPaper(id)
  }

  updatePaper(
    id: string,
    patch: Partial<{
      projectId: string | null
      folderId: string | null
      title: string
      authors: string[]
      abstract: string
      pageCount: number
      lastReadPage: number
      lastReadAt: number | null
      tags: string[]
      outline: OutlineNode[]
      sectionSummaries: SectionSummary[]
      digest: PaperDigest | null
      notations: NotationItem[]
      readerPersona: string
    }>
  ): PaperRecord | null {
    const existing = this.getPaper(id)
    if (!existing) return null
    const now = Date.now()
    const nextProjectId = patch.projectId !== undefined ? patch.projectId : existing.projectId
    const projectChanged = patch.projectId !== undefined && patch.projectId !== existing.projectId
    const rawFolderId =
      patch.folderId !== undefined
        ? patch.folderId
        : projectChanged
          ? null
          : existing.folderId
    const nextFolderId = this.resolveValidFolderId(nextProjectId, rawFolderId)
    const nextDigest = patch.digest !== undefined ? patch.digest : existing.digest
    const pageChanged =
      patch.lastReadPage !== undefined && patch.lastReadPage !== existing.lastReadPage
    const nextLastReadAt =
      patch.lastReadAt !== undefined
        ? patch.lastReadAt
        : pageChanged
          ? Math.max(now, existing.lastReadAt ?? 0, existing.createdAt)
          : existing.lastReadAt
    this.execute(
      `UPDATE papers SET
        project_id = ?,
        folder_id = ?,
        title = ?,
        authors_json = ?,
        abstract = ?,
        page_count = ?,
        last_read_page = ?,
        tags_json = ?,
        outline_json = ?,
        section_summaries_json = ?,
        digest_json = ?,
        notations_json = ?,
        reader_persona = ?,
        last_read_at = ?,
        updated_at = ?
      WHERE id = ?`,
      [
        nextProjectId,
        nextFolderId,
        patch.title ?? existing.title,
        JSON.stringify(patch.authors ?? existing.authors),
        patch.abstract ?? existing.abstract,
        patch.pageCount ?? existing.pageCount,
        patch.lastReadPage ?? existing.lastReadPage,
        JSON.stringify(patch.tags ?? existing.tags),
        JSON.stringify(patch.outline ?? existing.outline),
        JSON.stringify(patch.sectionSummaries ?? existing.sectionSummaries),
        nextDigest ? JSON.stringify(nextDigest) : null,
        JSON.stringify(patch.notations ?? existing.notations),
        patch.readerPersona !== undefined ? patch.readerPersona : existing.readerPersona,
        nextLastReadAt,
        now,
        id
      ]
    )
    return this.getPaper(id)
  }

  /**
   * Atomically moves multiple papers to a target project/folder (or unassigned when projectId is null)
   * with same-folder duplicate protection (hash, sourceId, and normalized title) and a single persist().
   */
  movePapersLocation(
    paperIds: string[],
    projectId: string | null,
    folderId: string | null = null
  ): BatchMovePapersResult {
    const uniqueIds = Array.from(new Set(paperIds.map((id) => id.trim()).filter(Boolean)))
    if (uniqueIds.length === 0) {
      return { moved: [], skippedSameLocation: 0, skippedDuplicates: [] }
    }

    const targetLoc = this.normalizePaperLocation(projectId, folderId)
    const now = Date.now()

    // Snapshot existing papers already at the destination location
    const targetRows = this.queryAll<{
      id: string
      title: string
      content_hash: string | null
      source_type: string
      source_id: string | null
    }>(
      `SELECT id, title, content_hash, source_type, source_id FROM papers
       WHERE COALESCE(project_id, '') = COALESCE(?, '')
         AND COALESCE(folder_id, '') = COALESCE(?, '')`,
      [targetLoc.projectId, targetLoc.folderId]
    )
    const targetHashes = new Set<string>()
    const targetSources = new Set<string>()
    const targetTitles = new Set<string>()

    const makeSourceKey = (sourceType: string, sourceId: string | null): string | null => {
      if (!sourceId || sourceType === 'local') return null
      const norm = sourceId.trim().toLowerCase()
      if (!norm) return null
      const clean = sourceType === 'arxiv' ? norm.replace(/v\d+$/i, '') : norm
      return `${sourceType}:${clean}`
    }

    for (const r of targetRows) {
      if (r.content_hash) targetHashes.add(String(r.content_hash))
      const sk = makeSourceKey(String(r.source_type ?? 'local'), r.source_id ? String(r.source_id) : null)
      if (sk) targetSources.add(sk)
      const tk = normalizePaperTitleKey(String(r.title ?? ''))
      if (tk) targetTitles.add(tk)
    }

    let skippedSameLocation = 0
    const skippedDuplicates: BatchMovePapersResult['skippedDuplicates'] = []
    const movedIds: string[] = []

    const stmt = this.db.prepare(
      'UPDATE papers SET project_id = ?, folder_id = ?, updated_at = ? WHERE id = ?'
    )
    for (const pid of uniqueIds) {
      const row = this.queryOne<{
        id: string
        project_id: string | null
        folder_id: string | null
        title: string
        content_hash: string | null
        source_type: string
        source_id: string | null
      }>(
        'SELECT id, project_id, folder_id, title, content_hash, source_type, source_id FROM papers WHERE id = ?',
        [pid]
      )
      if (!row) continue

      const curLoc = this.normalizePaperLocation(
        row.project_id ? String(row.project_id) : null,
        row.folder_id ? String(row.folder_id) : null
      )
      if (
        curLoc.projectId === targetLoc.projectId &&
        curLoc.folderId === targetLoc.folderId
      ) {
        skippedSameLocation++
        continue
      }

      const hash = row.content_hash ? String(row.content_hash) : ''
      const sourceKey = makeSourceKey(
        String(row.source_type ?? 'local'),
        row.source_id ? String(row.source_id) : null
      )
      const titleStr = String(row.title ?? '')
      const titleKey = normalizePaperTitleKey(titleStr)

      if (hash && targetHashes.has(hash)) {
        skippedDuplicates.push({ id: pid, title: titleStr, reason: 'hash' })
        continue
      }
      if (sourceKey && targetSources.has(sourceKey)) {
        skippedDuplicates.push({ id: pid, title: titleStr, reason: 'source' })
        continue
      }
      if (titleKey && targetTitles.has(titleKey)) {
        skippedDuplicates.push({ id: pid, title: titleStr, reason: 'title' })
        continue
      }

      stmt.run([targetLoc.projectId, targetLoc.folderId, now, pid])
      movedIds.push(pid)
      if (hash) targetHashes.add(hash)
      if (sourceKey) targetSources.add(sourceKey)
      if (titleKey) targetTitles.add(titleKey)
    }
    stmt.free()
    if (movedIds.length > 0) {
      this.persist()
    }

    const moved: PaperRecord[] = []
    for (const pid of movedIds) {
      const rec = this.getPaper(pid)
      if (rec) moved.push(rec)
    }
    return { moved, skippedSameLocation, skippedDuplicates }
  }

  /**
   * Composes the effective 3-tier additive preference prompt for a paper:
   * Global applies everywhere, Project applies across its papers, Paper applies to this paper.
   * On any conflict, lower layer takes precedence (Paper > Project > Global).
   */
  resolveEffectivePaperPersona(paperId: string): string {
    const globalPersona = this.getAppSettings().readerPersona.trim()
    const paper = this.getPaper(paperId)
    const project = paper?.projectId ? this.getProject(paper.projectId) : null
    const projectPersona = (project?.readerPersona ?? '').trim()
    const paperPersona = (paper?.readerPersona ?? '').trim()

    const layers: Array<{ label: string; text: string }> = []
    if (globalPersona) layers.push({ label: '全局偏好', text: globalPersona })
    if (projectPersona) layers.push({ label: '项目偏好', text: projectPersona })
    if (paperPersona) layers.push({ label: '当前文献偏好', text: paperPersona })

    if (layers.length === 0) return ''
    if (layers.length === 1) return layers[0].text

    return [
      ...layers.map((l) => `- ${l.label}：${l.text}`),
      '（以上偏好共同生效；若存在冲突，严格按「当前文献偏好 > 项目偏好 > 全局偏好」优先执行）'
    ].join('\n')
  }

  deletePaper(id: string): void {
    this.execute('DELETE FROM papers WHERE id = ?', [id])
  }

  deletePapers(ids: string[]): string[] {
    const uniqueIds = Array.from(
      new Set(ids.filter((id) => typeof id === 'string' && id.trim().length > 0))
    )
    if (uniqueIds.length === 0) return []
    const stmt = this.db.prepare('DELETE FROM papers WHERE id = ?')
    try {
      for (const id of uniqueIds) {
        stmt.run([id])
      }
    } finally {
      stmt.free()
    }
    this.persist()
    return uniqueIds
  }

  // ---- Paper Pages (Text Index) ----

  savePaperPages(paperId: string, pages: Array<{ pageNumber: number; rawText: string; blocks: PaperPageBlock[] }>): void {
    const delStmt = this.db.prepare('DELETE FROM paper_pages WHERE paper_id = ?')
    delStmt.run([paperId])
    delStmt.free()

    const insStmt = this.db.prepare(
      'INSERT INTO paper_pages (paper_id, page_number, raw_text, blocks_json) VALUES (?, ?, ?, ?)'
    )
    for (const p of pages) {
      insStmt.run([paperId, p.pageNumber, p.rawText, JSON.stringify(p.blocks)])
    }
    insStmt.free()
    this.persist()
  }

  getPaperPages(paperId: string): PaperPageIndex[] {
    const rows = this.queryAll(
      'SELECT paper_id, page_number, raw_text, blocks_json FROM paper_pages WHERE paper_id = ? ORDER BY page_number ASC',
      [paperId]
    )
    return rows.map((r) => ({
      paperId: String(r.paper_id),
      pageNumber: Number(r.page_number),
      rawText: String(r.raw_text ?? ''),
      blocks: safeJsonParse<PaperPageBlock[]>(r.blocks_json as string, [])
    }))
  }

  hasPaperIndex(paperId: string): boolean {
    const row = this.queryOne<{ cnt: number }>(
      'SELECT COUNT(*) as cnt FROM paper_pages WHERE paper_id = ?',
      [paperId]
    )
    return Number(row?.cnt ?? 0) > 0
  }

  // ---- Threads ----

  private mapThread(row: Record<string, unknown>): BreakdownThread {
    return {
      id: String(row.id),
      paperId: String(row.paper_id),
      pageNumber: Number(row.page_number),
      selectionType: String(row.selection_type) as 'text' | 'region' | 'chat',
      selectedText: String(row.selected_text ?? ''),
      imagePath: row.image_path ? String(row.image_path) : null,
      rects: safeJsonParse<NormalizedRect[]>(row.rects_json as string, []),
      contentKind: String(row.content_kind) as ContentKind,
      depthMode: String(row.depth_mode) as BreakdownDepth,
      modelProfileId: row.model_profile_id ? String(row.model_profile_id) : null,
      ocrText: row.ocr_text ? String(row.ocr_text) : null,
      title: String(row.title),
      color: String(row.color ?? '#6366f1'),
      pinned: Number(row.pinned) === 1,
      createdAt: Number(row.created_at),
      updatedAt: Number(row.updated_at)
    }
  }

  listThreads(paperId: string): BreakdownThread[] {
    const rows = this.queryAll(
      'SELECT * FROM threads WHERE paper_id = ? ORDER BY pinned DESC, page_number ASC, created_at DESC',
      [paperId]
    )
    return rows.map((r) => this.mapThread(r))
  }

  getThread(threadId: string): BreakdownThread | null {
    const row = this.queryOne('SELECT * FROM threads WHERE id = ?', [threadId])
    return row ? this.mapThread(row) : null
  }

  createThread(input: CreateThreadInput & { imagePath?: string | null }): BreakdownThread {
    const id = uuidv4()
    const now = Date.now()
    const defaultTitle =
      input.title?.trim() ||
      (input.selectionType === 'chat'
        ? '全文对话'
        : input.selectedText
          ? input.selectedText.replace(/\s+/g, ' ').trim().slice(0, 46)
          : `第 ${input.pageNumber} 页${CONTENT_KIND_META[input.contentKind].label}`)
    const color =
      input.color ??
      (input.selectionType === 'chat' ? '#0284c7' : CONTENT_KIND_META[input.contentKind].color)

    this.execute(
      `INSERT INTO threads (
        id, paper_id, page_number, selection_type, selected_text, image_path,
        rects_json, content_kind, depth_mode, model_profile_id, title, color, pinned, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?)`,
      [
        id,
        input.paperId,
        input.pageNumber,
        input.selectionType,
        input.selectedText ?? '',
        input.imagePath ?? null,
        JSON.stringify(input.rects),
        input.contentKind,
        input.depthMode,
        input.modelProfileId ?? null,
        defaultTitle,
        color,
        now,
        now
      ]
    )
    this.execute('UPDATE papers SET last_read_at = MAX(COALESCE(last_read_at, 0), ?) WHERE id = ?', [
      now,
      input.paperId
    ])
    return this.getThread(id)!
  }

  updateThread(
    threadId: string,
    patch: Partial<{
      title: string
      contentKind: ContentKind
      depthMode: BreakdownDepth
      modelProfileId: string | null
      ocrText: string | null
      pinned: boolean
      color: string
    }>
  ): BreakdownThread | null {
    const existing = this.getThread(threadId)
    if (!existing) return null
    const now = Date.now()
    const validPatchKind =
      patch.contentKind && patch.contentKind in CONTENT_KIND_META ? patch.contentKind : undefined
    const nextKind = validPatchKind ?? existing.contentKind
    const nextColor =
      patch.color ?? (validPatchKind ? CONTENT_KIND_META[validPatchKind].color : existing.color)
    const nextModelProfileId =
      patch.modelProfileId !== undefined ? patch.modelProfileId : (existing.modelProfileId ?? null)
    const nextOcrText = patch.ocrText !== undefined ? patch.ocrText : (existing.ocrText ?? null)
    this.execute(
      `UPDATE threads SET
        title = ?,
        content_kind = ?,
        depth_mode = ?,
        model_profile_id = ?,
        ocr_text = ?,
        pinned = ?,
        color = ?,
        updated_at = ?
      WHERE id = ?`,
      [
        patch.title ?? existing.title,
        nextKind,
        patch.depthMode ?? existing.depthMode,
        nextModelProfileId,
        nextOcrText,
        patch.pinned !== undefined ? (patch.pinned ? 1 : 0) : existing.pinned ? 1 : 0,
        nextColor,
        now,
        threadId
      ]
    )
    return this.getThread(threadId)
  }

  deleteThread(threadId: string): void {
    this.execute('DELETE FROM threads WHERE id = ?', [threadId])
  }

  // ---- Messages ----

  private mapMessage(row: Record<string, unknown>): ChatMessage {
    return {
      id: String(row.id),
      paperId: String(row.paper_id),
      threadId: row.thread_id ? String(row.thread_id) : null,
      scope: (String(row.scope) as 'thread' | 'paper') || 'thread',
      role: String(row.role) as 'user' | 'assistant',
      content: String(row.content),
      quotedExcerpt: row.quoted_excerpt ? String(row.quoted_excerpt) : null,
      modelUsed: row.model_used ? String(row.model_used) : null,
      createdAt: Number(row.created_at)
    }
  }

  listThreadMessages(threadId: string): ChatMessage[] {
    const rows = this.queryAll(
      'SELECT * FROM messages WHERE thread_id = ? ORDER BY created_at ASC',
      [threadId]
    )
    return rows.map((r) => this.mapMessage(r))
  }

  createMessage(input: {
    paperId: string
    threadId: string | null
    scope?: 'thread' | 'paper'
    role: 'user' | 'assistant'
    content: string
    quotedExcerpt?: string | null
    modelUsed?: string | null
  }): ChatMessage {
    const id = uuidv4()
    let now = Date.now()
    if (input.threadId) {
      const maxAttRow = this.queryOne<{ max_ts: number | null }>(
        'SELECT MAX(created_at) as max_ts FROM thread_attachments WHERE thread_id = ?',
        [input.threadId]
      )
      const maxAttTs = Number(maxAttRow?.max_ts ?? 0)
      if (maxAttTs >= now) {
        now = maxAttTs + 1
      }
    }
    this.execute(
      `INSERT INTO messages (
        id, paper_id, thread_id, scope, role, content, quoted_excerpt, model_used, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        id,
        input.paperId,
        input.threadId,
        input.scope ?? 'thread',
        input.role,
        input.content,
        input.quotedExcerpt ?? null,
        input.modelUsed ?? null,
        now
      ]
    )
    if (input.threadId) {
      this.execute('UPDATE threads SET updated_at = ? WHERE id = ?', [now, input.threadId])
    }
    this.execute('UPDATE papers SET last_read_at = MAX(COALESCE(last_read_at, 0), ?) WHERE id = ?', [
      now,
      input.paperId
    ])
    const row = this.queryOne('SELECT * FROM messages WHERE id = ?', [id])
    return this.mapMessage(row!)
  }

  getMessage(messageId: string): ChatMessage | null {
    const row = this.queryOne('SELECT * FROM messages WHERE id = ?', [messageId])
    return row ? this.mapMessage(row) : null
  }

  updateMessageContent(messageId: string, content: string): ChatMessage | null {
    const existing = this.getMessage(messageId)
    if (!existing) return null
    if (existing.content === content) return existing
    this.execute('UPDATE messages SET content = ? WHERE id = ?', [content, messageId])
    return { ...existing, content }
  }

  /**
   * Retains trailing `## 推荐追问` sections only on the latest `keepCount` assistant messages
   * inside `threadId`, stripping them from older assistant messages in SQLite to keep long
   * threads clean and minimize database size. Returns all pruned messages.
   */
  pruneOldFollowUpsInThread(threadId: string, keepCount: number): ChatMessage[] {
    const rawNum = Number(keepCount)
    const safeKeep = Number.isFinite(rawNum)
      ? Math.max(0, Math.min(MAX_FOLLOWUP_RETENTION_COUNT, Math.round(rawNum)))
      : DEFAULT_FOLLOWUP_RETENTION_COUNT
    const rows = this.queryAll(
      "SELECT * FROM messages WHERE thread_id = ? AND role = 'assistant' ORDER BY created_at DESC",
      [threadId]
    )
    const pruned: ChatMessage[] = []
    for (let i = safeKeep; i < rows.length; i++) {
      const msg = this.mapMessage(rows[i])
      const stripped = stripTrailingFollowUpSection(msg.content)
      if (stripped !== msg.content) {
        this.execute('UPDATE messages SET content = ? WHERE id = ?', [stripped, msg.id])
        pruned.push({ ...msg, content: stripped })
      }
    }
    return pruned
  }

  /**
   * Applies `keepCount` follow-up retention across every thread in SQLite.
   */
  pruneAllThreadsFollowUps(keepCount: number): number {
    const rawNum = Number(keepCount)
    const safeKeep = Number.isFinite(rawNum)
      ? Math.max(0, Math.min(MAX_FOLLOWUP_RETENTION_COUNT, Math.round(rawNum)))
      : DEFAULT_FOLLOWUP_RETENTION_COUNT
    const threadRows = this.queryAll<{ thread_id: string }>(
      "SELECT DISTINCT thread_id FROM messages WHERE thread_id IS NOT NULL AND role = 'assistant' AND content LIKE '%推荐%追问%'"
    )
    let totalPruned = 0
    for (const r of threadRows) {
      totalPruned += this.pruneOldFollowUpsInThread(r.thread_id, safeKeep).length
    }
    return totalPruned
  }

  // ---- Model Profiles ----

  private mapProfile(row: Record<string, unknown>): ModelProfile {
    return {
      id: String(row.id),
      name: String(row.name),
      baseUrl: String(row.base_url),
      apiKey: this.cipher.decrypt(String(row.api_key_enc ?? '')),
      modelId: String(row.model_id),
      supportsVision: Number(row.supports_vision) === 1,
      isDefaultText: Number(row.is_default_text) === 1,
      isDefaultVision: Number(row.is_default_vision) === 1,
      createdAt: Number(row.created_at)
    }
  }

  listModelProfiles(): ModelProfile[] {
    const rows = this.queryAll('SELECT * FROM model_profiles ORDER BY created_at ASC')
    const profiles = rows.map((r) => this.mapProfile(r))
    const orderRow = this.queryOne<{ value: string }>(
      "SELECT value FROM app_settings WHERE key = 'modelProfileOrder'"
    )
    const savedOrder = safeJsonParse<string[]>(orderRow?.value ?? null, [])
    if (!Array.isArray(savedOrder) || savedOrder.length === 0) {
      return profiles
    }
    const rankMap = new Map<string, number>()
    savedOrder.forEach((id, idx) => {
      if (typeof id === 'string' && !rankMap.has(id)) {
        rankMap.set(id, idx)
      }
    })
    return [...profiles].sort((a, b) => {
      const ra = rankMap.get(a.id)
      const rb = rankMap.get(b.id)
      if (ra !== undefined && rb !== undefined) return ra - rb
      if (ra !== undefined) return -1
      if (rb !== undefined) return 1
      return a.createdAt - b.createdAt
    })
  }

  reorderModelProfiles(orderedIds: string[]): ModelProfile[] {
    const existingIds = new Set(this.listModelProfiles().map((p) => p.id))
    const cleaned: string[] = []
    for (const id of orderedIds) {
      if (typeof id === 'string' && existingIds.has(id) && !cleaned.includes(id)) {
        cleaned.push(id)
      }
    }
    for (const id of existingIds) {
      if (!cleaned.includes(id)) cleaned.push(id)
    }
    this.execute(
      'INSERT INTO app_settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
      ['modelProfileOrder', JSON.stringify(cleaned)]
    )
    return this.listModelProfiles()
  }

  getModelProfile(id: string): ModelProfile | null {
    const row = this.queryOne('SELECT * FROM model_profiles WHERE id = ?', [id])
    return row ? this.mapProfile(row) : null
  }

  getPreferredProfile(requireVision: boolean): ModelProfile | null {
    const all = this.listModelProfiles()
    if (all.length === 0) return null
    if (requireVision) {
      return (
        all.find((p) => p.isDefaultVision && p.supportsVision) ??
        all.find((p) => p.supportsVision) ??
        all.find((p) => p.isDefaultText) ??
        all[0]
      )
    }
    return all.find((p) => p.isDefaultText) ?? all[0]
  }

  saveModelProfile(input: SaveModelProfileInput): ModelProfile {
    const existingProfiles = this.listModelProfiles()
    const isFirst = existingProfiles.length === 0
    const isDefaultText = input.isDefaultText || isFirst
    const isDefaultVision =
      input.supportsVision && (input.isDefaultVision || !existingProfiles.some((p) => p.isDefaultVision))

    if (isDefaultText) {
      this.execute('UPDATE model_profiles SET is_default_text = 0')
    }
    if (isDefaultVision) {
      this.execute('UPDATE model_profiles SET is_default_vision = 0')
    }

    const encryptedKey = this.cipher.encrypt(input.apiKey.trim())
    const normalizedUrl = input.baseUrl.trim().replace(/\/+$/, '')

    if (input.id && this.getModelProfile(input.id)) {
      this.execute(
        `UPDATE model_profiles SET
          name = ?, base_url = ?, api_key_enc = ?, model_id = ?,
          supports_vision = ?, is_default_text = ?, is_default_vision = ?
        WHERE id = ?`,
        [
          input.name.trim(),
          normalizedUrl,
          encryptedKey,
          input.modelId.trim(),
          input.supportsVision ? 1 : 0,
          isDefaultText ? 1 : 0,
          isDefaultVision ? 1 : 0,
          input.id
        ]
      )
      return this.getModelProfile(input.id)!
    }

    const id = uuidv4()
    this.execute(
      `INSERT INTO model_profiles (
        id, name, base_url, api_key_enc, model_id,
        supports_vision, is_default_text, is_default_vision, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        id,
        input.name.trim(),
        normalizedUrl,
        encryptedKey,
        input.modelId.trim(),
        input.supportsVision ? 1 : 0,
        isDefaultText ? 1 : 0,
        isDefaultVision ? 1 : 0,
        Date.now()
      ]
    )
    return this.getModelProfile(id)!
  }

  deleteModelProfile(id: string): void {
    this.execute('DELETE FROM model_profiles WHERE id = ?', [id])
    const orderRow = this.queryOne<{ value: string }>(
      "SELECT value FROM app_settings WHERE key = 'modelProfileOrder'"
    )
    if (orderRow) {
      const savedOrder = safeJsonParse<string[]>(orderRow.value, [])
      const nextOrder = savedOrder.filter((item) => item !== id)
      this.execute(
        'INSERT INTO app_settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
        ['modelProfileOrder', JSON.stringify(nextOrder)]
      )
    }
  }

  // ---- Thread Attachments (Cross-page comparisons) ----

  private mapAttachment(row: Record<string, unknown>): ThreadAttachment {
    return {
      id: String(row.id),
      threadId: String(row.thread_id),
      paperId: String(row.paper_id),
      messageId: row.message_id ? String(row.message_id) : null,
      pageNumber: Number(row.page_number),
      selectionType: String(row.selection_type) as 'text' | 'region',
      selectedText: String(row.selected_text ?? ''),
      imagePath: row.image_path ? String(row.image_path) : null,
      rects: safeJsonParse<NormalizedRect[]>(row.rects_json as string, []),
      label: String(row.label ?? ''),
      createdAt: Number(row.created_at)
    }
  }

  listThreadAttachments(threadId: string): ThreadAttachment[] {
    const rows = this.queryAll(
      'SELECT * FROM thread_attachments WHERE thread_id = ? ORDER BY created_at ASC',
      [threadId]
    )
    return rows.map((r) => this.mapAttachment(r))
  }

  getAttachment(id: string): ThreadAttachment | null {
    const row = this.queryOne('SELECT * FROM thread_attachments WHERE id = ?', [id])
    return row ? this.mapAttachment(row) : null
  }

  createThreadAttachment(
    input: AddAttachmentInput & { imagePath?: string | null }
  ): ThreadAttachment {
    const id = uuidv4()
    let now = Date.now()
    const maxMsgRow = this.queryOne<{ max_ts: number | null }>(
      'SELECT MAX(created_at) as max_ts FROM messages WHERE thread_id = ?',
      [input.threadId]
    )
    const maxMsgTs = Number(maxMsgRow?.max_ts ?? 0)
    if (maxMsgTs >= now) {
      now = maxMsgTs + 1
    }
    const label =
      input.label?.trim() ||
      (input.selectedText
        ? `p.${input.pageNumber}: ${input.selectedText.replace(/\s+/g, ' ').trim().slice(0, 32)}`
        : `p.${input.pageNumber} 框选截图`)
    this.execute(
      `INSERT INTO thread_attachments (
        id, thread_id, paper_id, page_number, selection_type, selected_text,
        image_path, rects_json, label, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        id,
        input.threadId,
        input.paperId,
        input.pageNumber,
        input.selectionType,
        input.selectedText ?? '',
        input.imagePath ?? null,
        JSON.stringify(input.rects),
        label,
        now
      ]
    )
    this.execute('UPDATE threads SET updated_at = ? WHERE id = ?', [now, input.threadId])
    return this.getAttachment(id)!
  }

  bindAttachmentsToMessage(attachmentIds: string[], messageId: string): void {
    const uniqueIds = Array.from(new Set(attachmentIds.filter(Boolean)))
    if (uniqueIds.length === 0 || !messageId) return
    const stmt = this.db.prepare('UPDATE thread_attachments SET message_id = ? WHERE id = ?')
    for (const id of uniqueIds) {
      stmt.run([messageId, id])
    }
    stmt.free()
    this.persist()
  }

  deleteThreadAttachment(id: string): void {
    this.execute('DELETE FROM thread_attachments WHERE id = ?', [id])
  }

  // ---- App Settings ----

  getAppSettings(defaultPythonPath = ''): AppSettings {
    const rows = this.queryAll<{ key: string; value: string }>('SELECT key, value FROM app_settings')
    const map = new Map(rows.map((r) => [r.key, r.value]))
    const storedShortcuts = safeJsonParse<Partial<ShortcutMap>>(map.get('shortcuts'), {})
    const storedExtRaw = safeJsonParse<Record<string, unknown>>(map.get('enabledExtensions'), {})
    const enabledExtensions: Record<string, boolean> = {}
    if (storedExtRaw && typeof storedExtRaw === 'object' && !Array.isArray(storedExtRaw)) {
      for (const [k, v] of Object.entries(storedExtRaw)) {
        if (typeof v === 'boolean') enabledExtensions[k] = v
      }
    }
    const rawEnabled = map.get('followUpSuggestionsEnabled')
    const rawRetention = map.get('followUpRetentionCount')
    const legacyDisabledByZero = rawEnabled === undefined && rawRetention === '0'
    const followUpSuggestionsEnabled =
      rawEnabled !== undefined
        ? rawEnabled !== 'false'
        : legacyDisabledByZero
          ? false
          : DEFAULT_FOLLOWUP_SUGGESTIONS_ENABLED
    const followUpRetentionCount = legacyDisabledByZero
      ? DEFAULT_FOLLOWUP_RETENTION_COUNT
      : map.has('followUpRetentionCount')
        ? normalizeFollowUpRetentionCount(rawRetention)
        : DEFAULT_FOLLOWUP_RETENTION_COUNT

    const openAlexKeyEnc = map.get('openAlexApiKeyEnc') ?? ''
    const openAlexApiKey = openAlexKeyEnc ? this.cipher.decrypt(openAlexKeyEnc) : ''

    return {
      readerPersona: map.get('readerPersona') ?? '',
      pythonPath: map.get('pythonPath') ?? defaultPythonPath,
      autoVerifyPythonCode: map.get('autoVerifyPythonCode') !== 'false',
      shortcuts: resolveShortcuts(storedShortcuts),
      defaultSettingsTab: normalizeSettingsTab(map.get('defaultSettingsTab')),
      enabledExtensions,
      visionHandoffToText: map.get('visionHandoffToText') === 'true',
      followUpSuggestionsEnabled,
      followUpRetentionCount,
      openAlexApiKey
    }
  }

  saveAppSettings(patch: Partial<AppSettings>): AppSettings {
    const current = this.getAppSettings()
    const next: AppSettings = {
      readerPersona: patch.readerPersona !== undefined ? patch.readerPersona : current.readerPersona,
      pythonPath: patch.pythonPath !== undefined ? patch.pythonPath.trim() : current.pythonPath,
      autoVerifyPythonCode:
        patch.autoVerifyPythonCode !== undefined
          ? Boolean(patch.autoVerifyPythonCode)
          : current.autoVerifyPythonCode,
      shortcuts: patch.shortcuts ? resolveShortcuts(patch.shortcuts) : current.shortcuts,
      defaultSettingsTab:
        patch.defaultSettingsTab !== undefined
          ? normalizeSettingsTab(patch.defaultSettingsTab)
          : current.defaultSettingsTab,
      enabledExtensions:
        patch.enabledExtensions !== undefined
          ? { ...patch.enabledExtensions }
          : current.enabledExtensions,
      visionHandoffToText:
        patch.visionHandoffToText !== undefined
          ? Boolean(patch.visionHandoffToText)
          : current.visionHandoffToText,
      followUpSuggestionsEnabled:
        patch.followUpSuggestionsEnabled !== undefined
          ? Boolean(patch.followUpSuggestionsEnabled)
          : current.followUpSuggestionsEnabled,
      followUpRetentionCount:
        patch.followUpRetentionCount !== undefined
          ? normalizeFollowUpRetentionCount(patch.followUpRetentionCount)
          : current.followUpRetentionCount,
      openAlexApiKey:
        patch.openAlexApiKey !== undefined
          ? patch.openAlexApiKey.trim()
          : (current.openAlexApiKey ?? '')
    }
    this.execute(
      'INSERT INTO app_settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
      ['readerPersona', next.readerPersona]
    )
    this.execute(
      'INSERT INTO app_settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
      ['pythonPath', next.pythonPath]
    )
    this.execute(
      'INSERT INTO app_settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
      ['autoVerifyPythonCode', next.autoVerifyPythonCode ? 'true' : 'false']
    )
    this.execute(
      'INSERT INTO app_settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
      ['shortcuts', JSON.stringify(next.shortcuts)]
    )
    this.execute(
      'INSERT INTO app_settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
      ['defaultSettingsTab', next.defaultSettingsTab]
    )
    this.execute(
      'INSERT INTO app_settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
      ['enabledExtensions', JSON.stringify(next.enabledExtensions)]
    )
    this.execute(
      'INSERT INTO app_settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
      ['visionHandoffToText', next.visionHandoffToText ? 'true' : 'false']
    )
    this.execute(
      'INSERT INTO app_settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
      ['followUpSuggestionsEnabled', next.followUpSuggestionsEnabled ? 'true' : 'false']
    )
    this.execute(
      'INSERT INTO app_settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
      ['followUpRetentionCount', String(next.followUpRetentionCount)]
    )
    if (patch.openAlexApiKey !== undefined) {
      const encKey = next.openAlexApiKey ? this.cipher.encrypt(next.openAlexApiKey) : ''
      this.execute(
        'INSERT INTO app_settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
        ['openAlexApiKeyEnc', encKey]
      )
    }
    if (patch.followUpRetentionCount !== undefined && next.followUpSuggestionsEnabled) {
      this.pruneAllThreadsFollowUps(next.followUpRetentionCount)
    }
    return next
  }

  getPluginData<T>(pluginId: string, key: string, fallback: T): T {
    const storageKey = `ext:${pluginId}:${key}`
    const row = this.queryOne<{ value: string }>('SELECT value FROM app_settings WHERE key = ?', [
      storageKey
    ])
    if (!row) return fallback
    return safeJsonParse<T>(row.value, fallback)
  }

  setPluginData<T>(pluginId: string, key: string, value: T): void {
    const storageKey = `ext:${pluginId}:${key}`
    this.execute(
      'INSERT INTO app_settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
      [storageKey, JSON.stringify(value)]
    )
  }

  getLastPdfSaveDir(): string | null {
    const row = this.queryOne<{ value: string }>(
      "SELECT value FROM app_settings WHERE key = 'lastPdfSaveDir'"
    )
    const dir = row?.value?.trim()
    return dir && fs.existsSync(dir) ? dir : null
  }

  setLastPdfSaveDir(dirPath: string): void {
    const trimmed = dirPath.trim()
    if (!trimmed) return
    this.execute(
      'INSERT INTO app_settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
      ['lastPdfSaveDir', trimmed]
    )
  }

  // ---- Built-in Plugin Configs (BabelDOC & Discovery Translate) ----

  getBabelDocConfig(): BabelDocPluginConfig {
    const stored = this.getPluginData<Partial<BabelDocPluginConfig & { apiKeyEnc?: string }>>(
      'babeldoc-translate',
      'config',
      {}
    )
    const decryptedKey = stored.apiKeyEnc ? this.cipher.decrypt(stored.apiKeyEnc) : ''
    return {
      executablePath: stored.executablePath ?? '',
      baseUrl: stored.baseUrl ?? '',
      apiKey: decryptedKey,
      model: stored.model ?? '',
      langIn: stored.langIn ?? 'en',
      langOut: stored.langOut ?? 'zh-CN',
      qps: typeof stored.qps === 'number' && stored.qps >= 1 && stored.qps <= 20 ? stored.qps : 4,
      customSystemPrompt: stored.customSystemPrompt ?? '',
      disableRichText: stored.disableRichText !== undefined ? Boolean(stored.disableRichText) : true,
      autoExtractGlossary: Boolean(stored.autoExtractGlossary)
    }
  }

  saveBabelDocConfig(patch: Partial<BabelDocPluginConfig>): BabelDocPluginConfig {
    const current = this.getBabelDocConfig()
    const next: BabelDocPluginConfig = {
      executablePath: (patch.executablePath ?? current.executablePath).trim(),
      baseUrl: (patch.baseUrl ?? current.baseUrl).trim().replace(/\/+$/, ''),
      apiKey: patch.apiKey !== undefined ? patch.apiKey.trim() : current.apiKey,
      model: (patch.model ?? current.model).trim(),
      langIn: (patch.langIn ?? current.langIn).trim() || 'en',
      langOut: (patch.langOut ?? current.langOut).trim() || 'zh-CN',
      qps:
        typeof patch.qps === 'number' && Number.isFinite(patch.qps)
          ? Math.max(1, Math.min(20, Math.round(patch.qps)))
          : current.qps,
      customSystemPrompt:
        patch.customSystemPrompt !== undefined
          ? patch.customSystemPrompt
          : current.customSystemPrompt,
      disableRichText:
        patch.disableRichText !== undefined ? Boolean(patch.disableRichText) : current.disableRichText,
      autoExtractGlossary:
        patch.autoExtractGlossary !== undefined
          ? Boolean(patch.autoExtractGlossary)
          : current.autoExtractGlossary
    }

    const { apiKey, ...rest } = next
    this.setPluginData('babeldoc-translate', 'config', {
      ...rest,
      apiKeyEnc: apiKey ? this.cipher.encrypt(apiKey) : ''
    })
    return next
  }

  findPaperByTranslatedSourceHash(
    sourceHash: string,
    location?: PaperLocationScope
  ): PaperRecord | null {
    if (!sourceHash) return null
    const map = this.getPluginData<Record<string, string | string[]>>(
      'babeldoc-translate',
      'sourceHashes',
      {}
    )
    const raw = map[sourceHash]
    if (!raw) return null
    const candidateIds = Array.isArray(raw) ? raw : [raw]
    const targetLoc = location
      ? this.normalizePaperLocation(location.projectId, location.folderId)
      : null
    for (const paperId of candidateIds) {
      const paper = this.getPaper(paperId)
      if (!paper) continue
      if (!targetLoc) return paper
      const pLoc = this.normalizePaperLocation(paper.projectId, paper.folderId)
      if (pLoc.projectId === targetLoc.projectId && pLoc.folderId === targetLoc.folderId) {
        return paper
      }
    }
    return null
  }

  recordTranslatedSourceHash(sourceHash: string, paperId: string): void {
    if (!sourceHash || !paperId) return
    const map = this.getPluginData<Record<string, string | string[]>>(
      'babeldoc-translate',
      'sourceHashes',
      {}
    )
    const prev = map[sourceHash]
    const list = Array.isArray(prev) ? prev.filter(Boolean) : prev ? [prev] : []
    if (!list.includes(paperId)) {
      list.push(paperId)
    }
    map[sourceHash] = list.length === 1 ? list[0] : list
    this.setPluginData('babeldoc-translate', 'sourceHashes', map)
  }

  getDiscoveryTranslateConfig(): DiscoveryTranslateConfig {
    const stored = this.getPluginData<Partial<DiscoveryTranslateConfig>>(
      'discovery-translate',
      'config',
      {}
    )
    return {
      autoTranslate: Boolean(stored.autoTranslate),
      modelProfileId:
        typeof stored.modelProfileId === 'string' && stored.modelProfileId.trim()
          ? stored.modelProfileId.trim()
          : null
    }
  }

  saveDiscoveryTranslateConfig(
    patch: Partial<DiscoveryTranslateConfig>
  ): DiscoveryTranslateConfig {
    const current = this.getDiscoveryTranslateConfig()
    const next: DiscoveryTranslateConfig = {
      autoTranslate:
        patch.autoTranslate !== undefined ? Boolean(patch.autoTranslate) : current.autoTranslate,
      modelProfileId:
        patch.modelProfileId !== undefined
          ? patch.modelProfileId && patch.modelProfileId.trim()
            ? patch.modelProfileId.trim()
            : null
          : current.modelProfileId
    }
    this.setPluginData('discovery-translate', 'config', next)
    return next
  }

  // ---- Scholar Inbox Plugin (Encrypted Session, Config, Feedback & Thread Signals) ----

  getScholarInboxConfig(): ScholarInboxPluginConfig {
    const stored = this.getPluginData<Partial<ScholarInboxPluginConfig>>(
      'scholar-inbox',
      'config',
      {}
    )
    const mode: ScholarInboxFreshnessMode =
      stored.alignedRankingMode === 'semantic-equal' ? 'semantic-equal' : 'freshness-boost'
    return {
      autoBookmarkOnImport:
        stored.autoBookmarkOnImport !== undefined ? Boolean(stored.autoBookmarkOnImport) : true,
      alignedRankingMode: mode
    }
  }

  saveScholarInboxConfig(patch: Partial<ScholarInboxPluginConfig>): ScholarInboxPluginConfig {
    const current = this.getScholarInboxConfig()
    const next: ScholarInboxPluginConfig = {
      autoBookmarkOnImport:
        patch.autoBookmarkOnImport !== undefined
          ? Boolean(patch.autoBookmarkOnImport)
          : current.autoBookmarkOnImport,
      alignedRankingMode:
        patch.alignedRankingMode === 'semantic-equal' ||
        patch.alignedRankingMode === 'freshness-boost'
          ? patch.alignedRankingMode
          : current.alignedRankingMode
    }
    this.setPluginData('scholar-inbox', 'config', next)
    return next
  }

  getScholarInboxSession(): {
    cookies: Array<{
      name: string
      value: string
      domain?: string
      path?: string
      expires?: number | null
      secure?: boolean
      httpOnly?: boolean
    }>
    accountLabel: string | null
    updatedAt: number | null
  } {
    const stored = this.getPluginData<{
      cookiesEnc?: string
      accountLabel?: string | null
      updatedAt?: number | null
    }>('scholar-inbox', 'session', {})
    if (!stored.cookiesEnc) {
      return { cookies: [], accountLabel: null, updatedAt: null }
    }
    try {
      const plain = this.cipher.decrypt(stored.cookiesEnc)
      if (!plain) return { cookies: [], accountLabel: null, updatedAt: null }
      const parsed = JSON.parse(plain)
      const cookies = Array.isArray(parsed)
        ? parsed.filter(
            (c): c is { name: string; value: string; domain?: string; path?: string } =>
              Boolean(c && typeof c === 'object' && typeof c.name === 'string' && typeof c.value === 'string')
          )
        : []
      return {
        cookies,
        accountLabel:
          typeof stored.accountLabel === 'string' && stored.accountLabel.trim()
            ? stored.accountLabel.trim()
            : null,
        updatedAt: typeof stored.updatedAt === 'number' ? stored.updatedAt : null
      }
    } catch {
      return { cookies: [], accountLabel: null, updatedAt: null }
    }
  }

  saveScholarInboxSession(session: {
    cookies: Array<{
      name: string
      value: string
      domain?: string
      path?: string
      expires?: number | null
      secure?: boolean
      httpOnly?: boolean
    }>
    accountLabel: string | null
    updatedAt?: number
  }): void {
    const updatedAt = session.updatedAt ?? Date.now()
    const cookiesEnc =
      session.cookies.length > 0 ? this.cipher.encrypt(JSON.stringify(session.cookies)) : ''
    this.setPluginData('scholar-inbox', 'session', {
      cookiesEnc,
      accountLabel: session.accountLabel,
      updatedAt
    })
  }

  clearScholarInboxSession(): void {
    this.setPluginData('scholar-inbox', 'session', {
      cookiesEnc: '',
      accountLabel: null,
      updatedAt: null
    })
  }

  getScholarInboxFeedbackState(): {
    dismissedPapers: ScholarInboxDismissedPaper[]
    negativeByScope: Record<
      string,
      Array<{ dismissedKey: string; terms: Record<string, number>; createdAt: number }>
    >
  } {
    const stored = this.getPluginData<{
      dismissedPapers?: ScholarInboxDismissedPaper[]
      negativeByScope?: Record<
        string,
        Array<{ dismissedKey: string; terms: Record<string, number>; createdAt: number }>
      >
    }>('scholar-inbox', 'feedback', {})
    return {
      dismissedPapers: Array.isArray(stored.dismissedPapers) ? stored.dismissedPapers : [],
      negativeByScope:
        stored.negativeByScope && typeof stored.negativeByScope === 'object'
          ? stored.negativeByScope
          : {}
    }
  }

  saveScholarInboxFeedbackState(state: {
    dismissedPapers: ScholarInboxDismissedPaper[]
    negativeByScope: Record<
      string,
      Array<{ dismissedKey: string; terms: Record<string, number>; createdAt: number }>
    >
  }): void {
    this.setPluginData('scholar-inbox', 'feedback', state)
  }

  getScholarInboxQueryCache(hashKey: string): string | null {
    if (!hashKey) return null
    const map = this.getPluginData<Record<string, { query: string; updatedAt: number }>>(
      'scholar-inbox',
      'queryCache',
      {}
    )
    const hit = map[hashKey]
    return hit && typeof hit.query === 'string' && hit.query.trim() ? hit.query : null
  }

  saveScholarInboxQueryCache(hashKey: string, query: string): void {
    if (!hashKey || !query.trim()) return
    const map = this.getPluginData<Record<string, { query: string; updatedAt: number }>>(
      'scholar-inbox',
      'queryCache',
      {}
    )
    map[hashKey] = { query: query.trim(), updatedAt: Date.now() }
    // Keep at most 24 cached entries
    const entries = Object.entries(map)
    if (entries.length > 24) {
      entries.sort((a, b) => (b[1]?.updatedAt ?? 0) - (a[1]?.updatedAt ?? 0))
      const trimmed: Record<string, { query: string; updatedAt: number }> = {}
      for (const [k, v] of entries.slice(0, 24)) {
        trimmed[k] = v
      }
      this.setPluginData('scholar-inbox', 'queryCache', trimmed)
      return
    }
    this.setPluginData('scholar-inbox', 'queryCache', map)
  }

  getScholarInboxSeedMetadata(paperId: string): {
    scholarInboxId: string | null
    officialTitle: string
    officialAbstract: string
    authors: string[]
    arxivId: string | null
    updatedAt: number
  } | null {
    if (!paperId) return null
    const map = this.getPluginData<
      Record<
        string,
        {
          scholarInboxId: string | null
          officialTitle: string
          officialAbstract: string
          authors: string[]
          arxivId: string | null
          updatedAt: number
        }
      >
    >('scholar-inbox', 'seedMetadataCache', {})
    const hit = map[paperId]
    if (!hit || typeof hit.officialTitle !== 'string') return null
    return hit
  }

  listScholarInboxSeedMetadataMap(): Record<
    string,
    {
      scholarInboxId: string | null
      officialTitle: string
      officialAbstract: string
      authors: string[]
      arxivId: string | null
      updatedAt: number
    }
  > {
    return this.getPluginData('scholar-inbox', 'seedMetadataCache', {})
  }

  saveScholarInboxSeedMetadata(
    paperId: string,
    meta: {
      scholarInboxId: string | null
      officialTitle: string
      officialAbstract: string
      authors: string[]
      arxivId: string | null
      updatedAt?: number
    }
  ): void {
    if (!paperId || !meta.officialTitle.trim()) return
    const map = this.getPluginData<
      Record<
        string,
        {
          scholarInboxId: string | null
          officialTitle: string
          officialAbstract: string
          authors: string[]
          arxivId: string | null
          updatedAt: number
        }
      >
    >('scholar-inbox', 'seedMetadataCache', {})
    map[paperId] = {
      scholarInboxId: meta.scholarInboxId ?? null,
      officialTitle: meta.officialTitle.trim(),
      officialAbstract: meta.officialAbstract.trim(),
      authors: Array.isArray(meta.authors) ? meta.authors : [],
      arxivId: meta.arxivId ?? null,
      updatedAt: meta.updatedAt ?? Date.now()
    }
    const entries = Object.entries(map)
    if (entries.length > 120) {
      entries.sort((a, b) => (b[1]?.updatedAt ?? 0) - (a[1]?.updatedAt ?? 0))
      const trimmed: typeof map = {}
      for (const [k, v] of entries.slice(0, 120)) {
        trimmed[k] = v
      }
      this.setPluginData('scholar-inbox', 'seedMetadataCache', trimmed)
      return
    }
    this.setPluginData('scholar-inbox', 'seedMetadataCache', map)
  }

  listPaperThreadSignals(
    paperIds: string[]
  ): Map<string, { threadCount: number; excerpts: string[] }> {
    const out = new Map<string, { threadCount: number; excerpts: string[] }>()
    if (paperIds.length === 0) return out
    const placeholders = paperIds.map(() => '?').join(',')
    const rows = this.queryAll<{
      paper_id: string
      title: string
      selected_text: string
    }>(
      `SELECT paper_id, title, selected_text FROM threads WHERE paper_id IN (${placeholders}) ORDER BY updated_at DESC`,
      paperIds
    )
    for (const row of rows) {
      let bucket = out.get(row.paper_id)
      if (!bucket) {
        bucket = { threadCount: 0, excerpts: [] }
        out.set(row.paper_id, bucket)
      }
      bucket.threadCount += 1
      if (bucket.excerpts.length < 12) {
        const snippet = [row.title, row.selected_text]
          .map((s) => (typeof s === 'string' ? s.trim() : ''))
          .filter(Boolean)
          .join(' ')
          .slice(0, 360)
        if (snippet) bucket.excerpts.push(snippet)
      }
    }
    return out
  }

  // ---- Storage Cleanup Helpers ----

  listAllPaperIds(): Set<string> {
    const rows = this.queryAll<{ id: string }>('SELECT id FROM papers')
    return new Set(rows.map((r) => r.id))
  }

  listReferencedImagePaths(): Set<string> {
    const refs = new Set<string>()
    const threadRows = this.queryAll<{ paper_id: string; image_path: string | null }>(
      'SELECT paper_id, image_path FROM threads WHERE image_path IS NOT NULL AND image_path != ""'
    )
    const attachRows = this.queryAll<{ paper_id: string; image_path: string | null }>(
      'SELECT paper_id, image_path FROM thread_attachments WHERE image_path IS NOT NULL AND image_path != ""'
    )
    for (const row of [...threadRows, ...attachRows]) {
      const raw = row.image_path?.trim()
      if (!raw) continue
      const normalized = raw.replace(/\\/g, '/')
      refs.add(normalized)
      refs.add(`${row.paper_id}/${normalized.replace(/^\/+/, '')}`)
      const baseName = normalized.split('/').pop()
      if (baseName) {
        refs.add(`${row.paper_id}/snips/${baseName}`)
      }
    }
    return refs
  }

  getDatabaseReclaimableBytes(): number {
    const freeRow = this.queryOne<{ freelist_count?: number }>('PRAGMA freelist_count')
    const pageRow = this.queryOne<{ page_size?: number }>('PRAGMA page_size')
    const freelistCount = Number(freeRow?.freelist_count ?? 0)
    const pageSize = Number(pageRow?.page_size ?? 4096)
    if (!Number.isFinite(freelistCount) || freelistCount <= 0) return 0
    return freelistCount * (Number.isFinite(pageSize) && pageSize > 0 ? pageSize : 4096)
  }

  vacuumDatabase(): { beforeBytes: number; afterBytes: number; freedBytes: number } {
    const beforeBytes = fs.existsSync(this.dbPath) ? fs.statSync(this.dbPath).size : 0
    this.db.run('VACUUM;')
    this.persist()
    const afterBytes = fs.existsSync(this.dbPath) ? fs.statSync(this.dbPath).size : 0
    return {
      beforeBytes,
      afterBytes,
      freedBytes: Math.max(0, beforeBytes - afterBytes)
    }
  }

  // ---- Compact LRU + TTL Cache for Related Papers & Discovery Translations ----

  getCachedRelatedPapers(paperId: string): {
    matchedWorkTitle: string | null
    citedBy: DiscoveryPaperItem[]
    related: DiscoveryPaperItem[]
    references: DiscoveryPaperItem[]
    warnings: string[]
    updatedAt: number
  } | null {
    if (!paperId) return null
    const map = this.readCompactRelatedCacheMap()
    const hit = map[paperId]
    if (!hit) return null
    const now = Date.now()
    if (now - hit.updatedAt > RELATED_CACHE_TTL_MS) {
      delete map[paperId]
      this.writeCompactRelatedCacheMap(map)
      return null
    }
    return hit
  }

  saveCachedRelatedPapers(
    paperId: string,
    payload: {
      matchedWorkTitle: string | null
      citedBy: DiscoveryPaperItem[]
      related: DiscoveryPaperItem[]
      references: DiscoveryPaperItem[]
      warnings: string[]
    }
  ): void {
    if (!paperId) return
    const now = Date.now()
    const map = this.readCompactRelatedCacheMap()

    // Evict expired entries
    for (const [k, v] of Object.entries(map)) {
      if (!v || now - v.updatedAt > RELATED_CACHE_TTL_MS) {
        delete map[k]
      }
    }

    const compactList = (items: DiscoveryPaperItem[]): DiscoveryPaperItem[] =>
      items.slice(0, 10).map((it) => ({
        ...it,
        authors: it.authors.slice(0, 6),
        abstract: (it.abstract || '').slice(0, 450),
        existingPaperId: null
      }))

    map[paperId] = {
      matchedWorkTitle: payload.matchedWorkTitle ? payload.matchedWorkTitle.slice(0, 260) : null,
      citedBy: compactList(payload.citedBy),
      related: compactList(payload.related),
      references: compactList(payload.references),
      warnings: payload.warnings.slice(0, 3),
      updatedAt: now
    }

    // Enforce strict LRU cap (max 20 papers -> ~80-150 KB max)
    const entries = Object.entries(map).sort((a, b) => b[1].updatedAt - a[1].updatedAt)
    const trimmed: Record<string, CachedRelatedPapersRecord> = {}
    for (const [k, v] of entries.slice(0, RELATED_CACHE_MAX_PAPERS)) {
      trimmed[k] = v
    }
    this.writeCompactRelatedCacheMap(trimmed)
  }

  getCachedDiscoveryTranslations(keys: string[]): Record<string, DiscoveryTranslationEntry> {
    if (!Array.isArray(keys) || keys.length === 0) return {}
    const map = this.readCompactTranslationCacheMap()
    const now = Date.now()
    const out: Record<string, DiscoveryTranslationEntry> = {}
    let dirty = false
    for (const rawKey of keys) {
      const key = rawKey.trim()
      if (!key) continue
      const hit = map[key]
      if (!hit) continue
      if (now - hit.updatedAt > TRANSLATION_CACHE_TTL_MS) {
        delete map[key]
        dirty = true
        continue
      }
      out[key] = {
        key,
        titleZh: hit.titleZh,
        abstractZh: hit.abstractZh
      }
    }
    if (dirty) {
      this.writeCompactTranslationCacheMap(map)
    }
    return out
  }

  upsertCachedDiscoveryTranslations(entries: DiscoveryTranslationEntry[]): void {
    if (!Array.isArray(entries) || entries.length === 0) return
    const now = Date.now()
    const map = this.readCompactTranslationCacheMap()

    for (const [k, v] of Object.entries(map)) {
      if (!v || now - v.updatedAt > TRANSLATION_CACHE_TTL_MS) {
        delete map[k]
      }
    }

    for (const entry of entries) {
      const key = entry.key?.trim()
      if (!key) continue
      const titleZh = (entry.titleZh || '').trim().slice(0, 260)
      const abstractZh = (entry.abstractZh || '').trim().slice(0, 500)
      if (!titleZh && !abstractZh) continue
      map[key] = { titleZh, abstractZh, updatedAt: now }
    }

    // Enforce strict LRU cap (max 150 shared entries -> ~60-110 KB max)
    const sorted = Object.entries(map).sort((a, b) => b[1].updatedAt - a[1].updatedAt)
    const trimmed: Record<string, CachedTranslationRecord> = {}
    for (const [k, v] of sorted.slice(0, TRANSLATION_CACHE_MAX_ENTRIES)) {
      trimmed[k] = v
    }
    this.writeCompactTranslationCacheMap(trimmed)
  }

  getDiscoveryCacheStats(): {
    relatedCount: number
    translationCount: number
    totalBytes: number
  } {
    const relRow = this.queryOne<{ value: string }>(
      'SELECT value FROM app_settings WHERE key = ?',
      [RELATED_CACHE_SETTING_KEY]
    )
    const trRow = this.queryOne<{ value: string }>(
      'SELECT value FROM app_settings WHERE key = ?',
      [TRANSLATION_CACHE_SETTING_KEY]
    )
    const relRaw = relRow?.value ?? ''
    const trRaw = trRow?.value ?? ''
    const relObj = relRaw ? safeJsonParse<Record<string, unknown>>(relRaw, {}) : {}
    const trObj = trRaw ? safeJsonParse<Record<string, unknown>>(trRaw, {}) : {}
    return {
      relatedCount: Object.keys(relObj).length,
      translationCount: Object.keys(trObj).length,
      totalBytes: Buffer.byteLength(relRaw, 'utf8') + Buffer.byteLength(trRaw, 'utf8')
    }
  }

  clearDiscoveryCaches(): number {
    const stats = this.getDiscoveryCacheStats()
    this.db.run('DELETE FROM app_settings WHERE key IN (?, ?)', [
      RELATED_CACHE_SETTING_KEY,
      TRANSLATION_CACHE_SETTING_KEY
    ])
    this.persist()
    return stats.totalBytes
  }

  private readCompactRelatedCacheMap(): Record<string, CachedRelatedPapersRecord> {
    const row = this.queryOne<{ value: string }>(
      'SELECT value FROM app_settings WHERE key = ?',
      [RELATED_CACHE_SETTING_KEY]
    )
    return row ? safeJsonParse<Record<string, CachedRelatedPapersRecord>>(row.value, {}) : {}
  }

  private writeCompactRelatedCacheMap(map: Record<string, CachedRelatedPapersRecord>): void {
    this.db.run(
      `INSERT INTO app_settings (key, value) VALUES (?, ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
      [RELATED_CACHE_SETTING_KEY, JSON.stringify(map)]
    )
    this.persist()
  }

  private readCompactTranslationCacheMap(): Record<string, CachedTranslationRecord> {
    const row = this.queryOne<{ value: string }>(
      'SELECT value FROM app_settings WHERE key = ?',
      [TRANSLATION_CACHE_SETTING_KEY]
    )
    return row ? safeJsonParse<Record<string, CachedTranslationRecord>>(row.value, {}) : {}
  }

  private writeCompactTranslationCacheMap(map: Record<string, CachedTranslationRecord>): void {
    this.db.run(
      `INSERT INTO app_settings (key, value) VALUES (?, ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
      [TRANSLATION_CACHE_SETTING_KEY, JSON.stringify(map)]
    )
    this.persist()
  }
}

interface CachedRelatedPapersRecord {
  matchedWorkTitle: string | null
  citedBy: DiscoveryPaperItem[]
  related: DiscoveryPaperItem[]
  references: DiscoveryPaperItem[]
  warnings: string[]
  updatedAt: number
}

interface CachedTranslationRecord {
  titleZh: string
  abstractZh: string
  updatedAt: number
}

const RELATED_CACHE_SETTING_KEY = 'cache:related-papers'
const TRANSLATION_CACHE_SETTING_KEY = 'cache:discovery-translations'
const RELATED_CACHE_MAX_PAPERS = 20
const RELATED_CACHE_TTL_MS = 14 * 24 * 60 * 60 * 1000
const TRANSLATION_CACHE_MAX_ENTRIES = 150
const TRANSLATION_CACHE_TTL_MS = 30 * 24 * 60 * 60 * 1000

const VALID_SETTINGS_TABS = new Set<SettingsTabId>([
  'general',
  'models',
  'persona',
  'shortcuts',
  'plugins'
])

function normalizeSettingsTab(raw?: string): SettingsTabId {
  if (raw && VALID_SETTINGS_TABS.has(raw as SettingsTabId)) {
    return raw as SettingsTabId
  }
  return 'models'
}

export function normalizePaperTitleKey(title: string): string {
  return title
    .trim()
    .replace(/\.pdf$/i, '')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase()
}

export function disambiguatePaperTitle(
  title: string,
  occupiedTitleKeys: ReadonlySet<string>
): string {
  const trimmed = title.trim()
  const hasPdfExt = /\.pdf$/i.test(trimmed)
  const base = hasPdfExt ? trimmed.slice(0, -4).trimEnd() : trimmed
  const ext = hasPdfExt ? trimmed.slice(-4) : ''

  let suffix = 1
  while (suffix < 10000) {
    const candidate = `${base} (${suffix})${ext}`
    if (!occupiedTitleKeys.has(normalizePaperTitleKey(candidate))) {
      return candidate
    }
    suffix++
  }
  return `${base} (${Date.now()})${ext}`
}
