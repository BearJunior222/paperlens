import fs from 'fs'
import path from 'path'
import { spawn, type ChildProcess } from 'child_process'
import { v4 as uuidv4 } from 'uuid'
import type { PythonEnvStatus, PythonRunResult } from '@shared/types'

const MAX_OUTPUT_BYTES = 24 * 1024
const MAX_CAPTURED_IMAGES = 4
const MAX_SINGLE_IMAGE_BYTES = 2 * 1024 * 1024
const IMAGE_EXT_MIME: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp'
}

/**
 * Lightweight zero-overhead sitecustomize hook placed inside each isolated temp run folder.
 * - Does NOT import matplotlib or PIL up front (zero overhead for pure print/tensor scripts).
 * - If the script uses matplotlib (plt.show() or leaves open figures at exit) or PIL Image.show(),
 *   captures figures cleanly to `_charts/` without opening OS popup windows.
 */
const PYTHON_CHART_HOOK_SCRIPT = `
import atexit, os, sys

_CHART_DIR = os.environ.get("PAPERLENS_CHART_DIR", "")
_CAPTURED_COUNT = 0
_MAX_CHARTS = 4

def _next_chart_path():
    global _CAPTURED_COUNT
    if not _CHART_DIR or _CAPTURED_COUNT >= _MAX_CHARTS:
        return None
    _CAPTURED_COUNT += 1
    os.makedirs(_CHART_DIR, exist_ok=True)
    return os.path.join(_CHART_DIR, f"fig_{_CAPTURED_COUNT:02d}.png")

def _apply_mpl_fonts(plt):
    try:
        plt.rcParams["axes.unicode_minus"] = False
        existing = list(plt.rcParams.get("font.sans-serif", []))
        for f in ("Microsoft YaHei", "SimHei", "DejaVu Sans"):
            if f not in existing:
                existing.insert(0, f)
        plt.rcParams["font.sans-serif"] = existing
    except Exception:
        pass

def _save_open_mpl_figures():
    plt = sys.modules.get("matplotlib.pyplot")
    if plt is None:
        return
    try:
        _apply_mpl_fonts(plt)
        fignums = list(plt.get_fignums())
        for num in fignums:
            out_path = _next_chart_path()
            if not out_path:
                break
            fig = plt.figure(num)
            fig.savefig(out_path, dpi=130, bbox_inches="tight", facecolor="white")
        if fignums:
            plt.close("all")
    except Exception:
        pass

def _install_lazy_hooks():
    import builtins
    _orig_import = builtins.__import__
    _mpl_patched = False
    _pil_patched = False

    def _patched_import(name, globals=None, locals=None, fromlist=(), level=0):
        nonlocal _mpl_patched, _pil_patched
        mod = _orig_import(name, globals, locals, fromlist, level)
        if not _mpl_patched and (name == "matplotlib.pyplot" or (name == "matplotlib" and fromlist and "pyplot" in fromlist)):
            plt = sys.modules.get("matplotlib.pyplot")
            if plt is not None:
                _mpl_patched = True
                _apply_mpl_fonts(plt)
                def _hooked_show(*args, **kwargs):
                    _save_open_mpl_figures()
                plt.show = _hooked_show
        if not _pil_patched and (name == "PIL.Image" or (name == "PIL" and fromlist and "Image" in fromlist)):
            pil_img = sys.modules.get("PIL.Image")
            if pil_img is not None and hasattr(pil_img, "Image"):
                _pil_patched = True
                def _hooked_pil_show(self, *args, **kwargs):
                    out_path = _next_chart_path()
                    if out_path:
                        try:
                            self.save(out_path, format="PNG")
                        except Exception:
                            pass
                pil_img.Image.show = _hooked_pil_show
        return mod

    builtins.__import__ = _patched_import

if _CHART_DIR:
    _install_lazy_hooks()
    atexit.register(_save_open_mpl_figures)
`.trimStart()

