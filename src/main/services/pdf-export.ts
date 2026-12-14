import fs from 'fs'
import path from 'path'
import type { DiscoveryPaperItem } from '@shared/types'
import type { PaperLensDatabase } from '../db/database'
import type { PaperImporter } from './paper-importer'

const INVALID_FILENAME_RE = /[<>:"/\\|?*\u0000-\u001f]+/g

/**
 * Sanitizes a paper title into a safe cross-platform PDF filename ending with `.pdf`.
 */
export function sanitizePdfFileName(title: string, fallback = 'paper'): string {
  const withoutExt = (title || '').trim().replace(/\.pdf$/i, '')
  const cleaned = withoutExt
    .replace(INVALID_FILENAME_RE, ' ')
    .replace(/\s+/g, ' ')
    .replace(/^[.\s]+|[.\s]+$/g, '')
    .slice(0, 120)
    .trim()
  const base = cleaned || fallback
  return `${base}.pdf`
}

/**
 * Resolves a non-colliding file path inside `dirPath` by appending ` (1)`, ` (2)` etc. if needed.
 */
export function resolveUniqueTargetPath(dirPath: string, fileName: string): string {
  const safeName = sanitizePdfFileName(fileName)
  const ext = path.extname(safeName) || '.pdf'
  const stem = safeName.slice(0, safeName.length - ext.length)

  let candidate = path.join(dirPath, safeName)
  let counter = 1
  while (fs.existsSync(candidate)) {
    candidate = path.join(dirPath, `${stem} (${counter})${ext}`)
    counter++
  }
  return candidate
}

/**
 * Copies a local library paper's PDF to a user-selected file path.
 */
export function copyLocalPaperPdfToPath(
  importer: PaperImporter,
  db: PaperLensDatabase,
  paperId: string,
  destFilePath: string
): string {
  const paper = db.getPaper(paperId)
  const sourcePath = paper ? importer.resolvePaperPdfPath(paper.id, paper.filePath) : null
  if (!paper || !sourcePath) {
    throw new Error('找不到该文献对应的本地 PDF 文件')
  }
  fs.mkdirSync(path.dirname(destFilePath), { recursive: true })
  fs.copyFileSync(sourcePath, destFilePath)
  return destFilePath
}

/**
 * Batch-copies multiple local library papers' PDFs into a user-selected local directory
 * without overwriting existing files.
 */
export function copyLocalPapersPdfToDir(
  importer: PaperImporter,
  db: PaperLensDatabase,
  paperIds: string[],
  destDirPath: string
): { savedFiles: string[]; missingCount: number } {
  const uniqueIds = Array.from(new Set(paperIds.filter(Boolean)))
  fs.mkdirSync(destDirPath, { recursive: true })

  const savedFiles: string[] = []
  let missingCount = 0

  for (const pid of uniqueIds) {
    const paper = db.getPaper(pid)
    const sourcePath = paper ? importer.resolvePaperPdfPath(paper.id, paper.filePath) : null
    if (!paper || !sourcePath) {
      missingCount++
      continue
    }
    const targetPath = resolveUniqueTargetPath(destDirPath, sanitizePdfFileName(paper.title, pid))
    fs.copyFileSync(sourcePath, targetPath)
    savedFiles.push(targetPath)
  }

  return { savedFiles, missingCount }
}

/**
 * Downloads a remote open-access / arXiv PDF directly to a user-selected local path,
 * verifying the `%PDF` header before writing.
 */
export async function downloadRemotePdfToPath(
  item: Pick<DiscoveryPaperItem, 'title' | 'pdfUrl' | 'arxivId'>,
  destFilePath: string
): Promise<string> {
  const candidateUrls: string[] = []
  if (item.pdfUrl) candidateUrls.push(item.pdfUrl)
  if (item.arxivId) {
    const arxivPdf = `https://arxiv.org/pdf/${encodeURIComponent(item.arxivId)}.pdf`
    if (!candidateUrls.includes(arxivPdf)) {
      candidateUrls.push(arxivPdf)
    }
  }
  if (candidateUrls.length === 0) {
    throw new Error('该文献暂无可直接下载的开放 PDF 链接')
  }

  let lastError = '无法下载该文献的 PDF 文件'
  for (const url of candidateUrls) {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), 25000)
    try {
      const res = await fetch(url, {
        headers: { 'User-Agent': 'PaperLens/0.2 (Academic Companion)' },
        signal: controller.signal
      })
      if (!res.ok) {
        lastError = `PDF 下载失败 (${res.status})`
        continue
      }
      const bytes = Buffer.from(await res.arrayBuffer())
      if (bytes.length < 1024 || !bytes.subarray(0, 5).toString('ascii').startsWith('%PDF')) {
        lastError = '目标链接返回的不是有效的 PDF 文件'
        continue
      }
      fs.mkdirSync(path.dirname(destFilePath), { recursive: true })
      fs.writeFileSync(destFilePath, bytes)
      return destFilePath
    } catch (err) {
      lastError = err instanceof Error ? err.message : 'PDF 下载失败'
    } finally {
      clearTimeout(timer)
    }
  }

  throw new Error(lastError)
}
