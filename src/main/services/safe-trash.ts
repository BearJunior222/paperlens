import { spawn, type ChildProcess } from 'child_process'
import fs from 'fs'

export interface SafeTrashItemResult {
  path: string
  ok: boolean
  error?: string
}

export interface SafeTrashHelperResponse {
  exitCode: number | null
  stdout: string
  stderr: string
  timedOut: boolean
}

export type SafeTrashRunner = (
  paths: string[],
  timeoutMs: number
) => Promise<SafeTrashHelperResponse>

const WINDOWS_TRASH_SCRIPT = [
  "$ErrorActionPreference = 'Stop'",
  'Add-Type -AssemblyName Microsoft.VisualBasic',
  '$raw = [Console]::In.ReadToEnd().Trim()',
  'if ([string]::IsNullOrWhiteSpace($raw)) { Write-Output "[]"; exit 0 }',
  '$json = [System.Text.Encoding]::UTF8.GetString([System.Convert]::FromBase64String($raw))',
  '$parsed = ConvertFrom-Json $json',
  '$paths = @()',
  'if ($parsed -is [System.Array]) { $paths = $parsed } elseif ($null -ne $parsed) { $paths = @($parsed) }',
  '$results = New-Object System.Collections.ArrayList',
  'foreach ($p in $paths) {',
  '  $s = [string]$p',
  '  try {',
  '    if ([System.IO.File]::Exists($s)) {',
  '      [Microsoft.VisualBasic.FileIO.FileSystem]::DeleteFile(',
  '        $s,',
  '        [Microsoft.VisualBasic.FileIO.UIOption]::OnlyErrorDialogs,',
  '        [Microsoft.VisualBasic.FileIO.RecycleOption]::SendToRecycleBin',
  '      )',
  '    } elseif ([System.IO.Directory]::Exists($s)) {',
  '      [Microsoft.VisualBasic.FileIO.FileSystem]::DeleteDirectory(',
  '        $s,',
  '        [Microsoft.VisualBasic.FileIO.UIOption]::OnlyErrorDialogs,',
  '        [Microsoft.VisualBasic.FileIO.RecycleOption]::SendToRecycleBin',
  '      )',
  '    }',
  '    [void]$results.Add(@{ path = $s; ok = $true; error = "" })',
  '  } catch {',
  '    [void]$results.Add(@{ path = $s; ok = $false; error = $_.Exception.Message })',
  '  }',
  '}',
  'Write-Output (ConvertTo-Json -InputObject @($results.ToArray()) -Compress)'
].join('\n')

const WINDOWS_TRASH_ENCODED_COMMAND = Buffer.from(WINDOWS_TRASH_SCRIPT, 'utf16le').toString('base64')

function killProcessTree(child: ChildProcess): void {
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
    // Ignore
  }
}

function runWindowsTrashHelper(
  paths: string[],
  timeoutMs: number
): Promise<SafeTrashHelperResponse> {
  return new Promise((resolve) => {
    let stdout = ''
    let stderr = ''
    let timedOut = false
    let settled = false

    const child = spawn(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-STA', '-EncodedCommand', WINDOWS_TRASH_ENCODED_COMMAND],
      {
        shell: false,
        windowsHide: true,
        stdio: ['pipe', 'pipe', 'pipe']
      }
    )

    const timer = setTimeout(() => {
      timedOut = true
      killProcessTree(child)
    }, timeoutMs)

    const finish = (exitCode: number | null, extraErr?: string) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      const combinedErr = [stderr.trim(), extraErr?.trim()].filter(Boolean).join('\n')
      resolve({
        exitCode,
        stdout: stdout.trim(),
        stderr: timedOut
          ? `${combinedErr}\n移入系统回收站超时（超过 ${Math.round(timeoutMs / 1000)} 秒）`.trim()
          : combinedErr,
        timedOut
      })
    }

    child.stdout?.on('data', (chunk: Buffer) => {
      stdout += chunk.toString('utf8')
    })

    child.stderr?.on('data', (chunk: Buffer) => {
      stderr += chunk.toString('utf8')
    })

    child.on('error', (err) => {
      finish(-1, err.message)
    })

    child.on('close', (code) => {
      finish(code)
    })

    try {
      const payload = Buffer.from(JSON.stringify(paths), 'utf8').toString('base64')
      child.stdin?.write(payload, 'utf8')
      child.stdin?.end()
    } catch (err) {
      finish(-1, err instanceof Error ? err.message : String(err))
    }
  })
}