function collectCapturedImages(runDir: string, chartDir: string): string[] {
  const candidates: Array<{ fullPath: string; mtimeMs: number; mime: string }> = []
  const scanDir = (dir: string) => {
    if (!fs.existsSync(dir)) return
    try {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        if (!entry.isFile()) continue
        const ext = path.extname(entry.name).toLowerCase()
        const mime = IMAGE_EXT_MIME[ext]
        if (!mime) continue
        const fullPath = path.join(dir, entry.name)
        const stat = fs.statSync(fullPath)
        if (stat.size <= 0 || stat.size > MAX_SINGLE_IMAGE_BYTES) continue
        candidates.push({ fullPath, mtimeMs: stat.mtimeMs, mime })
      }
    } catch {
      // Ignore scan errors
    }
  }

  scanDir(chartDir)
  scanDir(runDir)

  candidates.sort((a, b) => a.mtimeMs - b.mtimeMs || a.fullPath.localeCompare(b.fullPath))
  const seen = new Set<string>()
  const dataUrls: string[] = []
  for (const item of candidates) {
    if (dataUrls.length >= MAX_CAPTURED_IMAGES) break
    if (seen.has(item.fullPath)) continue
    seen.add(item.fullPath)
    try {
      const b64 = fs.readFileSync(item.fullPath).toString('base64')
      dataUrls.push(`data:${item.mime};base64,${b64}`)
    } catch {
      // Skip unreadable file
    }
  }
  return dataUrls
}
const activeChildren = new Set<ChildProcess>()

export function hasActivePythonProcesses(): boolean {
  return activeChildren.size > 0
}

const SAFE_PYTHON_ENV_KEYS = [
  'PATH',
  'Path',
  'SYSTEMROOT',
  'SystemRoot',
  'WINDIR',
  'windir',
  'COMSPEC',
  'ComSpec',
  'PATHEXT',
  'OS',
  'NUMBER_OF_PROCESSORS',
  'PROCESSOR_ARCHITECTURE',
  'PROCESSOR_IDENTIFIER',
  'CUDA_VISIBLE_DEVICES',
  'CUDA_PATH',
  'CUDA_HOME',
  'CONDA_PREFIX',
  'CONDA_DEFAULT_ENV',
  'VIRTUAL_ENV',
  'LD_LIBRARY_PATH',
  'LANG',
  'LC_ALL'
] as const

/**
 * Builds a minimal, allowlisted environment for local Python execution so sensitive host
 * credentials (e.g. OPENAI_API_KEY, GITHUB_TOKEN, AWS_*) are never leaked to AI-generated code.
 */
export function buildMinimalPythonEnv(
  baseEnv: NodeJS.ProcessEnv,
  runDir: string,
  extraEnv?: Record<string, string>
): NodeJS.ProcessEnv {
  const safe: NodeJS.ProcessEnv = {}
  for (const key of SAFE_PYTHON_ENV_KEYS) {
    const val = baseEnv[key]
    if (typeof val === 'string' && val.length > 0) {
      safe[key] = val
    }
  }
  safe.TEMP = runDir
  safe.TMP = runDir
  safe.MPLCONFIGDIR = runDir
  safe.PYTHONIOENCODING = 'utf-8'
  safe.PYTHONUTF8 = '1'
  if (extraEnv) {
    for (const [k, v] of Object.entries(extraEnv)) {
      safe[k] = v
    }
  }
  return safe
}

function killChildTree(child: ChildProcess): void {
  const pid = child.pid
  if (process.platform === 'win32' && typeof pid === 'number' && pid > 0) {
    try {
      spawn('taskkill', ['/PID', String(pid), '/T', '/F'], {
        windowsHide: true,
        stdio: 'ignore'
      })
    } catch {
      // Fallback below
    }
  }
  try {
    child.kill('SIGTERM')
  } catch {
    // Ignore already exited child
  }
}

export function cleanupActivePythonProcesses(): void {
  for (const child of activeChildren) {
    killChildTree(child)
  }
  activeChildren.clear()
}

export async function checkPythonEnvironment(pythonPath: string): Promise<PythonEnvStatus> {
  const trimmed = pythonPath.trim()
  if (!trimmed) {
    return { available: false, pythonPath: '', error: '未填写 Python 可执行文件路径' }
  }
  if (path.isAbsolute(trimmed) && !fs.existsSync(trimmed)) {
    return {
      available: false,
      pythonPath: trimmed,
      error: `找不到 Python 可执行文件：${trimmed}`
    }
  }

  const probeCode = [
    'import json, sys, importlib.util',
    'pkgs = ["torch", "numpy", "matplotlib", "sympy", "fitz"]',
    'info = {"version": sys.version.split()[0], "packages": {p: importlib.util.find_spec(p) is not None for p in pkgs}}',
    'print(json.dumps(info))'
  ].join('; ')

  const result = await executeProcess(trimmed, ['-c', probeCode], process.cwd(), 10000)
  if (!result.ok) {
    return {
      available: false,
      pythonPath: trimmed,
      error: result.stderr.trim() || 'Python 探测失败'
    }
  }

  try {
    const parsed = JSON.parse(result.stdout.trim()) as {
      version: string
      packages: Record<string, boolean>
    }
    return {
      available: true,
      pythonPath: trimmed,
      version: parsed.version,
      packages: parsed.packages
    }
  } catch {
    return {
      available: false,
      pythonPath: trimmed,
      error: `无法解析 Python 环境信息：${result.stdout.slice(0, 120)}`
    }
  }
}

