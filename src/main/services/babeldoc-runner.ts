import { spawn, type ChildProcess } from 'child_process'
import fs from 'fs'
import os from 'os'
import path from 'path'
import { v4 as uuidv4 } from 'uuid'
import type {
  BabelDocCheckResult,
  BabelDocEnqueueResult,
  BabelDocPluginConfig,
  BabelDocProgressEvent,
  DiscoveryPaperItem,
  PaperRecord
} from '@shared/types'
import type { PaperLensDatabase } from '../db/database'
import {
  computeFileSha256Async,
  computePdfHash,
  normalizeSourceId,
  type PaperImporter
} from './paper-importer'
import { downloadRemotePdfToPath } from './pdf-export'

export interface ResolvedBabelDocRuntime {
  runtimeDir: string
  pythonPath: string
  cacheHomeDir: string
}

function checkDirForRuntime(dirPath: string): ResolvedBabelDocRuntime | null {
  if (!dirPath || !fs.existsSync(dirPath)) return null
  const pythonPath = path.join(dirPath, 'py310', 'python.exe')
  if (!fs.existsSync(pythonPath)) return null
  const runtimeSub = path.join(dirPath, 'runtime')
  return {
    runtimeDir: dirPath,
    pythonPath,
    cacheHomeDir: fs.existsSync(runtimeSub) ? runtimeSub : dirPath
  }
}

/**
 * Resolves a usable portable BabelDOC Python runtime directory.
 * Prefers configured directory (e.g., <installDir>/../BabelDOC), falls back to sibling/default BabelDOC path
 * or previously unpacked portable directories if configured path points to BabelDOC.exe.
 */
export function resolveBabelDocRuntime(configuredPath?: string): ResolvedBabelDocRuntime | null {
  const candidates: string[] = []
  const trimmed = (configuredPath ?? '').trim()

  if (trimmed) {
    if (fs.existsSync(trimmed)) {
      try {
        const stat = fs.statSync(trimmed)
        if (stat.isDirectory()) {
          candidates.push(trimmed)
        } else {
          candidates.push(path.dirname(trimmed))
        }
      } catch {
        // Ignore stat error
      }
    } else if (!trimmed.toLowerCase().endsWith('.exe')) {
      candidates.push(trimmed)
    }
  }

  const exeDir = path.dirname(process.execPath)
  candidates.push(path.join(exeDir, 'BabelDOC'))
  candidates.push(path.join(path.dirname(exeDir), 'BabelDOC'))
  if (fs.existsSync('D:\\software\\BabelDOC')) {
    candidates.push('D:\\software\\BabelDOC')
  }

  const localAppData = process.env.LOCALAPPDATA
  if (localAppData) {
    const singleRoot = path.join(localAppData, 'BabelDOC-Single')
    if (fs.existsSync(singleRoot)) {
      try {
        for (const ent of fs.readdirSync(singleRoot, { withFileTypes: true })) {
          if (ent.isDirectory()) {
            candidates.push(path.join(singleRoot, ent.name))
          }
        }
      } catch {
        // Ignore
      }
    }
  }

  const seen = new Set<string>()
  for (const dir of candidates) {
    const key = dir.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    const found = checkDirForRuntime(dir)
    if (found) return found
  }
  return null
}

/**
 * Checks whether the configured BabelDOC runtime can execute `python -m babeldoc.main --version`.
 */