function parseHelperResults(stdout: string): Map<string, { ok: boolean; error?: string }> {
  const map = new Map<string, { ok: boolean; error?: string }>()
  if (!stdout) return map
  const lines = stdout
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean)
  for (let i = lines.length - 1; i >= 0; i--) {
    try {
      const parsed = JSON.parse(lines[i]) as
        | Array<{ path?: string; ok?: boolean; error?: string }>
        | { path?: string; ok?: boolean; error?: string }
      const list = Array.isArray(parsed) ? parsed : [parsed]
      for (const item of list) {
        if (item && typeof item.path === 'string') {
          map.set(item.path, { ok: Boolean(item.ok), error: item.error || undefined })
        }
      }
      if (map.size > 0) break
    } catch {
      // Try earlier line
    }
  }
  return map
}

/**
 * Moves one or more files/directories into the OS Recycle Bin safely.
 *
 * On Windows, NEVER invokes Electron's in-process `shell.trashItem()` (which loads third-party
 * Shell Extension / SyncDisk hook DLLs like `winhook64.dll` directly into PaperLens.exe and can
 * crash the entire Electron main process with 0xc0000005 on batch deletes). Instead executes in
 * an isolated short-lived STA child process and reconciles actual disk presence after exit.
 */
export async function trashFilesSafely(
  filePaths: string[],
  options?: {
    platform?: NodeJS.Platform
    windowsRunner?: SafeTrashRunner
    nonWindowsTrashItem?: (fullPath: string) => Promise<void>
    existsSync?: (fullPath: string) => boolean
  }
): Promise<SafeTrashItemResult[]> {
  const uniquePaths = Array.from(
    new Set(filePaths.filter((p) => typeof p === 'string' && p.trim().length > 0))
  )
  if (uniquePaths.length === 0) return []

  const platform = options?.platform ?? process.platform
  const exists = options?.existsSync ?? fs.existsSync

  if (platform !== 'win32') {
    const trashOne =
      options?.nonWindowsTrashItem ??
      (async (fullPath: string) => {
        // eslint-disable-next-line @typescript-eslint/no-require-imports
        const electron = require('electron') as typeof import('electron')
        await electron.shell.trashItem(fullPath)
      })
    const results: SafeTrashItemResult[] = []
    for (const p of uniquePaths) {
      if (!exists(p)) {
        results.push({ path: p, ok: true })
        continue
      }
      try {
        await trashOne(p)
        results.push({ path: p, ok: true })
      } catch (err) {
        results.push({
          path: p,
          ok: false,
          error: err instanceof Error ? err.message : String(err)
        })
      }
    }
    return results
  }

  const runner = options?.windowsRunner ?? runWindowsTrashHelper
  const resultMap = new Map<string, SafeTrashItemResult>()
  let remaining = uniquePaths.filter((p) => {
    if (!exists(p)) {
      resultMap.set(p, { path: p, ok: true })
      return false
    }
    return true
  })

  // Retry remaining untouched files only when an out-of-process hook crash terminated the helper
  // mid-batch after making progress (bounded to avoid infinite loops).
  const maxPasses = Math.min(remaining.length + 1, 6)
  for (let pass = 0; pass < maxPasses && remaining.length > 0; pass++) {
    const timeoutMs = Math.min(60_000, 15_000 + remaining.length * 1_500)
    const run = await runner(remaining, timeoutMs)
    const reported = parseHelperResults(run.stdout)

    const stillOnDisk: string[] = []
    let progressed = 0

    for (const p of remaining) {
      if (!exists(p)) {
        resultMap.set(p, { path: p, ok: true })
        progressed += 1
        continue
      }
      const rep = reported.get(p)
      if (rep && !rep.ok) {
        resultMap.set(p, {
          path: p,
          ok: false,
          error: rep.error || '移入 Windows 回收站失败'
        })
        continue
      }
      stillOnDisk.push(p)
    }

    const crashedAbnormally = run.timedOut || (run.exitCode !== 0 && run.exitCode !== null)
    if (stillOnDisk.length === 0) {
      remaining = []
      break
    }

    if (crashedAbnormally && progressed > 0 && pass + 1 < maxPasses) {
      // Helper crashed mid-batch after successfully moving earlier file(s); retry remaining files in a fresh helper
      remaining = stillOnDisk
      continue
    }

    const fallbackReason =
      run.stderr ||
      (run.timedOut
        ? '移入 Windows 回收站超时'
        : run.exitCode !== 0
          ? `系统回收站子进程异常退出（代码 ${run.exitCode}，可能由第三方网盘/同步盘 Shell 扩展引起）`
          : '文件未能移入 Windows 回收站')

    for (const p of stillOnDisk) {
      resultMap.set(p, {
        path: p,
        ok: false,
        error: fallbackReason
      })
    }
    remaining = []
  }

  return uniquePaths.map(
    (p) => resultMap.get(p) ?? { path: p, ok: false, error: '移入 Windows 回收站失败' }
  )
}

export async function trashFileSafely(
  filePath: string,
  options?: Parameters<typeof trashFilesSafely>[1]
): Promise<void> {
  const [res] = await trashFilesSafely([filePath], options)
  if (res && !res.ok) {
    throw new Error(res.error || '移入系统回收站失败')
  }
}
