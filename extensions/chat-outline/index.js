'use strict'

const KIND_FALLBACK_LABELS = {
  formula: '公式拆解',
  figure: '图表解析',
  algorithm: '算法流程',
  table: '实验表格',
  concept: '核心概念',
  general: '正文拆解'
}

const PRESET_FOLLOWUP_PATTERNS = [
  { re: /[【「]直觉入门[】」]视角/, title: '直觉入门：通俗类比与核心思想' },
  { re: /[【「]技术精讲[】」]视角/, title: '技术精讲：符号含义与张量维度' },
  { re: /[【「]实现复现[】」]视角/, title: '实现复现：精简 PyTorch 代码' },
  { re: /[【「]审稿批判[】」]视角/, title: '审稿批判：隐含假设与局限' },
  { re: /[【「]技术联想[】」]视角/, title: '技术联想：演进路线与代表论文' },
  { re: /具体数值前向计算例子/, title: '具体数值前向计算例子' },
  { re: /数学推导中间步骤完整展开/, title: '展开省略的数学推导中间步骤' },
  { re: /PyTorch\s*风格核心代码实现/, title: 'PyTorch 风格核心代码实现' },
  { re: /消融\/去掉这一项设计/, title: '消融/去掉这一项设计会怎样' },
  { re: /本地\s*PyTorch\s*环境运行了上面这段验算代码/, title: 'PyTorch 验算输出维度解读' },
  { re: /本地\s*PyTorch\s*环境运行下面这段代码时报错/, title: 'PyTorch 验算代码报错修正' }
]

