param(
  [string]$TargetDir = '',
  [switch]$NoShortcut,
  [switch]$ValidateOnly
)

$ErrorActionPreference = 'Stop'

$workspaceRoot = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path

function Normalize-FullPath {
  param([Parameter(Mandatory = $true)][string]$RawPath)
  $trimmed = $RawPath.Trim().Trim('"').Trim("'")
  if ([string]::IsNullOrWhiteSpace($trimmed)) {
    throw '部署目录不能为空。'
  }
  $expanded = [Environment]::ExpandEnvironmentVariables($trimmed)
  $full = [System.IO.Path]::GetFullPath($expanded)
  $root = [System.IO.Path]::GetPathRoot($full)
  if ($full.Length -gt $root.Length) {
    $full = $full.TrimEnd('\', '/')
  }
  return $full
}

function Test-PathEqualOrChild {
  param(
    [Parameter(Mandatory = $true)][string]$Candidate,
    [Parameter(Mandatory = $true)][string]$BaseDir
  )
  if ([string]::IsNullOrWhiteSpace($BaseDir)) { return $false }
  $normCand = $Candidate.TrimEnd('\', '/')
  $normBase = ([System.IO.Path]::GetFullPath($BaseDir)).TrimEnd('\', '/')
  if ($normCand.Equals($normBase, [System.StringComparison]::OrdinalIgnoreCase)) {
    return $true
  }
  return $normCand.StartsWith("$normBase\", [System.StringComparison]::OrdinalIgnoreCase)
}

function Test-DirectoryWritableProbe {
  param([Parameter(Mandatory = $true)][string]$DirPath)
  $probeTarget = $DirPath
  while (-not (Test-Path -LiteralPath $probeTarget)) {
    $parent = Split-Path -Path $probeTarget -Parent
    if ([string]::IsNullOrWhiteSpace($parent) -or $parent -eq $probeTarget) {
      throw "目标路径所在的驱动器或父目录不存在：$DirPath"
    }
    $probeTarget = $parent
  }

  $probeFile = Join-Path $probeTarget ".paperlens-write-probe-$PID.tmp"
  try {
    [System.IO.File]::WriteAllText($probeFile, 'ok')
    Remove-Item -LiteralPath $probeFile -Force -ErrorAction SilentlyContinue
  } catch {
    throw "目标目录没有写入权限：$DirPath`n请改用可写目录（例如 D:\PaperLens 或用户目录下的专用子目录），脚本不会回退写入 AppData 等系统目录。"
  }
}

function Resolve-SafeDeployTarget {
  param([Parameter(Mandatory = $true)][string]$RawTargetDir)

  $full = Normalize-FullPath -RawPath $RawTargetDir
  $root = [System.IO.Path]::GetPathRoot($full)

  # 1. Reject bare drive roots (e.g. C:\, D:\)
  if ($full.TrimEnd('\', '/').Equals($root.TrimEnd('\', '/'), [System.StringComparison]::OrdinalIgnoreCase)) {
    throw "禁止直接部署到磁盘根目录：$full`n请指定一个独立子目录（例如 $($root)PaperLens）。"
  }

  # 2. Reject OS / system / user-profile cache directories (and their descendants)
  $forbiddenSubtreeDirs = @(
    @{ Path = $env:SystemRoot; Label = 'Windows 系统目录' },
    @{ Path = $env:ProgramFiles; Label = 'Program Files 目录' },
    @{ Path = ${env:ProgramFiles(x86)}; Label = 'Program Files (x86) 目录' },
    @{ Path = $env:ProgramData; Label = 'ProgramData 系统目录' },
    @{ Path = $env:APPDATA; Label = 'AppData\Roaming 系统目录' },
    @{ Path = $env:LOCALAPPDATA; Label = 'AppData\Local 系统目录' },
    @{ Path = [System.IO.Path]::GetTempPath(); Label = '系统临时目录 (TEMP)' },
    @{ Path = $workspaceRoot; Label = '当前源码仓库目录' }
  )

  foreach ($entry in $forbiddenSubtreeDirs) {
    if ($entry.Path -and (Test-PathEqualOrChild -Candidate $full -BaseDir $entry.Path)) {
      throw "禁止部署到 $($entry.Label) 内：$full`n请选择独立的可写目录（例如 D:\PaperLens），避免污染系统目录或破坏源码仓库。"
    }
  }

  # 3. Reject exact sensitive user folders (exact match only; dedicated subfolders like %USERPROFILE%\PaperLens remain allowed)
  $forbiddenExactDirs = @(
    $env:USERPROFILE,
    [Environment]::GetFolderPath('Desktop'),
    [Environment]::GetFolderPath('MyDocuments'),
    (Join-Path $env:USERPROFILE 'Downloads')
  )
  foreach ($exactDir in $forbiddenExactDirs) {
    if ($exactDir) {
      $normExact = ([System.IO.Path]::GetFullPath($exactDir)).TrimEnd('\', '/')
      if ($full.TrimEnd('\', '/').Equals($normExact, [System.StringComparison]::OrdinalIgnoreCase)) {
        throw "禁止直接部署到该根目录：$full`n请使用专用子目录（例如 $(Join-Path $normExact 'PaperLens')）。"
      }
    }
  }

  # 4. Protect existing non-empty ordinary directories from accidental file loss
  $autoNested = $false
  if (Test-Path -LiteralPath $full) {
    $isExistingInstall =
      (Test-Path -LiteralPath (Join-Path $full 'PaperLens.exe')) -or
      (Test-Path -LiteralPath (Join-Path $full 'data\paperlens.db'))
    if (-not $isExistingInstall) {
      $existingItems = @(Get-ChildItem -LiteralPath $full -Force -ErrorAction SilentlyContinue)
      if ($existingItems.Count -gt 0) {
        $full = Join-Path $full 'PaperLens'
        $autoNested = $true
      }
    }
  }

  # 5. Pre-flight write permission check
  Test-DirectoryWritableProbe -DirPath $full

  return [PSCustomObject]@{
    Path       = $full
    AutoNested = $autoNested
  }
}

function Get-DefaultSuggestedTargetDir {
  if (Test-Path -LiteralPath 'D:\software\PaperLens\PaperLens.exe') {
    return 'D:\software\PaperLens'
  }
  $wsRoot = [System.IO.Path]::GetPathRoot($workspaceRoot)
  if ($wsRoot -and (-not $wsRoot.StartsWith('C:', [System.StringComparison]::OrdinalIgnoreCase))) {
    return (Join-Path $wsRoot 'PaperLens')
  }
  if (Test-Path -LiteralPath 'D:\') {
    return 'D:\PaperLens'
  }
  return (Join-Path $env:USERPROFILE 'PaperLens')
}

function Show-FolderPickerDialog {
  param([string]$InitialPath = '')
  try {
    Add-Type -AssemblyName System.Windows.Forms | Out-Null
    $dialog = New-Object System.Windows.Forms.FolderBrowserDialog
    $dialog.Description = '请选择「诡计之神熊二大人教你读论文 (PaperLens)」的部署目录（数据将严格保存在该目录内）'
    $dialog.ShowNewFolderButton = $true
    if ($InitialPath -and (Test-Path -LiteralPath $InitialPath)) {
      $dialog.SelectedPath = $InitialPath
    }
    $result = $dialog.ShowDialog()
    if ($result -eq [System.Windows.Forms.DialogResult]::OK -and -not [string]::IsNullOrWhiteSpace($dialog.SelectedPath)) {
      return $dialog.SelectedPath
    }
    return $null
  } catch {
    Write-Host "  (当前终端环境无法打开图形目录选择框，请直接输入路径)"
    return $null
  }
}

$isInteractive = [Environment]::UserInteractive -and (-not [Console]::IsInputRedirected)
$createShortcut = -not $NoShortcut.IsPresent
$resolvedTarget = $null

if (-not [string]::IsNullOrWhiteSpace($TargetDir)) {
  $resolvedTarget = Resolve-SafeDeployTarget -RawTargetDir $TargetDir
} elseif ($ValidateOnly.IsPresent -or (-not $isInteractive)) {
  $resolvedTarget = Resolve-SafeDeployTarget -RawTargetDir (Get-DefaultSuggestedTargetDir)
} else {
  $suggested = Get-DefaultSuggestedTargetDir
  Write-Host ''
  Write-Host '=== 选择部署目录（零系统目录污染，全部数据仅存放在所选目录内）==='
  Write-Host "  建议目录：$suggested"
  Write-Host '  - 直接按 [Enter] 使用建议目录'
  Write-Host '  - 输入自定义路径（例如 E:\Apps\PaperLens）'
  Write-Host '  - 输入 b 弹出 Windows 文件夹选择框'

  while ($null -eq $resolvedTarget) {
    $rawInput = Read-Host '请输入部署目录 [Enter 使用默认 / b 弹窗选择]'
    $choice = if ($null -eq $rawInput) { '' } else { $rawInput.Trim() }
    if ([string]::IsNullOrWhiteSpace($choice)) {
      $choice = $suggested
    } elseif ($choice -match '^(b|browse)$') {
      $picked = Show-FolderPickerDialog -InitialPath (Split-Path -Path $suggested -Parent)
      if ([string]::IsNullOrWhiteSpace($picked)) {
        Write-Host '  已取消弹窗选择，请重新输入路径或按 Ctrl+C 退出。'
        continue
      }
      $choice = $picked
    }

    try {
      $resolvedTarget = Resolve-SafeDeployTarget -RawTargetDir $choice
    } catch {
      Write-Host "  [目录不可用] $($_.Exception.Message)" -ForegroundColor Yellow
    }
  }

  if (-not $NoShortcut.IsPresent) {
    $shortcutAnswer = Read-Host '是否在桌面创建 PaperLens 快捷方式？[Y/n] (回车默认创建)'
    if ($shortcutAnswer -and ($shortcutAnswer.Trim() -match '^(n|no)$')) {
      $createShortcut = $false
    }
  }
}

$TargetDir = $resolvedTarget.Path
if ($resolvedTarget.AutoNested) {
  Write-Host "  检测到所选目录非空，为保护原有文件已自动调整至子目录：$TargetDir"
}

if ($ValidateOnly.IsPresent) {
  Write-Output "VALID_TARGET=$TargetDir"
  Write-Output "AUTO_NESTED=$($resolvedTarget.AutoNested)"
  exit 0
}

$cacheRoot = Join-Path $workspaceRoot '.electron-cache'
$builderCache = Join-Path $cacheRoot 'builder'
$npmCache = Join-Path $workspaceRoot '.npm-cache'
$buildTmp = Join-Path $workspaceRoot '.deploy-tmp'

# Snapshot caller's environment variables so we restore them cleanly on exit (zero host/system pollution)
$envSnapshot = @{
  TEMP                   = $env:TEMP
  TMP                    = $env:TMP
  ELECTRON_CACHE         = $env:ELECTRON_CACHE
  ELECTRON_BUILDER_CACHE = $env:ELECTRON_BUILDER_CACHE
  npm_config_cache       = $env:npm_config_cache
  XDG_CACHE_HOME         = $env:XDG_CACHE_HOME
}

try {
  New-Item -ItemType Directory -Force -Path $cacheRoot, $builderCache, $npmCache, $buildTmp | Out-Null

  # Redirect ALL build/packaging temp files & caches strictly inside workspace (zero system TEMP/AppData pollution)
  $env:TEMP = $buildTmp
  $env:TMP = $buildTmp
  $env:ELECTRON_CACHE = $cacheRoot
  $env:ELECTRON_BUILDER_CACHE = $builderCache
  $env:npm_config_cache = $npmCache
  $env:XDG_CACHE_HOME = $cacheRoot

  Write-Host "[1/5] Verifying brand guard & generating application icon..."
  node (Join-Path $workspaceRoot 'scripts\verify-xionger-guard.mjs')
  if ($LASTEXITCODE -ne 0) { throw "Brand guard verification failed." }
  node (Join-Path $workspaceRoot 'scripts\generate-icon.mjs')
  if ($LASTEXITCODE -ne 0) { throw "Icon generation failed." }

  Write-Host "[2/5] Building production bundles (electron-vite build)..."
  Push-Location $workspaceRoot
  try {
    if (-not (Test-Path -LiteralPath (Join-Path $workspaceRoot 'node_modules\electron\dist\electron.exe'))) {
      Write-Host "  Fetching Electron runtime binary into node_modules/electron/dist..."
      & node (Join-Path $workspaceRoot 'node_modules\electron\install.js')
      if ($LASTEXITCODE -ne 0) { throw "Electron runtime download failed." }
    }

    & npx electron-vite build
    if ($LASTEXITCODE -ne 0) { throw "electron-vite build failed." }

    Write-Host "[3/5] Packaging Windows desktop app (electron-builder --win --dir)..."
    & npx electron-builder --win --dir
    if ($LASTEXITCODE -ne 0) { throw "electron-builder failed." }
  } finally {
    Pop-Location
  }

  $sourceDir = Join-Path $workspaceRoot 'release\win-unpacked'
  if (-not (Test-Path -LiteralPath (Join-Path $sourceDir 'PaperLens.exe'))) {
    throw "Expected packaged executable not found at $sourceDir\PaperLens.exe"
  }

  Write-Host "[4/5] Deploying to $TargetDir (preserving existing data/)..."
  # Stop running PaperLens from TargetDir if active so files can be updated cleanly
  Get-Process -Name 'PaperLens' -ErrorAction SilentlyContinue | ForEach-Object {
    try {
      if ($_.Path -and $_.Path.StartsWith($TargetDir, [System.StringComparison]::OrdinalIgnoreCase)) {
        Write-Host "  Stopping running PaperLens process (PID $($_.Id))..."
        Stop-Process -Id $_.Id -Force
        Start-Sleep -Milliseconds 600
      }
    } catch {}
  }

  New-Item -ItemType Directory -Force -Path $TargetDir | Out-Null

  # Stage & validate new build in an isolated sibling folder inside TargetDir before touching the active install
  $stagingDir = Join-Path $TargetDir '.staging-new'
  $rollbackDir = Join-Path $TargetDir '.rollback-prev'
  $manifestPath = Join-Path $TargetDir '.install-manifest.json'

  foreach ($staleDir in @($stagingDir, $rollbackDir)) {
    if (Test-Path -LiteralPath $staleDir) {
      Remove-Item -LiteralPath $staleDir -Recurse -Force
    }
  }
  New-Item -ItemType Directory -Force -Path $stagingDir | Out-Null

  # Copy newly built application files into stagingDir first
  Get-ChildItem -LiteralPath $sourceDir -Force | ForEach-Object {
    Copy-Item -LiteralPath $_.FullName -Destination (Join-Path $stagingDir $_.Name) -Recurse -Force
  }

  # Prune unused Electron locales (keep only zh-CN and en-US) and non-essential Chromium license dump inside stagingDir
  $localesDir = Join-Path $stagingDir 'locales'
  if (Test-Path -LiteralPath $localesDir) {
    Get-ChildItem -LiteralPath $localesDir -File | Where-Object { $_.Name -notin @('zh-CN.pak', 'en-US.pak') } | Remove-Item -Force
  }
  foreach ($trimFile in @('LICENSES.chromium.html', 'resources\default_app.asar')) {
    $fullTrim = Join-Path $stagingDir $trimFile
    if (Test-Path -LiteralPath $fullTrim) {
      Remove-Item -LiteralPath $fullTrim -Force
    }
  }

  # Validate staged bundle integrity before swapping active installation
  foreach ($requiredRel in @('PaperLens.exe', 'resources\app.asar')) {
    $reqPath = Join-Path $stagingDir $requiredRel
    if (-not (Test-Path -LiteralPath $reqPath) -or ((Get-Item -LiteralPath $reqPath).Length -le 0)) {
      throw "Staged deployment failed integrity check: missing or empty $requiredRel"
    }
  }

  # Apply Windows native lossless NTFS LZX compression inside stagingDir (never touching data/ or user files)
  Write-Host "  Applying lossless NTFS LZX compression to staged runtime binaries (preserving data/)..."
  try {
    Get-ChildItem -LiteralPath $stagingDir -File -ErrorAction SilentlyContinue | ForEach-Object {
      & compact.exe /c /exe:lzx $_.FullName *> $null
    }
    foreach ($subDir in @('resources', 'locales')) {
      $subPath = Join-Path $stagingDir $subDir
      if (Test-Path -LiteralPath $subPath) {
        Push-Location -LiteralPath $subPath
        try {
          & compact.exe /c /s /exe:lzx *> $null
        } finally {
          Pop-Location
        }
      }
    }
  } catch {
    Write-Host "  (Skipped NTFS LZX compression on this volume)"
  }

  $newManagedNames = @(Get-ChildItem -LiteralPath $stagingDir -Force | ForEach-Object { $_.Name })

  # Determine previous install-managed entries (prefer .install-manifest.json; fallback to known runtime entries)
  $knownLegacyManaged = @(
    'PaperLens.exe', 'resources', 'locales', 'chrome_100_percent.pak', 'chrome_200_percent.pak',
    'd3dcompiler_47.dll', 'ffmpeg.dll', 'icudtl.dat', 'libEGL.dll', 'libGLESv2.dll',
    'LICENSE.electron.txt', 'LICENSES.chromium.html', 'resources.pak', 'snapshot_blob.bin',
    'v8_context_snapshot.bin', 'vk_swiftshader.dll', 'vk_swiftshader_icd.json', 'vulkan-1.dll', 'version'
  )
  $oldManagedNames = @()
  if (Test-Path -LiteralPath $manifestPath) {
    try {
      $manifestObj = Get-Content -LiteralPath $manifestPath -Raw -Encoding UTF8 | ConvertFrom-Json
      if ($manifestObj.managedEntries) {
        $oldManagedNames = @($manifestObj.managedEntries)
      }
    } catch {
      $oldManagedNames = @()
    }
  }
  $entriesToReplace = @($oldManagedNames + $knownLegacyManaged + $newManagedNames | Where-Object {
    $_ -and ($_ -ne 'data') -and ($_ -ne '.staging-new') -and ($_ -ne '.rollback-prev') -and ($_ -ne '.install-manifest.json')
  } | Select-Object -Unique)

  # Manifest-scoped atomic swap with automatic rollback on failure (preserves data/ and any user-placed files)
  New-Item -ItemType Directory -Force -Path $rollbackDir | Out-Null
  $movedToRollback = @()
  $movedToLive = @()
  try {
    foreach ($name in $entriesToReplace) {
      $existingPath = Join-Path $TargetDir $name
      if (Test-Path -LiteralPath $existingPath) {
        Move-Item -LiteralPath $existingPath -Destination (Join-Path $rollbackDir $name) -Force
        $movedToRollback += $name
      }
    }
    foreach ($name in $newManagedNames) {
      Move-Item -LiteralPath (Join-Path $stagingDir $name) -Destination (Join-Path $TargetDir $name) -Force
      $movedToLive += $name
    }
    $manifestPayload = @{
      schemaVersion  = 1
      updatedAt      = (Get-Date).ToString('o')
      managedEntries = $newManagedNames
    } | ConvertTo-Json -Depth 4
    [System.IO.File]::WriteAllText($manifestPath, $manifestPayload, [System.Text.UTF8Encoding]::new($false))
  } catch {
    Write-Host "  [Rollback] Deployment swap failed ($($_.Exception.Message)); restoring previous version..." -ForegroundColor Yellow
    foreach ($name in $movedToLive) {
      $livePath = Join-Path $TargetDir $name
      if (Test-Path -LiteralPath $livePath) {
        Remove-Item -LiteralPath $livePath -Recurse -Force -ErrorAction SilentlyContinue
      }
    }
    foreach ($name in $movedToRollback) {
      $backupPath = Join-Path $rollbackDir $name
      if (Test-Path -LiteralPath $backupPath) {
        Move-Item -LiteralPath $backupPath -Destination (Join-Path $TargetDir $name) -Force -ErrorAction SilentlyContinue
      }
    }
    throw
  } finally {
    foreach ($tempSwapDir in @($stagingDir, $rollbackDir)) {
      if (Test-Path -LiteralPath $tempSwapDir) {
        Remove-Item -LiteralPath $tempSwapDir -Recurse -Force -ErrorAction SilentlyContinue
      }
    }
  }

  # First-time non-destructive migration of existing .app-data/ into TargetDir\data\
  $dataDir = Join-Path $TargetDir 'data'
  New-Item -ItemType Directory -Force -Path $dataDir | Out-Null
  $devDataRoot = Join-Path $workspaceRoot '.app-data'
  $targetDb = Join-Path $dataDir 'paperlens.db'
  $devDb = Join-Path $devDataRoot 'paperlens.db'

  if ((-not (Test-Path -LiteralPath $targetDb)) -and (Test-Path -LiteralPath $devDb)) {
    Write-Host "  First deployment detected: copying existing library & model settings from .app-data/ -> $dataDir"
    Copy-Item -LiteralPath $devDb -Destination $targetDb -Force
    foreach ($sub in @('library', 'backups', 'extensions')) {
      $srcSub = Join-Path $devDataRoot $sub
      if (Test-Path -LiteralPath $srcSub) {
        Copy-Item -LiteralPath $srcSub -Destination (Join-Path $dataDir $sub) -Recurse -Force
      }
    }
  }

  $exePath = Join-Path $TargetDir 'PaperLens.exe'
  $shortcutPath = $null

  if ($createShortcut) {
    Write-Host "[5/5] Creating Desktop shortcut 'PaperLens'..."
    $desktopDir = [Environment]::GetFolderPath('Desktop')
    $shortcutPath = Join-Path $desktopDir 'PaperLens.lnk'
    $iconPath = Join-Path $TargetDir 'resources\icon.ico'

    $wsh = New-Object -ComObject WScript.Shell
    $shortcut = $wsh.CreateShortcut($shortcutPath)
    $shortcut.TargetPath = $exePath
    $shortcut.WorkingDirectory = $TargetDir
    if (Test-Path -LiteralPath $iconPath) {
      $shortcut.IconLocation = "$iconPath,0"
    } else {
      $shortcut.IconLocation = "$exePath,0"
    }
    $shortcut.Description = '诡计之神熊二大人教你读论文'
    $shortcut.Save()
  } else {
    Write-Host "[5/5] Skipped Desktop shortcut (-NoShortcut / user choice)."
  }

  Write-Host ""
  Write-Host "Done! Deployed PaperLens desktop client:"
  Write-Host "  App:      $exePath"
  Write-Host "  Data:     $dataDir (zero system-directory pollution)"
  if ($shortcutPath) {
    Write-Host "  Shortcut: $shortcutPath"
  } else {
    Write-Host "  Shortcut: (skipped)"
  }
} finally {
  # Restore caller's original environment variables
  foreach ($key in $envSnapshot.Keys) {
    $origVal = $envSnapshot[$key]
    if ([string]::IsNullOrEmpty($origVal)) {
      Remove-Item "Env:$key" -ErrorAction SilentlyContinue
    } else {
      Set-Item "Env:$key" -Value $origVal
    }
  }

  # Always clean temporary build staging directories & caches inside workspace (even on failure)
  foreach ($tempDir in @(
    (Join-Path $workspaceRoot 'release'),
    (Join-Path $workspaceRoot 'out'),
    $buildTmp,
    $npmCache,
    $cacheRoot
  )) {
    if (Test-Path -LiteralPath $tempDir) {
      Remove-Item -LiteralPath $tempDir -Recurse -Force -ErrorAction SilentlyContinue
    }
  }
}