export function extractRelevantTraceback(stderr: string, maxChars = 2400): string {
  const trimmed = stderr.trim()
  if (trimmed.length <= maxChars) return trimmed

  const lines = trimmed.split(/\r?\n/)
  // Always keep the tail (actual exception type & message) and any verify.py frames
  const verifyFrameLines: string[] = []
  for (let i = 0; i < lines.length; i++) {
    if (/verify\.py["'],\s*line\s+\d+/i.test(lines[i])) {
      verifyFrameLines.push(lines[i])
      if (i + 1 < lines.length) verifyFrameLines.push(lines[i + 1])
    }
  }
  const headPrefix = '[关键定位帧]\n'
  const tailPrefix = '\n\n[完整报错尾部]\n'
  if (verifyFrameLines.length > 0) {
    const rawHead = verifyFrameLines.join('\n')
    const maxHeadBudget = Math.max(120, Math.floor(maxChars * 0.4))
    const headText = rawHead.length > maxHeadBudget ? rawHead.slice(-maxHeadBudget) : rawHead
    const tailBudget = Math.max(200, maxChars - headPrefix.length - headText.length - tailPrefix.length)
    const tailText = trimmed.slice(-tailBudget)
    return `${headPrefix}${headText}${tailPrefix}${tailText}`.slice(0, maxChars)
  }
  const fallbackPrefix = '[报错前段已省略，保留关键尾部]\n'
  const tailBudget = Math.max(200, maxChars - fallbackPrefix.length)
  return `${fallbackPrefix}${trimmed.slice(-tailBudget)}`.slice(0, maxChars)
}

export function extractFailingLineSnippet(code: string, stderr: string, radius = 8): string {
  const matches = Array.from(stderr.matchAll(/verify\.py["'],\s*line\s+(\d+)/gi))
  if (matches.length === 0) return ''
  const lineNum = Number(matches[matches.length - 1][1])
  if (!Number.isFinite(lineNum) || lineNum < 1) return ''
  const lines = code.split(/\r?\n/)
  const start = Math.max(1, lineNum - radius)
  const end = Math.min(lines.length, lineNum + radius)
  const snippet: string[] = []
  for (let ln = start; ln <= end; ln++) {
    const marker = ln === lineNum ? '>>>' : '   '
    snippet.push(`${marker} ${String(ln).padStart(4, ' ')} | ${lines[ln - 1]}`)
  }
  return snippet.join('\n')
}

export async function compileCheckPythonCode(params: {
  pythonPath: string
  code: string
  sandboxRoot: string
  timeoutMs?: number
}): Promise<PythonRunResult> {
  const { pythonPath, code, sandboxRoot, timeoutMs = 12000 } = params
  const trimmedPath = pythonPath.trim()
  if (!trimmedPath) {
    return {
      ok: false,
      stdout: '',
      stderr: '尚未配置 Python 路径，请在「设置 → 通用 → 环境配置」中配置。',
      exitCode: -1,
      durationMs: 0
    }
  }
  if (path.isAbsolute(trimmedPath) && !fs.existsSync(trimmedPath)) {
    return {
      ok: false,
      stdout: '',
      stderr: `找不到 Python 可执行文件：${trimmedPath}`,
      exitCode: -1,
      durationMs: 0
    }
  }

  fs.mkdirSync(sandboxRoot, { recursive: true })
  const runDir = path.join(sandboxRoot, `compile_${uuidv4().slice(0, 8)}`)
  fs.mkdirSync(runDir, { recursive: true })
  const scriptPath = path.join(runDir, 'verify.py')
  fs.writeFileSync(scriptPath, code, 'utf8')

  try {
    return await executeProcess(trimmedPath, ['-m', 'py_compile', scriptPath], runDir, timeoutMs)
  } finally {
    try {
      fs.rmSync(runDir, { recursive: true, force: true })
    } catch {
      // Ignore cleanup errors
    }
  }
}

export async function runLocalPythonCode(params: {
  pythonPath: string
  code: string
  sandboxRoot: string
  mplConfigDir?: string
  timeoutMs?: number
}): Promise<PythonRunResult> {
  const { pythonPath, code, sandboxRoot, mplConfigDir, timeoutMs = 60000 } = params
  const trimmedPath = pythonPath.trim()
  if (!trimmedPath) {
    return {
      ok: false,
      stdout: '',
      stderr: '尚未配置 Python 路径，请在「设置 → 通用 → 环境配置」中配置。',
      exitCode: -1,
      durationMs: 0
    }
  }
  if (path.isAbsolute(trimmedPath) && !fs.existsSync(trimmedPath)) {
    return {
      ok: false,
      stdout: '',
      stderr: `找不到 Python 可执行文件：${trimmedPath}`,
      exitCode: -1,
      durationMs: 0
    }
  }

  fs.mkdirSync(sandboxRoot, { recursive: true })
  const runDir = path.join(sandboxRoot, `run_${uuidv4().slice(0, 8)}`)
  const chartDir = path.join(runDir, '_charts')
  fs.mkdirSync(chartDir, { recursive: true })
  const effectiveMplConfigDir = mplConfigDir?.trim() || runDir
  if (effectiveMplConfigDir !== runDir) {
    fs.mkdirSync(effectiveMplConfigDir, { recursive: true })
  }
  const scriptPath = path.join(runDir, 'verify.py')
  fs.writeFileSync(scriptPath, code, 'utf8')
  fs.writeFileSync(path.join(runDir, 'sitecustomize.py'), PYTHON_CHART_HOOK_SCRIPT, 'utf8')

  const mergedPyPath = runDir

  try {
    const result = await executeProcess(trimmedPath, ['-u', scriptPath], runDir, timeoutMs, {
      MPLBACKEND: 'Agg',
      MPLCONFIGDIR: effectiveMplConfigDir,
      PAPERLENS_CHART_DIR: chartDir,
      PYTHONPATH: mergedPyPath
    })
    const images = collectCapturedImages(runDir, chartDir)
    return images.length > 0 ? { ...result, images } : result
  } finally {
    try {
      fs.rmSync(runDir, { recursive: true, force: true })
    } catch {
      // Ignore cleanup errors
    }
  }
}

function executeProcess(
  command: string,
  args: string[],
  cwd: string,
  timeoutMs: number,
  extraEnv?: Record<string, string>
): Promise<PythonRunResult> {
  return new Promise((resolve) => {
    const startedAt = Date.now()
    let stdout = ''
    let stderr = ''
    let timedOut = false
    let settled = false

    const child = spawn(command, args, {
      cwd,
      shell: false,
      windowsHide: true,
      env: buildMinimalPythonEnv(process.env, cwd, extraEnv)
    })
    activeChildren.add(child)

    const timer = setTimeout(() => {
      timedOut = true
      killChildTree(child)
    }, timeoutMs)

    const finish = (exitCode: number | null, extraErr?: string) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      activeChildren.delete(child)
      const finalStderr = [stderr, extraErr].filter(Boolean).join('\n').trim()
      resolve({
        ok: !timedOut && exitCode === 0,
        stdout: stdout.trimEnd(),
        stderr: timedOut ? `${finalStderr}\n[执行超时：超过 ${Math.round(timeoutMs / 1000)} 秒已中止]`.trim() : finalStderr,
        exitCode,
        durationMs: Date.now() - startedAt,
        timedOut
      })
    }

    child.stdout.on('data', (chunk: Buffer) => {
      if (stdout.length < MAX_OUTPUT_BYTES) {
        stdout += chunk.toString('utf8')
        if (stdout.length >= MAX_OUTPUT_BYTES) {
          stdout = `${stdout.slice(0, MAX_OUTPUT_BYTES)}\n... [输出已截断]`
        }
      }
    })

    child.stderr.on('data', (chunk: Buffer) => {
      if (stderr.length < MAX_OUTPUT_BYTES) {
        stderr += chunk.toString('utf8')
        if (stderr.length >= MAX_OUTPUT_BYTES) {
          stderr = `${stderr.slice(0, MAX_OUTPUT_BYTES)}\n... [错误输出已截断]`
        }
      }
    })

    child.on('error', (err) => {
      finish(-1, err.message)
    })

    child.on('close', (code) => {
      finish(code)
    })
  })
}