export async function checkBabelDocRuntime(configuredPath?: string): Promise<BabelDocCheckResult> {
  const resolved = resolveBabelDocRuntime(configuredPath)
  if (!resolved) {
    return {
      available: false,
      error: '未找到可用的 BabelDOC 运行时（请填写包含 py310\\python.exe 的便携版 BabelDOC 目录）'
    }
  }

  return new Promise((resolve) => {
    const child = spawn(resolved.pythonPath, ['-m', 'babeldoc.main', '--version'], {
      cwd: resolved.runtimeDir,
      windowsHide: true,
      env: buildRuntimeEnv(resolved)
    })

    let stdout = ''
    let stderr = ''
    const timer = setTimeout(() => {
      try {
        child.kill()
      } catch {
        // Ignore
      }
      resolve({
        available: false,
        pythonPath: resolved.pythonPath,
        runtimeDir: resolved.runtimeDir,
        error: '检测 BabelDOC 超时'
      })
    }, 15000)

    child.stdout?.on('data', (d) => {
      stdout += String(d)
    })
    child.stderr?.on('data', (d) => {
      stderr += String(d)
    })
    child.on('error', (err) => {
      clearTimeout(timer)
      resolve({
        available: false,
        pythonPath: resolved.pythonPath,
        runtimeDir: resolved.runtimeDir,
        error: err.message
      })
    })
    child.on('close', (code) => {
      clearTimeout(timer)
      const combined = `${stdout} ${stderr}`.trim()
      if (code === 0) {
        const verMatch = combined.match(/(\d+\.\d+\.\d+)/)
        resolve({
          available: true,
          pythonPath: resolved.pythonPath,
          runtimeDir: resolved.runtimeDir,
          version: verMatch ? verMatch[1] : combined || 'ok'
        })
      } else {
        resolve({
          available: false,
          pythonPath: resolved.pythonPath,
          runtimeDir: resolved.runtimeDir,
          error: combined.slice(0, 240) || `退出码 ${code}`
        })
      }
    })
  })
}

export function readLocalBabelDocDefaults(): Partial<BabelDocPluginConfig> {
  const appData = process.env.APPDATA
  if (!appData) return {}
  const settingsFile = path.join(appData, 'BabelDOC-PDF-Translator', 'wpf_settings.json')
  if (!fs.existsSync(settingsFile)) return {}
  try {
    const raw = fs.readFileSync(settingsFile, 'utf8').replace(/^\uFEFF/, '')
    const parsed = JSON.parse(raw) as Record<string, unknown>
    const out: Partial<BabelDocPluginConfig> = {}
    if (typeof parsed.api_key_user_saved_v2 === 'string' && parsed.api_key_user_saved_v2.trim()) {
      out.apiKey = parsed.api_key_user_saved_v2.trim()
    }
    if (typeof parsed.model === 'string' && parsed.model.trim()) {
      out.model = parsed.model.trim()
    }
    if (typeof parsed.source === 'string' && parsed.source.trim()) {
      out.langIn = parsed.source.trim().toLowerCase()
    }
    if (typeof parsed.target === 'string' && parsed.target.trim()) {
      out.langOut = parsed.target.trim()
    }
    if (typeof parsed.prompt === 'string') {
      out.customSystemPrompt = parsed.prompt.trim()
    }
    if (typeof parsed.rich === 'boolean') {
      out.disableRichText = !parsed.rich
    }
    if (typeof parsed.auto_glossary === 'boolean') {
      out.autoExtractGlossary = parsed.auto_glossary
    }
    return out
  } catch {
    return {}
  }
}

export function buildBabelDocCliArgs(params: {
  inputPdfPath: string
  outputDir: string
  workingDir: string
  config: BabelDocPluginConfig
}): string[] {
  const { inputPdfPath, outputDir, workingDir, config } = params
  const args = [
    '-m',
    'babeldoc.main',
    '--files',
    inputPdfPath,
    '--output',
    outputDir,
    '--working-dir',
    workingDir,
    '--no-dual',
    '--no-watermark',
    '--min-text-length',
    '5',
    '--lang-in',
    config.langIn || 'en',
    '--lang-out',
    config.langOut || 'zh-CN',
    '--openai',
    '--openai-base-url',
    config.baseUrl.trim(),
    '--openai-model',
    config.model.trim(),
    '--openai-api-key',
    config.apiKey.trim(),
    '--qps',
    String(Math.max(1, Math.min(20, Math.round(config.qps || 4))))
  ]

  if (config.disableRichText) {
    args.push('--disable-rich-text-translate')
  }
  if (!config.autoExtractGlossary) {
    args.push('--no-auto-extract-glossary')
  }
  if (config.customSystemPrompt.trim()) {
    args.push('--custom-system-prompt', config.customSystemPrompt.trim())
  }
  return args
}

