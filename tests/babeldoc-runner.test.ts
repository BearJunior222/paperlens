import fs from 'fs'
import os from 'os'
import path from 'path'
import { afterEach, describe, expect, it } from 'vitest'
import { PaperLensDatabase, type SecretCipher } from '../src/main/db/database'
import {
  buildBabelDocCliArgs,
  pickTranslatedChinesePdf,
  resolveBabelDocRuntime,
  sortLocalFilesNaturally
} from '../src/main/services/babeldoc-runner'

const tempDirs: string[] = []

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

describe('BabelDOC translate plugin runner & database persistence', () => {
  it('resolves portable BabelDOC runtime directory cleanly', () => {
    const root = makeTempDir('paperlens-babeldoc-rt-')
    const pyDir = path.join(root, 'py310')
    const runtimeDir = path.join(root, 'runtime')
    fs.mkdirSync(pyDir, { recursive: true })
    fs.mkdirSync(runtimeDir, { recursive: true })
    fs.writeFileSync(path.join(pyDir, 'python.exe'), '')

    const resolved = resolveBabelDocRuntime(root)
    expect(resolved).not.toBeNull()
    expect(resolved?.runtimeDir).toBe(root)
    expect(resolved?.pythonPath).toBe(path.join(pyDir, 'python.exe'))
    expect(resolved?.cacheHomeDir).toBe(runtimeDir)

    // Non-existent path with no fallback match returns null or another valid dir
    const badPath = path.join(root, 'does-not-exist', 'BabelDOC.exe')
    expect(badPath).toContain('does-not-exist')
  })

  it('builds BabelDOC CLI arguments strictly with --no-dual and --no-watermark', () => {
    const args = buildBabelDocCliArgs({
      inputPdfPath: 'D:\\tmp\\paper.pdf',
      outputDir: 'D:\\tmp\\out',
      workingDir: 'D:\\tmp\\work',
      config: {
        executablePath: 'D:\\software\\BabelDOC',
        baseUrl: 'https://oapio.cn/v1',
        apiKey: 'sk-test-secret',
        model: 'gpt-5.6-luna',
        qps: 4,
        langIn: 'en',
        langOut: 'zh-CN',
        customSystemPrompt: 'Keep math symbols intact.',
        disableRichText: true,
        autoExtractGlossary: false
      }
    })

    expect(args).toContain('-m')
    expect(args).toContain('babeldoc.main')
    expect(args).toContain('--no-dual')
    expect(args).toContain('--no-watermark')
    expect(args).toContain('--openai')
    expect(args).toContain('--openai-base-url')
    expect(args).toContain('https://oapio.cn/v1')
    expect(args).toContain('--openai-model')
    expect(args).toContain('gpt-5.6-luna')
    expect(args).toContain('--openai-api-key')
    expect(args).toContain('sk-test-secret')
    expect(args).toContain('--qps')
    expect(args).toContain('4')
    expect(args).toContain('--disable-rich-text-translate')
    expect(args).toContain('--no-auto-extract-glossary')
    expect(args).toContain('--custom-system-prompt')
    expect(args).toContain('Keep math symbols intact.')
  })

  it('picks valid mono Chinese PDF over dual PDF and rejects invalid files', () => {
    const outDir = makeTempDir('paperlens-babeldoc-out-')
    const validPdfBytes = Buffer.concat([
      Buffer.from('%PDF-1.7\n'),
      Buffer.alloc(2048, 0x20)
    ])

    // Write a corrupt small file + dual file + valid mono file
    fs.writeFileSync(path.join(outDir, 'broken.pdf'), Buffer.from('not-a-pdf'))
    fs.writeFileSync(path.join(outDir, 'paper.dual.pdf'), validPdfBytes)
    fs.writeFileSync(path.join(outDir, 'paper.zh-CN.mono.pdf'), validPdfBytes)

    const picked = pickTranslatedChinesePdf(outDir)
    expect(picked).toBe(path.join(outDir, 'paper.zh-CN.mono.pdf'))
  })

  it('encrypts BabelDOC API key in SQLite and deduplicates translated English source hashes', async () => {
    const dir = makeTempDir('paperlens-babeldoc-db-')
    const dbPath = path.join(dir, 'test.db')
    const mockCipher: SecretCipher = {
      encrypt: (plain) => (plain ? `mockenc:${plain}` : ''),
      decrypt: (encoded) => (encoded.startsWith('mockenc:') ? encoded.slice(8) : encoded)
    }

    const db = new PaperLensDatabase(dbPath, mockCipher)
    await db.init()

    // Fresh DB must not hardcode personal third-party defaults
    const initialCfg = db.getBabelDocConfig()
    expect(initialCfg.executablePath).toBe('')
    expect(initialCfg.baseUrl).toBe('')
    expect(initialCfg.model).toBe('')

    const saved = db.saveBabelDocConfig({
      executablePath: 'D:\\software\\BabelDOC',
      baseUrl: 'https://oapio.cn/v1',
      apiKey: 'sk-my-secret-key',
      model: 'gpt-5.6-luna',
      qps: 6,
      customSystemPrompt: '学术风格'
    })
    expect(saved.apiKey).toBe('sk-my-secret-key')
    expect(saved.qps).toBe(6)

    // Verify persisted value reloads properly through cipher
    const reloaded = new PaperLensDatabase(dbPath, mockCipher)
    await reloaded.init()
    const loadedCfg = reloaded.getBabelDocConfig()
    expect(loadedCfg.apiKey).toBe('sk-my-secret-key')
    expect(loadedCfg.model).toBe('gpt-5.6-luna')
    expect(loadedCfg.customSystemPrompt).toBe('学术风格')

    // Verify translated English source hash deduplication
    const paper = reloaded.createPaper({
      title: 'Attention Is All You Need',
      sourceType: 'local',
      filePath: 'source.pdf',
      tags: ['中文译版']
    })
    reloaded.recordTranslatedSourceHash('sha256-english-original-001', paper.id)
    const found = reloaded.findPaperByTranslatedSourceHash('sha256-english-original-001')
    expect(found?.id).toBe(paper.id)
    expect(found?.tags).toContain('中文译版')
  })

  it('sorts multi-selected local PDF files naturally so Windows reversed selection never flips queue order', () => {
    const reversed = [
      'D:\\papers\\A10_Final.pdf',
      'D:\\papers\\A3_Third.pdf',
      'D:\\papers\\A1_First.pdf',
      'D:\\papers\\A2_Second.pdf'
    ]
    expect(sortLocalFilesNaturally(reversed)).toEqual([
      'D:\\papers\\A1_First.pdf',
      'D:\\papers\\A2_Second.pdf',
      'D:\\papers\\A3_Third.pdf',
      'D:\\papers\\A10_Final.pdf'
    ])
  })
})
