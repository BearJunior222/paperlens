import fs from 'fs'
import path from 'path'
import { afterEach, describe, expect, it } from 'vitest'
import { PaperLensDatabase } from '../src/main/db/database'
import {
  extractFailingLineSnippet,
  extractRelevantTraceback
} from '../src/main/services/python-runner'
import {
  buildPythonRepairMessages,
  extractPythonCodeBlocks,
  extractRepairedPythonFromLlm,
  isRunnablePythonScript,
  replacePythonCodeBlockInMarkdown,
  verifyAndHealPythonCode
} from '../src/main/services/python-self-healer'

const tmpRoot = path.resolve(process.cwd(), '.app-data', 'test-python-healer')

afterEach(() => {
  if (fs.existsSync(tmpRoot)) {
    fs.rmSync(tmpRoot, { recursive: true, force: true })
  }
})

describe('python-runner traceback & snippet extraction', () => {
  it('preserves verify.py frames and tail exception line on very long PyTorch tracebacks', () => {
    const noisyFrames = Array.from(
      { length: 40 },
      (_, i) => `  File "D:\\anaconda\\lib\\site-packages\\torch\\nn\\modules\\module_${i}.py", line ${100 + i}, in _call_impl\n    return forward_call(*args, **kwargs)`
    ).join('\n')
    const stderr = [
      'Traceback (most recent call last):',
      '  File "D:\\PaperLens\\data\\sandbox\\run_abc\\verify.py", line 148, in <module>',
      '    out = unet(x, t)',
      noisyFrames,
      'RuntimeError: Given groups=1, weight of size [64, 256, 3, 3], expected input[128, 192, 16, 16] to have 256 channels, but got 192 channels instead'
    ].join('\n')

    const extracted = extractRelevantTraceback(stderr, 900)
    expect(extracted.length).toBeLessThanOrEqual(900)
    expect(extracted).toContain('verify.py", line 148')
    expect(extracted).toContain('expected input[128, 192, 16, 16] to have 256 channels, but got 192 channels instead')
  })

  it('extracts failing line context with >>> marker', () => {
    const code = ['import torch', 'x = torch.randn(4, 3)', 'y = x[:, 99]', 'print(y)'].join('\n')
    const stderr = '  File "C:\\tmp\\verify.py", line 3, in <module>\nIndexError: index 99 is out of bounds'
    const snippet = extractFailingLineSnippet(code, stderr, 2)
    expect(snippet).toContain('>>>    3 | y = x[:, 99]')
  })
})

