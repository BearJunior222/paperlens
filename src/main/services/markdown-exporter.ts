import fs from 'fs'
import path from 'path'
import { CONTENT_KIND_META, DEPTH_MODE_META, type ExportMarkdownResult } from '@shared/types'
import { normalizeMathDelimiters, stripTrailingFollowUpSection } from '@shared/markdown-utils'
import type { PaperLensDatabase } from '../db/database'
import { mindMapToMermaid } from './structure-analyzer'

export function sanitizeFileName(name: string): string {
  const cleaned = name
    .replace(/[<>:"/\\|?*\u0000-\u001f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 90)
  return cleaned || 'paper-notes'
}

export function exportPaperToObsidianMarkdown(params: {
  db: PaperLensDatabase
  paperId: string
  scope: 'all' | 'pinned'
  targetDirectory: string
  resolveSnipPath?: (imagePath: string | null, paperId: string) => string | null
}): ExportMarkdownResult {
  const { db, paperId, scope, targetDirectory, resolveSnipPath } = params
  const paper = db.getPaper(paperId)
  if (!paper) {
    throw new Error('找不到对应的文献记录')
  }

  const allThreads = db.listThreads(paperId)
  const threads = scope === 'pinned' ? allThreads.filter((t) => t.pinned) : allThreads

  fs.mkdirSync(targetDirectory, { recursive: true })
  const baseName = sanitizeFileName(paper.title)
  const mdFilePath = path.join(targetDirectory, `${baseName}.md`)
  const assetsFolderName = `${baseName}_assets`
  const assetsDir = path.join(targetDirectory, assetsFolderName)

  let copiedImages = 0
  const copySnipAsset = (srcPath: string | null, prefix: string): string | null => {
    const resolved = resolveSnipPath ? resolveSnipPath(srcPath, paperId) : srcPath
    if (!resolved || !fs.existsSync(resolved)) return null
    fs.mkdirSync(assetsDir, { recursive: true })
    copiedImages++
    const ext = path.extname(resolved) || '.png'
    const fileName = `${prefix}_${copiedImages}${ext}`
    fs.copyFileSync(resolved, path.join(assetsDir, fileName))
    return `${assetsFolderName}/${fileName}`
  }

  const lines: string[] = []

  // YAML Frontmatter (Obsidian-friendly)
  lines.push('---')
  lines.push(`title: "${paper.title.replace(/"/g, '\\"')}"`)
  if (paper.authors.length > 0) {
    lines.push('authors:')
    for (const author of paper.authors) {
      lines.push(`  - "${author.replace(/"/g, '\\"')}"`)
    }
  }
  lines.push(`source_type: ${paper.sourceType}`)
  if (paper.sourceId) {
    lines.push(`source_id: "${paper.sourceId}"`)
  }
  lines.push(`pages: ${paper.pageCount}`)
  lines.push(`exported_at: "${new Date().toISOString()}"`)
  lines.push('generated_by: "诡计之神熊二大人教你读论文 (PaperLens)"')
  lines.push('tags:')
  lines.push('  - paper-notes')
  lines.push('  - PaperLens')
  for (const tag of paper.tags) {
    lines.push(`  - "${tag.replace(/"/g, '\\"')}"`)
  }
  lines.push('---')
  lines.push('')
  lines.push(`# ${paper.title}`)
  lines.push('')

  if (paper.abstract.trim()) {
    lines.push('> [!abstract] 摘要')
    lines.push(`> ${paper.abstract.replace(/\n+/g, '\n> ')}`)
    lines.push('')
  }

  // Full-Paper Digest & Mind Map
  if (paper.digest) {
    lines.push('## 全文导读与核心要点')
    lines.push('')
    if (paper.digest.tldr) {
      lines.push(`> [!summary] 一句话总览`)
      lines.push(`> ${paper.digest.tldr.replace(/\n+/g, '\n> ')}`)
      lines.push('')
    }
    if (paper.digest.problem) {
      lines.push(`- **研究痛点**：${paper.digest.problem}`)
    }
    if (paper.digest.method) {
      lines.push(`- **核心方法**：${paper.digest.method}`)
    }
    if (paper.digest.problem || paper.digest.method) {
      lines.push('')
    }
    if (paper.digest.keyContributions.length > 0) {
      lines.push('### 核心要点摘抄')
      for (const item of paper.digest.keyContributions) {
        lines.push(`- ${item}`)
      }
      lines.push('')
    }
    if (paper.digest.experiments.length > 0) {
      lines.push('### 实验亮点')
      for (const item of paper.digest.experiments) {
        lines.push(`- ${item}`)
      }
      lines.push('')
    }
    if (paper.digest.limitations.length > 0) {
      lines.push('### 局限与边界')
      for (const item of paper.digest.limitations) {
        lines.push(`- ${item}`)
      }
      lines.push('')
    }
    if (paper.digest.mindMap) {
      lines.push('## 论文思维导图')
      lines.push('')
      lines.push('```mermaid')
      lines.push(mindMapToMermaid(paper.digest.mindMap))
      lines.push('```')
      lines.push('')
    }
  }

  // Section Summaries
  if (paper.sectionSummaries.length > 0) {
    lines.push('## 章节精读要点')
    lines.push('')
    for (const sec of paper.sectionSummaries) {
      const pageTag = sec.pageNumber ? ` *(p.${sec.pageNumber})*` : ''
      const heading = sec.level === 2 ? `#### ${sec.title}${pageTag}` : `### ${sec.title}${pageTag}`
      lines.push(heading)
      if (sec.summary) lines.push(sec.summary)
      for (const pt of sec.keyPoints) {
        lines.push(`- ${pt}`)
      }
      lines.push('')
    }
  }

  // Notation & Dimension Table
  if (paper.notations.length > 0) {
    lines.push('## 全篇符号与维度表')
    lines.push('')
    lines.push('| 符号 | 含义 | 维度/类型 | 首次页码 | 备注 |')
    lines.push('| --- | --- | --- | --- | --- |')
    for (const n of paper.notations) {
      const sym = n.symbol.includes('$') ? n.symbol : `$${n.symbol}$`
      const dim = n.dimension ? `\`${n.dimension}\`` : '-'
      const pg = n.firstPage ? `p.${n.firstPage}` : '-'
      const notes = (n.notes ?? '').replace(/\|/g, '\\|')
      lines.push(`| ${sym.replace(/\|/g, '\\|')} | ${n.meaning.replace(/\|/g, '\\|')} | ${dim} | ${pg} | ${notes} |`)
    }
    lines.push('')
  }

  // Breakdown Threads & Follow-ups
  lines.push(scope === 'pinned' ? '## 置顶技术拆解与追问' : '## 深度技术拆解与追问记录')
  lines.push('')

  if (threads.length === 0) {
    lines.push('*当前筛选范围内暂无拆解记录。*')
    lines.push('')
  } else {
    for (let i = 0; i < threads.length; i++) {
      const t = threads[i]
      const kindLabel = CONTENT_KIND_META[t.contentKind].label
      const depthLabel = DEPTH_MODE_META[t.depthMode].label
      const pinMark = t.pinned ? ' ★' : ''
      lines.push(`### ${i + 1}. [p.${t.pageNumber} · ${kindLabel}] ${t.title}${pinMark}`)
      lines.push(`*视角：${depthLabel}*`)
      lines.push('')

      if (t.selectionType === 'region' && t.imagePath) {
        const relImg = copySnipAsset(t.imagePath, `p${t.pageNumber}_snip`)
        if (relImg) {
          lines.push(`![第 ${t.pageNumber} 页框选](${encodeURI(relImg)})`)
          lines.push('')
        }
      }
      if (t.selectedText.trim()) {
        lines.push(`> ${t.selectedText.trim().replace(/\n+/g, '\n> ')}`)
        lines.push('')
      }

      // Cross-page Attachments: render unbound/initial ones at thread header, and bound ones inline on their user turn
      const attachments = db.listThreadAttachments(t.id)
      const messages = db.listThreadMessages(t.id)
      const userMessageIds = new Set(messages.filter((m) => m.role === 'user').map((m) => m.id))
      const attachmentsByMessageId = new Map<string, typeof attachments>()
      const headerAttachments: typeof attachments = []
      for (const att of attachments) {
        if (att.messageId && userMessageIds.has(att.messageId)) {
          const list = attachmentsByMessageId.get(att.messageId) ?? []
          list.push(att)
          attachmentsByMessageId.set(att.messageId, list)
        } else {
          headerAttachments.push(att)
        }
      }

      const renderAttachmentList = (items: typeof attachments) => {
        for (const att of items) {
          lines.push(`- **p.${att.pageNumber}** ${att.label}`)
          if (att.selectionType === 'region' && att.imagePath) {
            const relAtt = copySnipAsset(att.imagePath, `p${att.pageNumber}_ref`)
            if (relAtt) {
              lines.push('')
              lines.push(`  ![追加引用 p.${att.pageNumber}](${encodeURI(relAtt)})`)
            }
          }
          if (att.selectedText.trim()) {
            lines.push(`  > ${att.selectedText.trim()}`)
          }
        }
      }

      if (headerAttachments.length > 0) {
        lines.push('**跨页对照引用：**')
        lines.push('')
        renderAttachmentList(headerAttachments)
        lines.push('')
      }

      for (let mIdx = 0; mIdx < messages.length; mIdx++) {
        const msg = messages[mIdx]
        if (msg.role === 'user') {
          lines.push(`#### 追问`)
          const msgAttachments = attachmentsByMessageId.get(msg.id) ?? []
          if (msgAttachments.length > 0) {
            lines.push('**附带跨页引用：**')
            lines.push('')
            renderAttachmentList(msgAttachments)
            lines.push('')
          }
          if (msg.quotedExcerpt) {
            lines.push(`> 引用：「${msg.quotedExcerpt}」`)
            lines.push('')
          }
          lines.push(msg.content)
          lines.push('')
        } else {
          if (mIdx > 0) {
            lines.push('#### 解答')
          }
          lines.push(normalizeMathDelimiters(stripTrailingFollowUpSection(msg.content)))
          lines.push('')
        }
      }

      lines.push('---')
      lines.push('')
    }
  }

  lines.push('*本文献伴读笔记由熊二大人生成，熊二大人千古！*')
  lines.push('')

  fs.writeFileSync(mdFilePath, lines.join('\n'), 'utf8')

  return {
    filePath: mdFilePath,
    exportedThreads: threads.length,
    copiedImages
  }
}
