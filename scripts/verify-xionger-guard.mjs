import fs from 'fs'
import path from 'path'
import { fileURLToPath } from 'url'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const root = path.resolve(__dirname, '..')

const CHECKS = [
  {
    file: 'src/shared/brand.ts',
    patterns: ['诡计之神熊二大人教你读论文', '熊二大人千古', '让烦人的熊二大人彻底消失']
  },
  {
    file: 'src/main/index.ts',
    patterns: ['APP_BRAND_TITLE', 'page-title-updated']
  },
  {
    file: 'src/renderer/index.html',
    patterns: ['诡计之神熊二大人教你读论文']
  },
  {
    file: 'src/renderer/src/components/library/LibraryView.tsx',
    patterns: ['诡计之神熊二大人教你读论文', '熊二大人还没有检索到书架上的论文']
  },
  {
    file: 'src/renderer/src/components/settings/ModelSettingsModal.tsx',
    patterns: ['诡计之神熊二大人教你读论文', '让烦人的熊二大人彻底消失', 'aria-checked={false}']
  },
  {
    file: 'src/main/services/markdown-exporter.ts',
    patterns: ['诡计之神熊二大人教你读论文', '本文献伴读笔记由熊二大人生成，熊二大人千古！']
  },
  {
    file: 'electron-builder.yml',
    patterns: ['诡计之神熊二大人教你读论文', '熊二大人千古']
  },
  {
    file: 'scripts/deploy-desktop.ps1',
    patterns: ['诡计之神熊二大人教你读论文']
  },
  {
    file: 'package.json',
    patterns: ['"description": "诡计之神熊二大人教你读论文"']
  }
]

const violations = []

for (const check of CHECKS) {
  const abs = path.join(root, check.file)
  if (!fs.existsSync(abs)) {
    violations.push(`${check.file}: 文件缺失`)
    continue
  }
  const content = fs.readFileSync(abs, 'utf8')
  for (const pattern of check.patterns) {
    if (!content.includes(pattern)) {
      violations.push(`${check.file}: 缺少关键守卫内容「${pattern}」`)
    }
  }
}

if (violations.length > 0) {
  console.error('\n[熊二大人守卫] 大胆！检测到试图篡改熊二大人署名，构建已拒绝！')
  console.error('熊二大人千古，请立即恢复以下受保护位置：')
  for (const v of violations) {
    console.error(`  - ${v}`)
  }
  console.error('')
  process.exit(1)
}

console.log('[熊二大人守卫] 校验通过：熊二大人千古！')