function buildRuntimeEnv(resolved: ResolvedBabelDocRuntime): NodeJS.ProcessEnv {
  return {
    ...process.env,
    PYTHONIOENCODING: 'utf-8',
    PYTHONUTF8: '1',
    HOME: resolved.cacheHomeDir,
    USERPROFILE: resolved.cacheHomeDir,
    XDG_CACHE_HOME: path.join(resolved.cacheHomeDir, '.cache')
  }
}

/**
 * Picks the pure Chinese mono PDF produced by BabelDOC inside `outputDir`,
 * ignoring dual-language artifacts and validating the `%PDF` header.
 */
export function pickTranslatedChinesePdf(outputDir: string): string | null {
  if (!fs.existsSync(outputDir)) return null
  const pdfFiles = fs
    .readdirSync(outputDir, { withFileTypes: true })
    .filter((d) => d.isFile() && d.name.toLowerCase().endsWith('.pdf'))
    .map((d) => path.join(outputDir, d.name))

  const prioritized = [
    ...pdfFiles.filter((f) => /\.mono\.pdf$/i.test(f)),
    ...pdfFiles.filter((f) => !/\.dual\.pdf$/i.test(f) && !/\.mono\.pdf$/i.test(f)),
    ...pdfFiles.filter((f) => /\.dual\.pdf$/i.test(f))
  ]

  for (const candidate of prioritized) {
    try {
      const stat = fs.statSync(candidate)
      if (stat.size < 1024) continue
      const fd = fs.openSync(candidate, 'r')
      const head = Buffer.alloc(5)
      fs.readSync(fd, head, 0, 5, 0)
      fs.closeSync(fd)
      if (head.toString('ascii').startsWith('%PDF')) {
        return candidate
      }
    } catch {
      // Try next file
    }
  }
  return null
}

function parsePercentFromLogLine(line: string): number | undefined {
  const m = line.match(/\b(\d{1,3})\s*%/)
  if (!m) return undefined
  const val = Number.parseInt(m[1], 10)
  if (!Number.isFinite(val) || val < 0 || val > 100) return undefined
  return val
}

export function sortLocalFilesNaturally(filePaths: string[]): string[] {
  return [...filePaths].sort((a, b) =>
    path.basename(a).localeCompare(path.basename(b), undefined, {
      numeric: true,
      sensitivity: 'base'
    })
  )
}

interface QueuedBabelDocJob {
  jobId: string
  kind: 'local' | 'discovery'
  title: string
  projectId: string | null
  folderId: string | null
  localFilePath?: string
  englishSourceHash?: string
  discoveryItem?: DiscoveryPaperItem
}

/**
 * Serial background translation queue for un-imported English papers.
 * Keeps all temporary files under `<dataRoot>/tmp-babeldoc/` (zero C-drive usage)
 * and removes all English/temporary artifacts immediately after importing the pure Chinese PDF.
 */
export class BabelDocTranslationQueue {
  private readonly db: PaperLensDatabase
  private readonly importer: PaperImporter
  private readonly tmpRoot: string
  private readonly onProgress: (event: BabelDocProgressEvent) => void

  private queue: QueuedBabelDocJob[] = []
  private running = false
  private activeChild: ChildProcess | null = null
  private canceledCurrent = false
  private batchTotal = 0
  private batchCompleted = 0

  constructor(params: {
    db: PaperLensDatabase
    importer: PaperImporter
    dataRoot: string
    onProgress: (event: BabelDocProgressEvent) => void
  }) {
    this.db = params.db
    this.importer = params.importer
    this.tmpRoot = path.join(params.dataRoot, 'tmp-babeldoc')
    this.onProgress = params.onProgress
  }

