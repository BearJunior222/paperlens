import crypto from 'crypto'
import type {
  ModelProfile,
  PythonRunResult,
  PythonVerifyAndHealResult,
  PythonVerifyProgressEvent
} from '@shared/types'
import { streamOpenAIChat, type OpenAIChatMessage } from './llm-client'
import {
  compileCheckPythonCode,
  extractFailingLineSnippet,
  extractRelevantTraceback,
  runLocalPythonCode
} from './python-runner'

export interface ExtractedPythonBlock {
  lang: string
  code: string
  fullMatch: string
  start: number
  end: number
}

export function hashPythonCode(code: string): string {
  return crypto.createHash('sha1').update(code.trim()).digest('hex').slice(0, 12)
}

export function extractPythonCodeBlocks(markdown: string): ExtractedPythonBlock[] {
  const blocks: ExtractedPythonBlock[] = []
  const re = /```(python|py)[ \t]*\r?\n([\s\S]*?)```/gi
  let match: RegExpExecArray | null
  while ((match = re.exec(markdown)) !== null) {
    blocks.push({
      lang: match[1].toLowerCase(),
      code: match[2],
      fullMatch: match[0],
      start: match.index,
      end: match.index + match[0].length
    })
  }
  return blocks
}

/**
 * Determines whether a fenced python block looks like a standalone runnable script
 * (as opposed to a tiny 2-line illustrative snippet) worthy of automatic sandbox verification.
 */
export function isRunnablePythonScript(code: string): boolean {
  const trimmed = code.trim()
  const lines = trimmed.split(/\r?\n/).filter((l) => l.trim().length > 0 && !l.trim().startsWith('#'))
  if (lines.length < 5) return false
  return /\b(import\s+torch|from\s+torch\b|import\s+math|import\s+random|def\s+\w+|class\s+\w+\(nn\.Module\))/.test(
    trimmed
  )
}

export function replacePythonCodeBlockInMarkdown(
  markdown: string,
  originalCode: string,
  repairedCode: string
): string | null {
  const cleanRepaired = repairedCode.replace(/\r\n/g, '\n').trimEnd()
  const blocks = extractPythonCodeBlocks(markdown)
  if (blocks.length === 0) return null

  const norm = (s: string) => s.replace(/\r\n/g, '\n').trim()
  const targetNorm = norm(originalCode)

  let matched = blocks.find((b) => norm(b.code) === targetNorm)
  if (!matched && blocks.length === 1) {
    matched = blocks[0]
  }
  if (!matched) return null

  const replacement = `\`\`\`${matched.lang}\n${cleanRepaired}\n\`\`\``
  return `${markdown.slice(0, matched.start)}${replacement}${markdown.slice(matched.end)}`
}

export function extractRepairedPythonFromLlm(raw: string): string | null {
  const trimmed = raw.trim()
  if (!trimmed) return null
  const blocks = extractPythonCodeBlocks(trimmed)
  if (blocks.length > 0) {
    // Pick the longest python code block in case the model prefixed a tiny snippet
    const best = blocks.reduce((a, b) => (b.code.length >= a.code.length ? b : a))
    const cleaned = best.code.trim()
    return cleaned.length > 0 ? cleaned : null
  }
  // Fallback: generic fenced block
  const generic = trimmed.match(/```[ \t]*\r?\n([\s\S]*?)```/)
  if (generic && generic[1]?.trim()) {
    return generic[1].trim()
  }
  return null
}

function formatNumberedCode(code: string, maxChars = 18000): string {
  const lines = code.replace(/\r\n/g, '\n').split('\n')
  const numbered = lines.map((line, idx) => `${String(idx + 1).padStart(4, ' ')} | ${line}`).join('\n')
  if (numbered.length <= maxChars) return numbered
  const head = numbered.slice(0, Math.floor(maxChars * 0.6))
  const tail = numbered.slice(-Math.floor(maxChars * 0.35))
  return `${head}\n... [中间部分过长已省略] ...\n${tail}`
}

