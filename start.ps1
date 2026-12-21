<#
.SYNOPSIS
  Start Token Orchestrator. The server picks a free port (8777 or the next free one)
  and opens the browser itself; if it is already running, it just opens it.
  Close this window (or press Ctrl+C) to stop the server.
#>
param([int]$Port = 0, [string]$Python = '')
$ErrorActionPreference = 'Stop'
$Host.UI.RawUI.WindowTitle = 'Token Orchestrator'
if ($Port) { $env:TOKEN_ORCHESTRATOR_PORT = "$Port" }

function Find-Python {
    # first interpreter that is Python 3.10 or newer: python, py -3, python3
    foreach ($c in @(@('python'), @('py', '-3'), @('python3'))) {
        if (-not (Get-Command $c[0] -ErrorAction SilentlyContinue)) { continue }
        $exeArgs = @($c | Select-Object -Skip 1)
        try { $v = & $c[0] @exeArgs -c 'import sys; print(sys.version_info[0]*100+sys.version_info[1])' 2>$null } catch { continue }
        if ($v -and [int]$v -ge 310) { return , $c }
    }
    return $null
}

$cmd = if ($Python) { , @($Python) } else { Find-Python }
if (-not $cmd) {
    Write-Host ''
    Write-Host '  Token Orchestrator needs Python 3.10 or newer.' -ForegroundColor Yellow
    Write-Host '  Install it from https://www.python.org/downloads/ (tick "Add python.exe to PATH"),'
    Write-Host '  then start Token Orchestrator again.'
    Write-Host ''
    Read-Host '  Press Enter to close'
    exit 1
}
$exeArgs = @($cmd | Select-Object -Skip 1)
& $cmd[0] @exeArgs (Join-Path $PSScriptRoot 'server.py')
if ($LASTEXITCODE) {
    Write-Host ''
    Write-Host "  The server stopped with exit code $LASTEXITCODE (see the messages above)." -ForegroundColor Yellow
    Read-Host '  Press Enter to close'
}