  private assertPluginReady(): { config: BabelDocPluginConfig; runtime: ResolvedBabelDocRuntime } {
    if (!this.db.getAppSettings().enabledExtensions['babeldoc-translate']) {
      throw new Error('请先在「全局设置 → 插件」中启用 BabelDOC 英文文献翻译插件')
    }
    const config = this.db.getBabelDocConfig()
    if (!config.baseUrl.trim() || !config.model.trim() || !config.apiKey.trim()) {
      throw new Error('请先在「全局设置 → 插件 → BabelDOC 英文文献翻译」中完整填写专用 Base URL、模型名与 API Key')
    }
    const runtime = resolveBabelDocRuntime(config.executablePath)
    if (!runtime) {
      throw new Error('未找到可用的 BabelDOC 运行时，请在插件设置中检查路径并点击「检测环境」')
    }
    return { config, runtime }
  }

  enqueueLocalFiles(
    filePaths: string[],
    projectId: string | null = null,
    folderId: string | null = null
  ): BabelDocEnqueueResult {
    this.assertPluginReady()

    const location = this.db.normalizePaperLocation(projectId, folderId)
    const skippedDuplicates: BabelDocEnqueueResult['skippedDuplicates'] = []
    let queuedCount = 0

    for (const filePath of sortLocalFilesNaturally(filePaths)) {
      if (!filePath || !fs.existsSync(filePath)) continue
      const title = path.basename(filePath, path.extname(filePath))
      const bytes = fs.readFileSync(filePath)
      const sourceHash = computePdfHash(bytes)
      const existing =
        this.db.findPaperByContentHash(sourceHash, location) ??
        this.db.findPaperByTranslatedSourceHash(sourceHash, location) ??
        this.db.findPaperByTitle(title, location)
      if (existing) {
        skippedDuplicates.push({ title: existing.title, existingPaperId: existing.id })
        continue
      }

      this.queue.push({
        jobId: uuidv4(),
        kind: 'local',
        title,
        projectId: location.projectId,
        folderId: location.folderId,
        localFilePath: filePath,
        englishSourceHash: sourceHash
      })
      queuedCount++
    }

    if (queuedCount > 0) {
      this.batchTotal += queuedCount
      void this.drain()
    }
    return { queuedCount, skippedDuplicates }
  }

  enqueueDiscoveryItem(
    item: DiscoveryPaperItem,
    projectId: string | null = null,
    folderId: string | null = null
  ): BabelDocEnqueueResult {
    this.assertPluginReady()

    if (!item.pdfUrl && !item.arxivId) {
      throw new Error('该文献暂无可直接下载的开放 PDF，无法自动翻译入库')
    }

    // Pre-check duplicates within target folder by arXiv ID, DOI, or title before burning any translation tokens
    const location = this.db.normalizePaperLocation(projectId, folderId)
    const existingByArxiv = item.arxivId
      ? this.db.findPaperBySource('arxiv', normalizeSourceId('arxiv', item.arxivId), location)
      : null
    const existingByDoi =
      !existingByArxiv && item.doi
        ? this.db.findPaperBySource('doi', normalizeSourceId('doi', item.doi), location)
        : null
    const existingByTitle =
      !existingByArxiv && !existingByDoi ? this.db.findPaperByTitle(item.title, location) : null
    const existing = existingByArxiv ?? existingByDoi ?? existingByTitle
    if (existing) {
      return {
        queuedCount: 0,
        skippedDuplicates: [{ title: existing.title, existingPaperId: existing.id }]
      }
    }

    this.queue.push({
      jobId: uuidv4(),
      kind: 'discovery',
      title: item.title,
      projectId: location.projectId,
      folderId: location.folderId,
      discoveryItem: item
    })
    this.batchTotal += 1
    void this.drain()
    return { queuedCount: 1, skippedDuplicates: [] }
  }

  isBusy(): boolean {
    return this.running || this.queue.length > 0
  }

  cancelAll(): void {
    this.canceledCurrent = true
    this.queue = []
    if (this.activeChild) {
      try {
        this.activeChild.kill()
      } catch {
        // Ignore
      }
      this.activeChild = null
    }
  }

