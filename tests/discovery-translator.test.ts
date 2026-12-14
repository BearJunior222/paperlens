import fs from 'fs'
import os from 'os'
import path from 'path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { PaperLensDatabase } from '../src/main/db/database'
import {
  DISCOVERY_TRANSLATE_EXTENSION_ID,
  getCachedDiscoveryTranslationsForUi,
  needsChineseTranslation,
  parseDiscoveryTranslationJson,
  translateDiscoveryPapers
} from '../src/main/services/discovery-translator'

const tempDirs: string[] = []

function makeTempDb(): Promise<PaperLensDatabase> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'paperlens-disc-tr-'))
  tempDirs.push(dir)
  const db = new PaperLensDatabase(path.join(dir, 'test.db'))
  return db.init().then(() => db)
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

describe('Discovery Title & Abstract Translate Plugin (ON & OFF states)', () => {
  it('detects whether text needs Chinese translation accurately', () => {
    expect(needsChineseTranslation('Attention Is All You Need')).toBe(true)
    expect(needsChineseTranslation('注意力机制就是你所需要的一切')).toBe(false)
    expect(needsChineseTranslation('基于 Transformer 的大语言模型推理加速综述')).toBe(false)
    expect(needsChineseTranslation('')).toBe(false)
  })

  it('parses JSON array translations from fenced markdown and ignores unknown keys', () => {
    const raw = [
      '以下是翻译结果：',
      '```json',
      JSON.stringify([
        {
          key: 'p1',
          titleZh: '注意力机制就是你所需要的一切',
          abstractZh: '主流序列转导模型基于复杂的循环或卷积神经网络。'
        },
        {
          key: 'unexpected-key',
          titleZh: '不应被采纳',
          abstractZh: ''
        }
      ]),
      '```'
    ].join('\n')

    const parsed = parseDiscoveryTranslationJson(raw, ['p1', 'p2'])
    expect(parsed).toEqual([
      {
        key: 'p1',
        titleZh: '注意力机制就是你所需要的一切',
        abstractZh: '主流序列转导模型基于复杂的循环或卷积神经网络。'
      }
    ])

    // Single-item translation tolerates slightly altered/omitted key (e.g. "2307.05973" vs "arxiv:2307.05973")
    const singleParsed = parseDiscoveryTranslationJson(
      JSON.stringify([{ key: '2307.05973', titleZh: 'VoxPoser 中文标题', abstractZh: '摘要' }]),
      ['arxiv:2307.05973']
    )
    expect(singleParsed).toEqual([
      { key: 'arxiv:2307.05973', titleZh: 'VoxPoser 中文标题', abstractZh: '摘要' }
    ])
  })

  it('strictly blocks translation with 0 LLM calls when plugin is OFF', async () => {
    const db = await makeTempDb()
    db.saveModelProfile({
      name: 'Default Text',
      baseUrl: 'https://example.com/v1',
      apiKey: 'sk-test',
      modelId: 'gpt-4o-mini',
      supportsVision: false,
      isDefaultText: true,
      isDefaultVision: false
    })

    const chatFn = vi.fn()
    await expect(
      translateDiscoveryPapers(
        db,
        [{ key: 'k1', title: 'Attention Is All You Need', abstract: 'We propose Transformer.' }],
        { chatFn }
      )
    ).rejects.toThrow(/未启用/)
    expect(chatFn).not.toHaveBeenCalled()
  })

  it('translates English items when ON, skips already-Chinese items, and persists config', async () => {
    const db = await makeTempDb()
    const profile = db.saveModelProfile({
      name: 'Default Text',
      baseUrl: 'https://example.com/v1',
      apiKey: 'sk-test',
      modelId: 'deepseek-chat',
      supportsVision: false,
      isDefaultText: true,
      isDefaultVision: false
    })

    db.saveAppSettings({
      enabledExtensions: { [DISCOVERY_TRANSLATE_EXTENSION_ID]: true }
    })
    const savedCfg = db.saveDiscoveryTranslateConfig({
      autoTranslate: true,
      modelProfileId: profile.id
    })
    expect(savedCfg).toEqual({ autoTranslate: true, modelProfileId: profile.id })
    expect(db.getDiscoveryTranslateConfig()).toEqual({
      autoTranslate: true,
      modelProfileId: profile.id
    })

    const chatFn = vi.fn().mockResolvedValue(
      JSON.stringify([
        {
          key: 'en-1',
          titleZh: 'KV 缓存压缩方法综述',
          abstractZh: '本文系统梳理了大语言模型推理阶段的键值缓存压缩技术。'
        }
      ])
    )

    const result = await translateDiscoveryPapers(
      db,
      [
        {
          key: 'zh-1',
          title: '基于大语言模型的中文学术检索',
          abstract: '本文提出一种面向中文文献的检索方法。'
        },
        {
          key: 'en-1',
          title: 'A Survey on KV Cache Compression',
          abstract: 'This paper surveys KV cache compression for LLM inference.'
        }
      ],
      { chatFn }
    )

    expect(chatFn).toHaveBeenCalledTimes(1)
    expect(result).toHaveLength(2)
    expect(result.find((r) => r.key === 'zh-1')?.titleZh).toBe('基于大语言模型的中文学术检索')
    expect(result.find((r) => r.key === 'en-1')?.titleZh).toBe('KV 缓存压缩方法综述')

    // Second call hits compact persisted translation cache -> 0 additional LLM calls
    const secondRun = await translateDiscoveryPapers(
      db,
      [
        {
          key: 'en-1',
          title: 'A Survey on KV Cache Compression',
          abstract: 'This paper surveys KV cache compression for LLM inference.'
        }
      ],
      { chatFn }
    )
    expect(chatFn).toHaveBeenCalledTimes(1)
    expect(secondRun[0]?.titleZh).toBe('KV 缓存压缩方法综述')

    // Single-object JSON response parsing works cleanly
    const singleParsed = parseDiscoveryTranslationJson(
      '{"key":"k1","titleZh":"单篇中文标题","abstractZh":"单篇中文摘要"}',
      ['k1']
    )
    expect(singleParsed).toEqual([
      { key: 'k1', titleZh: '单篇中文标题', abstractZh: '单篇中文摘要' }
    ])

    // Cached UI hydration returns hit when ON, and strictly {} when plugin is OFF
    expect(getCachedDiscoveryTranslationsForUi(db, ['en-1'])['en-1']?.titleZh).toBe(
      'KV 缓存压缩方法综述'
    )
    db.saveAppSettings({
      enabledExtensions: { [DISCOVERY_TRANSLATE_EXTENSION_ID]: false }
    })
    expect(getCachedDiscoveryTranslationsForUi(db, ['en-1'])).toEqual({})
  })

  it('parses escape-free XML tags with LaTeX, quotes, and <think> blocks, and repairs broken JSON escapes', () => {
    const taggedRaw = [
      '<think>思考 [1] 和 {x} 不应影响解析</think>',
      '<title_zh>基于 $\\mathcal{O}(1)$ 的 "Heavy Hitter" KV 缓存压缩</title_zh>',
      '<abstract_zh>本文在 $N \\times d$ 维度下使用 $\\alpha = 0.5$，在 [0, 1] 区间内显著降低显存占用。</abstract_zh>'
    ].join('\n')

    const parsedTagged = parseDiscoveryTranslationJson(taggedRaw, ['arxiv:2406.00001'])
    expect(parsedTagged).toEqual([
      {
        key: 'arxiv:2406.00001',
        titleZh: '基于 $\\mathcal{O}(1)$ 的 "Heavy Hitter" KV 缓存压缩',
        abstractZh: '本文在 $N \\times d$ 维度下使用 $\\alpha = 0.5$，在 [0, 1] 区间内显著降低显存占用。'
      }
    ])

    // Broken JSON with unescaped LaTeX backslashes + [1] bracket + snake_case fields
    const brokenJson =
      '<think>see [1]</think> {"title_zh":"测试标题","abstract_zh":"使用 \\alpha 与 \\mathcal{L} 改进 [1] 的方法。"}'
    const repaired = parseDiscoveryTranslationJson(brokenJson, ['arxiv:2501.00002'])
    expect(repaired).toEqual([
      {
        key: 'arxiv:2501.00002',
        titleZh: '测试标题',
        abstractZh: '使用 \\alpha 与 \\mathcal{L} 改进 [1] 的方法。'
      }
    ])
  })

  it('falls back to stream=true on retry when first non-streaming call returns empty', async () => {
    const db = await makeTempDb()
    db.saveModelProfile({
      name: 'Default Text',
      baseUrl: 'https://example.com/v1',
      apiKey: 'sk-test',
      modelId: 'glm-5.3',
      supportsVision: false,
      isDefaultText: true,
      isDefaultVision: false
    })
    db.saveAppSettings({
      enabledExtensions: { [DISCOVERY_TRANSLATE_EXTENSION_ID]: true }
    })

    const streamFlags: Array<boolean | undefined> = []
    const chatFn = vi.fn().mockImplementation(async (opts: { stream?: boolean }) => {
      streamFlags.push(opts.stream)
      if (streamFlags.length === 1) {
        return ''
      }
      return '<title_zh>重试成功标题</title_zh>\n<abstract_zh>流式回退成功译出摘要。</abstract_zh>'
    })

    const res = await translateDiscoveryPapers(
      db,
      [{ key: 'arxiv:2601.12345', title: 'Fast KV Cache', abstract: 'We compress KV cache.' }],
      { chatFn }
    )
    expect(streamFlags).toEqual([false, true])
    expect(res).toEqual([
      {
        key: 'arxiv:2601.12345',
        titleZh: '重试成功标题',
        abstractZh: '流式回退成功译出摘要。'
      }
    ])
  })
})