function stripMarkdownNoise(raw) {
  return String(raw || '')
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/\\text\{([^}]*)\}/g, '$1')
    .replace(/\\mathrm\{([^}]*)\}/g, '$1')
    .replace(/\\mathbf\{([^}]*)\}/g, '$1')
    .replace(/\$\$[\s\S]*?\$\$/g, ' ')
    .replace(/\$([^$]{1,40})\$/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    .replace(/[*`#>~]+/g, '')
    .replace(/\s+/g, ' ')
    .trim()
}

function charVisualLength(str) {
  let len = 0
  for (const ch of str) {
    len += /[\u3400-\u9fff\uf900-\ufaff]/.test(ch) ? 1 : 0.6
  }
  return len
}

function sliceByVisualLength(str, maxVisual) {
  let out = ''
  let len = 0
  for (const ch of str) {
    const w = /[\u3400-\u9fff\uf900-\ufaff]/.test(ch) ? 1 : 0.6
    if (len + w > maxVisual) break
    out += ch
    len += w
  }
  return out.trim()
}

function sanitizeTitle(raw, kind) {
  let text = String(raw || '')
    .split(/\r?\n/)[0]
    .trim()
    .replace(/^[\d一二三四五六七八九十]+[.、)\s-]+/, '')
    .replace(/^(?:标题|概括|总结|目录)[:：]\s*/, '')
    .replace(/^["'“”‘’「」《》【】\[\]]+/, '')
    .replace(/["'“”‘’「」《》【】\[\]]+$/, '')
    .replace(/[。！!；;：:,.，]+$/, '')
    .replace(/\s+/g, ' ')
    .trim()

  if (!text) return ''

  if (kind === 'initial') {
    if (charVisualLength(text) > 7.2) {
      text = sliceByVisualLength(text, 6)
    }
  } else {
    if (charVisualLength(text) > 22) {
      text = sliceByVisualLength(text, 20)
    }
  }

  return text.replace(/[。！!；;：:,.，]+$/, '').trim()
}

/**
 * Only extract completed conversation turns.
 * - Turn 0: initial default breakdown (messages[0] when role === 'assistant')
 * - Follow-up turns: each user message that ALREADY has a completed assistant reply after it
 */
function extractCompletedTurns(messages) {
  if (!Array.isArray(messages) || messages.length === 0) return []
  const turns = []

  if (messages[0] && messages[0].role === 'assistant' && String(messages[0].content || '').trim()) {
    turns.push({
      messageId: messages[0].id,
      kind: 'initial',
      content: String(messages[0].content),
      quotedExcerpt: null
    })
  }

  for (let i = 0; i < messages.length; i++) {
    const msg = messages[i]
    if (!msg || msg.role !== 'user' || !String(msg.content || '').trim()) continue

    // Require a completed assistant response before the next user message
    let hasCompletedReply = false
    for (let j = i + 1; j < messages.length; j++) {
      const next = messages[j]
      if (!next) continue
      if (next.role === 'user') break
      if (next.role === 'assistant' && String(next.content || '').trim()) {
        hasCompletedReply = true
        break
      }
    }

    if (hasCompletedReply) {
      turns.push({
        messageId: msg.id,
        kind: 'followup',
        content: String(msg.content),
        quotedExcerpt: msg.quotedExcerpt ? String(msg.quotedExcerpt) : null
      })
    }
  }

  return turns
}

function buildTitlePrompt(turn, meta) {
  const safeMeta = meta || {}
  if (turn.kind === 'initial') {
    const selectedSnippet = stripMarkdownNoise(safeMeta.selectedText || safeMeta.threadTitle || '').slice(
      0,
      160
    )
    const contentSnippet = stripMarkdownNoise(turn.content).slice(0, 500)
    return {
      system:
        '你是学术论文阅读目录提炼器。只输出最终标题本身，不加引号、序号、标点或任何解释。',
      user: [
        '请从下面这段论文技术拆解中，直接提取最具辨识度的原词术语作为标题：',
        '1. 严格控制在 4 到 6 个字（英文缩写如 KV、QKV、MLP 可保留原样）。',
        '2. 必须优先使用原文中的原词，禁止过度抽象改写或生造词，确保用户能直接对应原文。',
        '3. 只输出纯标题文本。',
        '',
        selectedSnippet ? `原文选区：${selectedSnippet}` : '',
        `拆解内容：${contentSnippet}`
      ]
        .filter(Boolean)
        .join('\n')
    }
  }

  const quotedSnippet = turn.quotedExcerpt
    ? stripMarkdownNoise(turn.quotedExcerpt).slice(0, 120)
    : ''
  const questionSnippet = stripMarkdownNoise(turn.content).slice(0, 320)

  return {
    system:
      '你是学术论文追问目录提炼器。只输出最终标题本身，不加引号、序号或任何解释。',
    user: [
      '请为下面这条用户的追问生成目录索引标题：',
      '1. 尽量直接使用用户提问中的原词原句，禁止极度精炼或抽象概括，确保用户一眼认出自己的问题。',
      '2. 仅去掉开头“请问/帮我/能不能”等客套前缀，保留核心原句（约 8 到 18 字）。',
      '3. 若是模板长指令，保留模板原名与核心关键词（如“实现复现：PyTorch 风格伪代码”）。',
      '4. 若存在引用片段且提问含“这里/这个”等代词，可用引用中的原词补全主语。',
      '5. 只输出纯标题文本，不要外层引号。',
      '',
      quotedSnippet ? `引用片段：${quotedSnippet}` : '',
      `用户提问：${questionSnippet}`
    ]
      .filter(Boolean)
      .join('\n')
  }
}

function summarizeInitialLocally(turn, meta) {
  const safeMeta = meta || {}
  const raw = String(turn.content || '')

  // Extract section 1 (核心直觉) if present
  const sec1Match = raw.match(/##\s*1\.[^\n]*\n([\s\S]{1,600}?)(?:\n##\s*2\.|$)/)
  const focusBlock = sec1Match ? sec1Match[1] : raw.slice(0, 500)

  // 1. Prefer original bolded key term in the opening explanation if 4-6 chars
  const boldMatches = Array.from(focusBlock.matchAll(/\*\*([^*]{2,20})\*\*/g))
    .map((m) => stripMarkdownNoise(m[1]).replace(/[：:，,。！？?]/g, '').trim())
    .filter((t) => t.length >= 3 && !/^(核心直觉|结论|重点|注意|总结|公式|说明)$/.test(t))

  for (const term of boldMatches) {
    const vLen = charVisualLength(term)
    if (vLen >= 3.5 && vLen <= 6.5) {
      return sanitizeTitle(term, 'initial')
    }
  }

  // 2. Otherwise strip filler lead-ins from the first sentence and keep original words (4-6 chars)
  const firstSentence = stripMarkdownNoise(focusBlock).split(/[。！？\n]/)[0] || ''
  const cleaned = firstSentence
    .replace(
      /^(?:这(?:段|个|处|一)?(?:内容|公式|图表|算法|表格|段落|部分)?|本(?:图|表|公式|节|文)|该(?:公式|方法|模块|架构|网络|算法|步骤|机制)|这里|上述|核心思想|本质上|简单来说|直觉上|通俗来说|主要)(?:是|为|展示了|定义了|描述了|介绍了|提出了|对比了|说明了|给出了|讨论了|刻画了|用于|用来|旨在|通过|将)?/g,
      ''
    )
    .replace(/^(?:通过|利用|基于|采用|引入|使用|结合|对比|针对|关于|在|对|将|把)/, '')
    .trim()

  const clauses = cleaned
    .split(/[，,；;：:（(]/)
    .map((c) => c.trim())
    .filter((c) => charVisualLength(c) >= 3)

  if (clauses.length > 0) {
    const candidate = sliceByVisualLength(clauses[0], 6)
    if (charVisualLength(candidate) >= 3.5) {
      return sanitizeTitle(candidate, 'initial')
    }
  }

  // 3. Fallback to selected text / thread title original words
  const src = stripMarkdownNoise(safeMeta.selectedText || safeMeta.threadTitle || '')
  if (charVisualLength(src) >= 3.5) {
    return sanitizeTitle(sliceByVisualLength(src, 6), 'initial')
  }

  return KIND_FALLBACK_LABELS[safeMeta.contentKind] || '技术拆解'
}

function summarizeFollowUpLocally(turn) {
  const raw = stripMarkdownNoise(turn.content)
  if (!raw) return '追问讨论'

  for (const preset of PRESET_FOLLOWUP_PATTERNS) {
    if (preset.re.test(raw)) {
      return preset.title
    }
  }

  // Keep user's original phrasing; strip only polite filler prefixes
  let q = raw
    .replace(
      /^(?:请问一下|请问|请帮我|帮我|帮忙|能不能帮我|能不能|可不可以|可以帮我|麻烦帮我|麻烦|我想问一下|我想问|我想知道|能解释一下|解释一下|请解释一下|请说明一下|请分析一下|分析一下)[，,：:\s]*/,
      ''
    )
    .trim()

  // If user used a pronoun with a quoted excerpt, prepend key original phrase from quote
  if (turn.quotedExcerpt && /^(?:这里|这个|这处|这句话|它|上面|为什么|怎么|为何)/.test(q)) {
    const quoteCore = stripMarkdownNoise(turn.quotedExcerpt)
      .split(/[。！？\n；;]/)[0]
      .replace(/^(?:当|如果|若|在|对于|由于|因为)/, '')
      .trim()
    const shortQuote = sliceByVisualLength(quoteCore, 8)
    if (shortQuote && !q.includes(shortQuote)) {
      q = `${shortQuote}${q.replace(/^(?:这里|这个|这处|这句话)/, '')}`
    }
  }

  if (charVisualLength(q) <= 20) {
    return sanitizeTitle(q, 'followup') || '追问讨论'
  }

  // Prefer natural first clause if it's already descriptive enough
  const firstClause = q.split(/[，,；;。！？?]/)[0].trim()
  if (charVisualLength(firstClause) >= 7 && charVisualLength(firstClause) <= 20) {
    return sanitizeTitle(firstClause, 'followup')
  }

  return sanitizeTitle(sliceByVisualLength(q, 18), 'followup') || '追问讨论'
}

function summarizeLocally(turn, meta) {
  if (turn.kind === 'initial') {
    return summarizeInitialLocally(turn, meta)
  }
  return summarizeFollowUpLocally(turn)
}

module.exports = {
  extractCompletedTurns,
  buildTitlePrompt,
  summarizeLocally,
  sanitizeTitle
}