export function buildPythonRepairMessages(
  code: string,
  errorText: string,
  stage: 'compile' | 'runtime' | 'timeout'
): OpenAIChatMessage[] {
  const relevantErr = extractRelevantTraceback(errorText, 2400)
  const failingSnippet = extractFailingLineSnippet(code, errorText, 8)
  const numberedCode = formatNumberedCode(code, 18000)

  const stageHint =
    stage === 'compile'
      ? '该代码在 `python -m py_compile` 编译阶段即出现语法/缩进错误。'
      : stage === 'timeout'
        ? '该代码在本地 60 秒验算超时。请调小默认快速验证超参（如 n_data、epochs、batch、T），确保默认配置在 CPU 上 5–20 秒内即可跑完，同时把适合长时间训练的大参数写在顶部 PyCharm 调参注释里。'
        : '该代码在本地 Python (PyTorch) 沙箱运行时抛出 Traceback 异常。'

  const systemPrompt = `你是精通 PyTorch 与 Python 调试的工程修复专家。
你的唯一任务：根据提供的完整脚本与报错信息，精准定位根因并输出**修复后可直接编译且 0 报错运行的完整单文件 Python 代码**。

必须严格遵守：
1. **保持原脚本的核心机制、模块化结构、对照实验、顶部预计运行时间/PyCharm调参注释与关键中文注释**，严禁偷懒删掉核心逻辑；
2. 逐项排查常见 PyTorch 陷阱：
   - UNet / 残差跳跃连接 \`torch.cat\` 的输入通道数与空间尺寸严格匹配；
   - \`torch.cat\` 不支持广播，拼接前对广播掩码/条件显式 \`.expand_as(...)\`；
   - 同维布尔掩码直接 \`x[mask]\`，不要多写切片 \`x[:, mask]\`；
   - 评测与 \`matplotlib\` 画图一律包在 \`with torch.no_grad():\` 中，传给 \`imshow\`/\`plot\` 前 \`.detach().cpu()\`；
   - \`GroupNorm(g, C)\` 保证 \`C % g == 0\`；
   - 仅依赖 Python 标准库与 \`torch\`（可视化用 \`try: import matplotlib.pyplot as plt ... except ImportError: pass\` 静默降级）；
   - 默认运行配置必须在 CPU 上 5–20 秒内跑完（大步数留给 PyCharm 注释）。
3. **输出格式**：严格只输出**一个**完整的 \`\`\`python ... \`\`\` 代码块，不要输出任何额外解释文字。`

  const userParts = [
    stageHint,
    failingSnippet ? `【报错位置上下文】\n\`\`\`python\n${failingSnippet}\n\`\`\`` : '',
    `【完整报错信息】\n\`\`\`text\n${relevantErr}\n\`\`\``,
    `【当前完整代码（带行号）】\n\`\`\`python\n${numberedCode}\n\`\`\``,
    '请直接输出修复后的完整 ```python 代码块：'
  ].filter(Boolean)

  return [
    { role: 'system', content: systemPrompt },
    { role: 'user', content: userParts.join('\n\n') }
  ]
}

export interface VerifyAndHealDeps {
  compileCheck?: typeof compileCheckPythonCode
  runCode?: typeof runLocalPythonCode
  callRepairLlm?: (messages: OpenAIChatMessage[], signal?: AbortSignal) => Promise<string>
}

