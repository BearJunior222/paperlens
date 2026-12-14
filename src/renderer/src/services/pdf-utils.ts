import * as pdfjsLib from 'pdfjs-dist'
import type { PDFDocumentProxy } from 'pdfjs-dist'
import pdfWorkerUrl from 'pdfjs-dist/build/pdf.worker.min.mjs?url'
import type { NormalizedRect, OutlineNode, PaperPageBlock } from '@shared/types'
import { guessContentKind } from '@shared/content-kind'
export { guessContentKind }
import {
  mergeLineRects,
  sortPageTextItemsReadingOrder,
  type RawTextItem
} from '@shared/pdf-layout'

pdfjsLib.GlobalWorkerOptions.workerSrc = pdfWorkerUrl

export { pdfjsLib }

export function clampNormalizedRect(rect: NormalizedRect): NormalizedRect {
  const x = Math.max(0, Math.min(1, rect.x))
  const y = Math.max(0, Math.min(1, rect.y))
  const w = Math.max(0, Math.min(1 - x, rect.w))
  const h = Math.max(0, Math.min(1 - y, rect.h))
  return {
    x: Number(x.toFixed(5)),
    y: Number(y.toFixed(5)),
    w: Number(w.toFixed(5)),
    h: Number(h.toFixed(5))
  }
}

export function clientRectsToNormalized(
  rects: Array<{ left: number; top: number; width: number; height: number }>,
  container: { left: number; top: number; width: number; height: number }
): NormalizedRect[] {
  if (container.width <= 0 || container.height <= 0) return []
  const normalized = rects
    .filter((r) => r.width >= 2 && r.height >= 2)
    .map((r) =>
      clampNormalizedRect({
        x: (r.left - container.left) / container.width,
        y: (r.top - container.top) / container.height,
        w: r.width / container.width,
        h: r.height / container.height
      })
    )
    .filter((r) => r.w > 0.002 && r.h > 0.002)

  return mergeLineRects(normalized)
}

export async function extractPdfIndex(pdfDoc: PDFDocumentProxy): Promise<{
  pageCount: number
  outline: OutlineNode[]
  pages: Array<{ pageNumber: number; rawText: string; blocks: PaperPageBlock[] }>
}> {
  const pageCount = pdfDoc.numPages
  const pages: Array<{ pageNumber: number; rawText: string; blocks: PaperPageBlock[] }> = []

  for (let pageNumber = 1; pageNumber <= pageCount; pageNumber++) {
    const page = await pdfDoc.getPage(pageNumber)
    const viewport = page.getViewport({ scale: 1 })
    const textContent = await page.getTextContent()

    const rawItems: RawTextItem[] = []
    for (const item of textContent.items) {
      if (!('str' in item) || !item.str) continue
      const tx = Array.isArray(item.transform) ? item.transform : [1, 0, 0, 1, 0, 0]
      rawItems.push({
        str: item.str,
        x: Number(tx[4] ?? 0),
        y: Number(tx[5] ?? 0),
        width: Number(item.width ?? 0),
        height: Math.abs(Number(item.height || tx[3] || 10))
      })
    }

    const blocks: PaperPageBlock[] = sortPageTextItemsReadingOrder(
      rawItems,
      viewport.width,
      viewport.height
    )

    pages.push({
      pageNumber,
      rawText: blocks.map((b) => b.text).join('\n'),
      blocks
    })
  }

  const outline = await extractEmbeddedOutline(pdfDoc)

  return { pageCount, outline, pages }
}

export async function extractEmbeddedOutline(pdfDoc: PDFDocumentProxy): Promise<OutlineNode[]> {
  try {
    const rawOutline = await pdfDoc.getOutline()
    if (!rawOutline || rawOutline.length === 0) return []
    const result: OutlineNode[] = []

    const walk = async (items: typeof rawOutline, level: number) => {
      for (const item of items) {
        let pageNumber: number | null = null
        try {
          let dest = item.dest
          if (typeof dest === 'string') {
            dest = await pdfDoc.getDestination(dest)
          }
          if (Array.isArray(dest) && dest[0]) {
            const pageIndex = await pdfDoc.getPageIndex(dest[0] as never)
            pageNumber = pageIndex + 1
          }
        } catch {
          pageNumber = null
        }

        if (item.title?.trim()) {
          result.push({
            title: item.title.trim(),
            pageNumber,
            level
          })
        }
        if (item.items && item.items.length > 0 && level < 3) {
          await walk(item.items, level + 1)
        }
      }
    }

    await walk(rawOutline, 1)
    return result
  } catch {
    return []
  }
}