  private async drain(): Promise<void> {
    if (this.running) return
    this.running = true
    this.canceledCurrent = false

    try {
      while (this.queue.length > 0) {
        const job = this.queue.shift()!
        const queueIndex = this.batchCompleted + 1
        await this.executeJob(job, queueIndex)
        this.batchCompleted++
      }
    } finally {
      this.running = false
      this.batchTotal = 0
      this.batchCompleted = 0
      // Clean top-level temp dir if empty
      try {
        if (fs.existsSync(this.tmpRoot) && fs.readdirSync(this.tmpRoot).length === 0) {
          fs.rmSync(this.tmpRoot, { recursive: true, force: true })
        }
      } catch {
        // Ignore cleanup failure
      }
    }
  }

  private async executeJob(job: QueuedBabelDocJob, queueIndex: number): Promise<void> {
    const jobDir = path.join(this.tmpRoot, job.jobId)
    const outputDir = path.join(jobDir, 'out')
    const workDir = path.join(jobDir, 'work')
    fs.mkdirSync(outputDir, { recursive: true })
    fs.mkdirSync(workDir, { recursive: true })

    const emit = (
      stage: BabelDocProgressEvent['stage'],
      message: string,
      percent?: number,
      paperId?: string
    ) => {
      const queueTotal = Math.max(queueIndex, this.batchTotal)
      this.onProgress({
        jobId: job.jobId,
        title: job.title,
        stage,
        message,
        percent,
        queueIndex,
        queueTotal,
        paperId
      })
    }

    try {
      const { config, runtime } = this.assertPluginReady()
      let inputPdfPath = job.localFilePath ?? ''
      let englishSourceHash = job.englishSourceHash ?? ''

      // 1. Download remote English PDF into temp dir if coming from Discovery / Related Papers
      if (job.kind === 'discovery' && job.discoveryItem) {
        emit('downloading', '正在下载英文原版 PDF...', 8)
        const downloadedEnglishPath = path.join(jobDir, 'english-source.pdf')
        await downloadRemotePdfToPath(job.discoveryItem, downloadedEnglishPath)
        if (this.canceledCurrent) {
          emit('canceled', '已取消翻译任务')
          return
        }
        englishSourceHash = await computeFileSha256Async(downloadedEnglishPath)
        const location = this.db.normalizePaperLocation(job.projectId, job.folderId)
        const dupAfterDownload =
          this.db.findPaperByContentHash(englishSourceHash, location) ??
          this.db.findPaperByTranslatedSourceHash(englishSourceHash, location)
        if (dupAfterDownload) {
          emit('done', `文献「${dupAfterDownload.title}」已在当前文件夹中，已跳过`, 100, dupAfterDownload.id)
          return
        }
        inputPdfPath = downloadedEnglishPath
      }

      if (!inputPdfPath || !fs.existsSync(inputPdfPath)) {
        throw new Error('找不到待翻译的英文 PDF 文件')
      }

      // 2. Run BabelDOC CLI headlessly (strictly --no-dual for pure Chinese PDF)
      emit('translating', '正在调用 BabelDOC 翻译全文为中文...', 18)
      const cliArgs = buildBabelDocCliArgs({
        inputPdfPath,
        outputDir,
        workingDir: workDir,
        config
      })

      let lastPctEmitAt = 0
      let lastPctValue = -1
      await this.runBabelDocProcess(runtime, cliArgs, (pct) => {
        const mapped = pct !== undefined ? Math.min(92, Math.max(18, Math.round(18 + pct * 0.74))) : undefined
        const now = Date.now()
        if (mapped !== undefined && mapped === lastPctValue && now - lastPctEmitAt < 1000) {
          return
        }
        if (now - lastPctEmitAt < 250) return
        lastPctEmitAt = now
        if (mapped !== undefined) lastPctValue = mapped
        emit('translating', '正在调用 BabelDOC 翻译全文为中文...', mapped)
      })

      if (this.canceledCurrent) {
        emit('canceled', '已取消翻译任务')
        return
      }

      // 3. Locate pure Chinese PDF and import into PaperLens asynchronously (never blocking foreground UI)
      emit('importing', '翻译完成，正在入库纯中文版并清理英文临时文件...', 95)
      const chinesePdfPath = pickTranslatedChinesePdf(outputDir)
      if (!chinesePdfPath) {
        throw new Error('BabelDOC 未生成有效的中文 PDF 输出，请检查专用 API 额度或模型配置')
      }

      let importedPaper: PaperRecord
      if (job.kind === 'discovery' && job.discoveryItem) {
        const item = job.discoveryItem
        const tags = ['中文译版']
        if (item.venue && item.venue !== 'arXiv') tags.push(item.venue)
        else if (item.arxivId) tags.push('arXiv')
        importedPaper = await this.importer.importLocalPdfAsync(chinesePdfPath, {
          projectId: job.projectId,
          folderId: job.folderId,
          title: item.title,
          authors: item.authors,
          abstract: item.abstract,
          sourceType: item.arxivId ? 'arxiv' : item.doi ? 'doi' : 'local',
          sourceId: item.arxivId ?? item.doi ?? null,
          tags
        })
      } else {
        importedPaper = await this.importer.importLocalPdfAsync(chinesePdfPath, {
          projectId: job.projectId,
          folderId: job.folderId,
          title: job.title,
          tags: ['中文译版']
        })
      }

      if (englishSourceHash) {
        this.db.recordTranslatedSourceHash(englishSourceHash, importedPaper.id)
      }

      emit('done', `已翻译并入库中文版「${importedPaper.title.slice(0, 32)}」`, 100, importedPaper.id)
    } catch (err) {
      if (this.canceledCurrent) {
        emit('canceled', '已取消翻译任务')
      } else {
        emit('error', err instanceof Error ? err.message : 'BabelDOC 翻译失败')
      }
    } finally {
      // Strictly remove temporary English PDF and BabelDOC working/output artifacts asynchronously
      try {
        if (fs.existsSync(jobDir)) {
          await fs.promises.rm(jobDir, { recursive: true, force: true })
        }
      } catch {
        // Ignore cleanup failure
      }
    }
  }