export async function verifyAndHealPythonCode(params: {
  pythonPath: string
  code: string
  sandboxRoot: string
  mplConfigDir?: string
  profile?: ModelProfile | null
  maxRepairRounds?: number
  timeoutMs?: number
  messageId?: string
  threadId?: string
  onProgress?: (event: PythonVerifyProgressEvent) => void
  onPersistRepairedCode?: (repairedCode: string) => string | null
  signal?: AbortSignal
  deps?: VerifyAndHealDeps
}): Promise<PythonVerifyAndHealResult> {
  const {
    pythonPath,
    sandboxRoot,
    mplConfigDir,
    profile,
    maxRepairRounds = 3,
    timeoutMs = 60000,
    messageId,
    threadId,
    onProgress,
    onPersistRepairedCode,
    signal,
    deps
  } = params

  const compileFn = deps?.compileCheck ?? compileCheckPythonCode
  const runFn = deps?.runCode ?? runLocalPythonCode
  const repairLlmFn =
    deps?.callRepairLlm ??
    (profile
      ? async (messages: OpenAIChatMessage[], abortSignal?: AbortSignal) =>
          streamOpenAIChat({
            profile,
            messages,
            temperature: 0.15,
            stream: false,
            signal: abortSignal,
            onDelta: () => {}
          })
      : null)

  const originalCodeHash = hashPythonCode(params.code)
  let currentCode = params.code
  let repaired = false
  let repairRounds = 0
  let attempts = 0
  let lastErrorSignature = ''
  let lastResult: PythonRunResult = {
    ok: false,
    stdout: '',
    stderr: '尚未执行验算',
    exitCode: -1,
    durationMs: 0
  }

  const effectiveMaxRounds = repairLlmFn ? Math.max(0, Math.min(5, maxRepairRounds)) : 0

  for (let round = 0; round <= effectiveMaxRounds; round++) {
    if (signal?.aborted) break
    attempts++

    onProgress?.({
      messageId,
      threadId,
      codeHash: originalCodeHash,
      phase: 'compiling',
      round,
      maxRounds: effectiveMaxRounds,
      detail: round === 0 ? '正在进行 Python 语法编译校验...' : `第 ${round} 轮修复后重新编译校验...`
    })

    const compileRes = await compileFn({
      pythonPath,
      code: currentCode,
      sandboxRoot
    })

    let failedStage: 'compile' | 'runtime' | 'timeout' | null = null
    if (!compileRes.ok) {
      lastResult = compileRes
      failedStage = 'compile'
    } else {
      onProgress?.({
        messageId,
        threadId,
        codeHash: originalCodeHash,
        phase: 'running',
        round,
        maxRounds: effectiveMaxRounds,
        detail:
          round === 0
            ? '编译通过，正在隔离沙箱运行 PyTorch 验算...'
            : `第 ${round} 轮修复编译通过，正在重新运行验算...`
      })

      const runRes = await runFn({
        pythonPath,
        code: currentCode,
        sandboxRoot,
        mplConfigDir,
        timeoutMs
      })
      lastResult = runRes
      if (runRes.ok) {
        let updatedMessageContent: string | undefined
        if (repaired && onPersistRepairedCode) {
          updatedMessageContent = onPersistRepairedCode(currentCode) ?? undefined
        }
        onProgress?.({
          messageId,
          threadId,
          codeHash: originalCodeHash,
          phase: 'verified',
          round,
          maxRounds: effectiveMaxRounds,
          repaired,
          code: currentCode,
          runResult: runRes,
          detail: repaired
            ? `已自动修复 ${repairRounds} 轮并通过编译与运行验算`
            : '已通过本机编译与运行验算'
        })
        return {
          ok: true,
          code: currentCode,
          repaired,
          attempts,
          repairRounds,
          runResult: runRes,
          messageContent: updatedMessageContent
        }
      }
      failedStage = runRes.timedOut ? 'timeout' : 'runtime'
    }

    // Cannot or should not repair further
    if (!repairLlmFn || round >= effectiveMaxRounds || signal?.aborted) {
      break
    }

    const errSummary = extractRelevantTraceback(lastResult.stderr || lastResult.stdout || 'Unknown error')
    // Stop early if the exact same error persists with identical code
    const errSig = `${failedStage}:${errSummary.slice(-260)}`
    if (round > 0 && errSig === lastErrorSignature) {
      break
    }
    lastErrorSignature = errSig

    const nextRound = round + 1
    onProgress?.({
      messageId,
      threadId,
      codeHash: originalCodeHash,
      phase: 'repairing',
      round: nextRound,
      maxRounds: effectiveMaxRounds,
      detail:
        failedStage === 'timeout'
          ? `运行超时，正在自动精简默认步数并重验 (${nextRound}/${effectiveMaxRounds})...`
          : `检测到报错，正在调用模型自动修复并重验 (${nextRound}/${effectiveMaxRounds})...`
    })

    try {
      const repairMsgs = buildPythonRepairMessages(currentCode, lastResult.stderr || lastResult.stdout, failedStage)
      const rawReply = await repairLlmFn(repairMsgs, signal)
      const nextCode = extractRepairedPythonFromLlm(rawReply)
      if (!nextCode || nextCode.trim() === currentCode.trim()) {
        break
      }
      currentCode = nextCode
      repaired = true
      repairRounds = nextRound
    } catch {
      break
    }
  }

  onProgress?.({
    messageId,
    threadId,
    codeHash: originalCodeHash,
    phase: 'failed',
    round: repairRounds,
    maxRounds: effectiveMaxRounds,
    repaired,
    code: currentCode,
    runResult: lastResult,
    detail:
      repairRounds > 0
        ? `自动修复 ${repairRounds} 轮后仍未完全通过，请查看下方报错`
        : '验算未通过，请查看下方报错'
  })

  return {
    ok: false,
    code: currentCode,
    repaired,
    attempts,
    repairRounds,
    runResult: lastResult
  }
}