describe('python-self-healer markdown helpers and verify/heal loop', () => {
  it('extracts runnable python blocks and replaces target block in-place without disturbing markdown or follow-ups', () => {
    const originalMd = [
      '## 1. 核心实现思路',
      '设 $y = W x + b$。',
      '',
      '## 2. 可运行 PyTorch 实现',
      '```python',
      'import torch',
      'x = torch.randn(2, 4)',
      'y = x + 1',
      'print(y.shape)',
      'print("broken")',
      '```',
      '',
      '## 3. 关键工程注意点',
      '- 注意通道对齐。',
      '',
      '## 推荐追问',
      '- 为什么维度是 4？'
    ].join('\n')

    const blocks = extractPythonCodeBlocks(originalMd)
    expect(blocks).toHaveLength(1)
    expect(isRunnablePythonScript(blocks[0].code)).toBe(true)
    expect(isRunnablePythonScript('x = 1\nprint(x)')).toBe(false)

    const fixedCode = 'import torch\nx = torch.randn(2, 4)\ny = x + 2\nprint(y.shape)\nprint("fixed")'
    const updated = replacePythonCodeBlockInMarkdown(originalMd, blocks[0].code, fixedCode)
    expect(updated).not.toBeNull()
    expect(updated).toContain('设 $y = W x + b$。')
    expect(updated).toContain('print("fixed")')
    expect(updated).not.toContain('print("broken")')
    expect(updated).toContain('## 推荐追问')
    expect(updated).toContain('为什么维度是 4？')
  })

  it('heals compile syntax error then runtime channel error across rounds and persists final passing code', async () => {
    const phases: string[] = []
    let persistedCode: string | null = null
    let llmRound = 0

    const brokenSyntax = 'import torch\ndef f(:\n  pass\nprint(1)\nprint(2)'
    const brokenRuntime = 'import torch\nx = torch.randn(2, 192, 8, 8)\nconv = torch.nn.Conv2d(256, 64, 3, padding=1)\nprint(conv(x).shape)\nprint("done")'
    const fixedScript = 'import torch\nx = torch.randn(2, 192, 8, 8)\nconv = torch.nn.Conv2d(192, 64, 3, padding=1)\nprint(conv(x).shape)\nprint("done")'

    const res = await verifyAndHealPythonCode({
      pythonPath: 'python',
      code: brokenSyntax,
      sandboxRoot: path.join(tmpRoot, 'sandbox'),
      maxRepairRounds: 3,
      messageId: 'msg-1',
      threadId: 'thread-1',
      onProgress: (ev) => phases.push(`${ev.phase}:${ev.round}`),
      onPersistRepairedCode: (code) => {
        persistedCode = code
        return `wrapped:${code}`
      },
      deps: {
        compileCheck: async ({ code }) =>
          code.includes('def f(:')
            ? {
                ok: false,
                stdout: '',
                stderr: '  File "verify.py", line 2\n    def f(:\n          ^\nSyntaxError: invalid syntax',
                exitCode: 1,
                durationMs: 12
              }
            : { ok: true, stdout: '', stderr: '', exitCode: 0, durationMs: 10 },
        runCode: async ({ code }) =>
          code.includes('Conv2d(256, 64')
            ? {
                ok: false,
                stdout: '',
                stderr:
                  'Traceback (most recent call last):\n  File "verify.py", line 4, in <module>\nRuntimeError: expected input[2, 192, 8, 8] to have 256 channels, but got 192 channels instead',
                exitCode: 1,
                durationMs: 45
              }
            : {
                ok: true,
                stdout: 'torch.Size([2, 64, 8, 8])\ndone',
                stderr: '',
                exitCode: 0,
                durationMs: 52
              },
        callRepairLlm: async (messages) => {
          llmRound++
          expect(messages[1].content).toContain('当前完整代码（带行号）')
          if (llmRound === 1) {
            expect(messages[1].content).toContain('SyntaxError')
            return `\`\`\`python\n${brokenRuntime}\n\`\`\``
          }
          expect(messages[1].content).toContain('256 channels')
          return `\`\`\`python\n${fixedScript}\n\`\`\``
        }
      }
    })

    expect(res.ok).toBe(true)
    expect(res.repaired).toBe(true)
    expect(res.repairRounds).toBe(2)
    expect(res.attempts).toBe(3)
    expect(res.code).toBe(fixedScript)
    expect(persistedCode).toBe(fixedScript)
    expect(res.runResult.stdout).toContain('torch.Size([2, 64, 8, 8])')
    expect(phases).toEqual([
      'compiling:0',
      'repairing:1',
      'compiling:1',
      'running:1',
      'repairing:2',
      'compiling:2',
      'running:2',
      'verified:2'
    ])
  })

  it('stops cleanly without persisting when repair loop exceeds maxRepairRounds or repeats identical error', async () => {
    let persisted = false
    const res = await verifyAndHealPythonCode({
      pythonPath: 'python',
      code: 'import torch\nprint(1/0)\nprint(2)\nprint(3)\nprint(4)',
      sandboxRoot: path.join(tmpRoot, 'sandbox'),
      maxRepairRounds: 3,
      onPersistRepairedCode: () => {
        persisted = true
        return 'should-not-persist'
      },
      deps: {
        compileCheck: async () => ({ ok: true, stdout: '', stderr: '', exitCode: 0, durationMs: 5 }),
        runCode: async () => ({
          ok: false,
          stdout: '',
          stderr: 'ZeroDivisionError: division by zero',
          exitCode: 1,
          durationMs: 8
        }),
        callRepairLlm: async () => '```python\nimport torch\nprint(2/0)\nprint(2)\nprint(3)\nprint(4)\n```'
      }
    })

    expect(res.ok).toBe(false)
    expect(persisted).toBe(false)
    expect(res.repairRounds).toBeLessThanOrEqual(2)
    expect(extractRepairedPythonFromLlm('```python\nprint("ok")\n```')).toBe('print("ok")')
    expect(buildPythonRepairMessages('print(1)', 'Timeout', 'timeout')[1].content).toContain('超时')
  })

  it('defaults autoVerifyPythonCode to true and persists toggle across DB reloads', async () => {
    fs.mkdirSync(tmpRoot, { recursive: true })
    const dbPath = path.join(tmpRoot, 'settings.db')
    const db = new PaperLensDatabase(dbPath)
    await db.init()

    expect(db.getAppSettings().autoVerifyPythonCode).toBe(true)
    db.saveAppSettings({ autoVerifyPythonCode: false })
    expect(db.getAppSettings().autoVerifyPythonCode).toBe(false)
    db.close()

    const reloaded = new PaperLensDatabase(dbPath)
    await reloaded.init()
    expect(reloaded.getAppSettings().autoVerifyPythonCode).toBe(false)
    reloaded.close()
  })
})
