<#
.SYNOPSIS
  One-time setup for Token Orchestrator on this computer:
  checks what the pipeline needs, makes the icon, and adds "Token Orchestrator"
  shortcuts to the Desktop and the Start menu. Safe to run again.
  Run:  powershell -NoProfile -ExecutionPolicy Bypass -File install.ps1
#>
$ErrorActionPreference = 'Stop'
$root = $PSScriptRoot
function Report([string]$what, [bool]$ok, [string]$hint) {
    if ($ok) { Write-Host "  [ok]   $what" -ForegroundColor Green }
    else { Write-Host "  [--]   $what  ->  $hint" -ForegroundColor Yellow }
}
Write-Host ''
Write-Host '  Token Orchestrator setup' -ForegroundColor Cyan
Write-Host ''

# what the pipeline uses (the app checks these again every time it opens)
$py = $null
foreach ($c in @(@('python'), @('py', '-3'), @('python3'))) {
    if (-not (Get-Command $c[0] -ErrorAction SilentlyContinue)) { continue }
    $a = @($c | Select-Object -Skip 1)
    try { $v = & $c[0] @a -c 'import sys; print(sys.version_info[0]*100+sys.version_info[1])' 2>$null } catch { continue }
    if ($v -and [int]$v -ge 310) { $py = $c; break }
}
Report 'Python 3.10+' ([bool]$py) 'install from https://www.python.org/downloads/ (tick "Add python.exe to PATH")'
$claude = Join-Path $HOME '.local\bin\claude.exe'
Report 'Claude Code CLI (default planner)' (Test-Path $claude) 'optional if you use another cloud AI as planner (Settings)'
Report 'opencode on PATH (Inkling runtime)' ([bool](Get-Command opencode -ErrorAction SilentlyContinue)) 'npm i -g opencode-ai'
Report 'offload.ps1 (handoff script)' (Test-Path (Join-Path $HOME 'offload\offload.ps1')) 'expected in %USERPROFILE%\offload'
Report 'git' ([bool](Get-Command git -ErrorAction SilentlyContinue)) 'install Git for Windows'
if (-not $py) { Write-Host ''; Write-Host '  Install Python first, then run this again.' -ForegroundColor Yellow; exit 1 }

# icon
$ico = Join-Path $root 'assets\icon.ico'
if (-not (Test-Path $ico)) {
    $a = @($py | Select-Object -Skip 1)
    & $py[0] @a (Join-Path $root 'tools\make_icon.py') | Out-Null
}
Report 'app icon' (Test-Path $ico) 'tools\make_icon.py failed'

# desktop window: Electron (its own Chromium) in desktop\node_modules
$desk = Join-Path $root 'desktop'
$electron = Join-Path $desk 'node_modules\electron\dist\electron.exe'
if (-not (Test-Path $electron) -and (Get-Command npm -ErrorAction SilentlyContinue)) {
    Write-Host '  installing the desktop window (Electron, about 100 MB) ...'
    Push-Location $desk
    try {
        npm install --no-fund --no-audit 2>&1 | Out-Null
        node (Join-Path $desk 'node_modules\electron\install.js') 2>&1 | Out-Null
    } finally { Pop-Location }
}
Report 'desktop window (Electron)' (Test-Path $electron) 'install Node.js 22+ from https://nodejs.org, then run this again (without it the app opens in your browser)'

# shortcuts: the desktop window when it is installed, otherwise the console + browser launcher
$shell = New-Object -ComObject WScript.Shell
$places = @([Environment]::GetFolderPath('Desktop'), (Join-Path ([Environment]::GetFolderPath('Programs')) ''))
foreach ($dir in $places) {
    $lnk = $shell.CreateShortcut((Join-Path $dir 'Token Orchestrator.lnk'))
    if (Test-Path $electron) {
        $lnk.TargetPath = $electron
        $lnk.Arguments = '"' + $desk + '"'
        $lnk.WindowStyle = 1
    } else {
        $lnk.TargetPath = Join-Path $root 'Token Orchestrator.cmd'
        $lnk.Arguments = ''
        $lnk.WindowStyle = 7      # minimized: the server window stays out of the way
    }
    $lnk.WorkingDirectory = $root
    $lnk.IconLocation = "$ico,0"
    $lnk.Description = 'Token Orchestrator: your planner AI + Inkling, live'
    $lnk.Save()
}
Report 'Desktop and Start menu shortcuts' $true ''
Write-Host ''
Write-Host '  Done. Open "Token Orchestrator" from the Desktop or the Start menu.' -ForegroundColor Cyan
Write-Host '  It opens in its own window; closing the window stops the server.'
Write-Host ''
