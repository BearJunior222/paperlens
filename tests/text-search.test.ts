import { describe, expect, it } from 'vitest'
import {
  countNormalizedMatches,
  hasFragmentedCharSpacing,
  normalizeSearchText
} from '../src/shared/search-utils'

describe('PDF text search normalization', () => {
  it('normalizes whitespace, newlines, soft & line-wrap hard hyphens, CJK radicals, and case', () => {
    expect(normalizeSearchText('  Multi-\u00adHead\n\n  Self-Attention  ')).toBe('multi-head self-attention')
    // Hard hyphen at line break rejoins split English words while keeping inline hyphens intact
    expect(normalizeSearchText('atten-\ntion and Self-Attention')).toBe('attention and self-attention')
    // Kangxi/CJK compatibility radicals: 例(U+F9B5) 行(U+FA08) 器(U+FA1A) 力(U+2F12)
    expect(normalizeSearchText('机 器 人 执 行 例 如 致 力 于')).toBe('机器人执行例如致力于')
  })

  it('counts multi-word phrase matches across line breaks, CJK wraps, and repeated hits', () => {
    const pageText = [
      'Scaled Dot-Product',
      'Attention is defined as softmax(QK^T / sqrt(d_k))V.',
      'We also use scaled   dot-product\nattention in the decoder.',
      '这里讨论了可操\n作性与机器人交互。'
    ].join('\n')

    expect(countNormalizedMatches(pageText, 'scaled dot-product attention')).toBe(2)
    expect(countNormalizedMatches(pageText, '可操作性')).toBe(1)
    expect(countNormalizedMatches(pageText, '机器人')).toBe(1)
    expect(countNormalizedMatches(pageText, '   ')).toBe(0)
    expect(countNormalizedMatches('', 'attention')).toBe(0)
  })

  it('detects legacy per-character fragmented page indices', () => {
    expect(
      hasFragmentedCharSpacing([
        { rawText: 'W h e r e 2 A c t ： 从 像 素 到 动 作 的 可 操 作 性 感 知' }
      ])
    ).toBe(true)
    expect(
      hasFragmentedCharSpacing([
        { rawText: 'Where2Act: From Pixels to Actions for Articulated 3D Objects' }
      ])
    ).toBe(false)
  })
})
