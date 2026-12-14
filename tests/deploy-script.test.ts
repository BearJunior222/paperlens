import { spawnSync } from 'child_process'
import fs from 'fs'
import os from 'os'
import path from 'path'
import { afterEach, describe, expect, it } from 'vitest'

const isWindows = process.platform === 'win32'
const workspaceRoot = path.resolve(process.cwd())
const scriptPath = path.join(workspaceRoot, 'scripts', 'deploy-desktop.ps1')
const testRoot = path.join(os.homedir(), `.paperlens-deploy-validate-test-${process.pid}`)

function runValidate(targetDir: string): { status: number | null; stdout: string; stderr: string } {
  const res = spawnSync(
    'powershell',
    [
      '-NoProfile',
      '-ExecutionPolicy',
      'Bypass',
      '-File',
      scriptPath,
      '-TargetDir',
      targetDir,
      '-ValidateOnly'
    ],
    { encoding: 'utf8' }
  )
  return {
    status: res.status,
    stdout: res.stdout ?? '',
    stderr: res.stderr ?? ''
  }
}

afterEach(() => {
  if (fs.existsSync(testRoot)) {
    fs.rmSync(testRoot, { recursive: true, force: true })
  }
})

describe.skipIf(!isWindows)('deploy-desktop.ps1 target directory safety guards', () => {
  it('rejects drive roots, system directories, AppData, and workspace paths', () => {
    const forbiddenCases = [
      'C:\\',
      path.join(process.env.SystemRoot || 'C:\\Windows', 'PaperLens'),
      path.join(process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming'), 'PaperLens'),
      path.join(workspaceRoot, 'deploy-here')
    ]

    for (const badDir of forbiddenCases) {
      const res = runValidate(badDir)
      expect(res.status, `Expected rejection for ${badDir}`).not.toBe(0)
    }
  }, 20000)

  it('auto-nests non-empty ordinary folders into a PaperLens subfolder and preserves existing installs in place', () => {
    fs.mkdirSync(testRoot, { recursive: true })

    // 1. Clean new target path -> accepted as-is
    const freshTarget = path.join(testRoot, 'FreshApp')
    const freshRes = runValidate(freshTarget)
    expect(freshRes.status).toBe(0)
    expect(freshRes.stdout).toContain(`VALID_TARGET=${freshTarget}`)
    expect(freshRes.stdout).toContain('AUTO_NESTED=False')

    // 2. Existing non-empty ordinary folder -> safely auto-nested to <dir>\PaperLens
    const occupiedDir = path.join(testRoot, 'MyTools')
    fs.mkdirSync(occupiedDir, { recursive: true })
    fs.writeFileSync(path.join(occupiedDir, 'keep-me.txt'), 'user file')
    const nestedRes = runValidate(occupiedDir)
    expect(nestedRes.status).toBe(0)
    expect(nestedRes.stdout).toContain(`VALID_TARGET=${path.join(occupiedDir, 'PaperLens')}`)
    expect(nestedRes.stdout).toContain('AUTO_NESTED=True')
    expect(fs.existsSync(path.join(occupiedDir, 'keep-me.txt'))).toBe(true)

    // 3. Existing PaperLens installation -> upgraded in-place without double nesting
    const existingInstall = path.join(testRoot, 'ExistingPaperLens')
    fs.mkdirSync(existingInstall, { recursive: true })
    fs.writeFileSync(path.join(existingInstall, 'PaperLens.exe'), 'stub')
    const upgradeRes = runValidate(existingInstall)
    expect(upgradeRes.status).toBe(0)
    expect(upgradeRes.stdout).toContain(`VALID_TARGET=${existingInstall}`)
    expect(upgradeRes.stdout).toContain('AUTO_NESTED=False')
  }, 20000)
})