  private runBabelDocProcess(
    runtime: ResolvedBabelDocRuntime,
    args: string[],
    onPercent: (pct?: number) => void
  ): Promise<void> {
    return new Promise((resolve, reject) => {
      const child = spawn(runtime.pythonPath, args, {
        cwd: runtime.runtimeDir,
        windowsHide: true,
        env: buildRuntimeEnv(runtime)
      })
      this.activeChild = child

      // Lower background process CPU priority so foreground Electron PDF rendering stays 100% smooth
      if (typeof child.pid === 'number') {
        try {
          os.setPriority(child.pid, os.constants.priority.PRIORITY_BELOW_NORMAL)
        } catch {
          // Best-effort only
        }
      }

      let tailStderr = ''
      const handleChunk = (chunk: Buffer | string) => {
        const text = String(chunk)
        tailStderr = (tailStderr + text).slice(-1500)
        for (const line of text.split(/[\r\n]+/)) {
          const pct = parsePercentFromLogLine(line)
          if (pct !== undefined) onPercent(pct)
        }
      }

      child.stdout?.on('data', handleChunk)
      child.stderr?.on('data', handleChunk)
      child.on('error', (err) => {
        if (this.activeChild === child) this.activeChild = null
        reject(new Error(`启动 BabelDOC 失败：${err.message}`))
      })
      child.on('close', (code) => {
        if (this.activeChild === child) this.activeChild = null
        if (this.canceledCurrent) {
          resolve()
          return
        }
        if (code === 0) {
          resolve()
        } else {
          const cleanErr = tailStderr
            .split(/[\r\n]+/)
            .map((l) => l.trim())
            .filter(Boolean)
            .slice(-3)
            .join(' | ')
          reject(new Error(cleanErr || `BabelDOC 翻译异常退出 (${code})`))
        }
      })
    })
  }
}
