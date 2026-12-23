<#
.SYNOPSIS
One-click launcher for OpenTender India: starts the local AI backend API (port 8000)
and Vite web dashboard (port 5173) if not already listening, then opens Chrome.
#>

$ErrorActionPreference = "Stop"
Set-Location $PSScriptRoot

$Py = if (Test-Path ".venv\Scripts\python.exe") { Join-Path $PSScriptRoot ".venv\Scripts\python.exe" } else { "python" }
$ApiHealthUrl = "http://127.0.0.1:8000/api/health"
$WebUrl = "http://localhost:5173/"
$WebDir = Join-Path $PSScriptRoot "apps\web"

$apiListening = Get-NetTCPConnection -LocalPort 8000 -State Listen -ErrorAction SilentlyContinue
if (-not $apiListening) {
    Write-Host "Starting OpenTender India LAN API & UI on http://0.0.0.0:8000 ..."
    Start-Process -FilePath "powershell.exe" `
        -ArgumentList "-NoExit", "-Command", "Set-Location '$PSScriptRoot'; & '$Py' cli.py serve-api --host 0.0.0.0 --port 8000" `
        -WorkingDirectory $PSScriptRoot

    $apiDeadline = (Get-Date).AddSeconds(15)
    while ((Get-Date) -lt $apiDeadline) {
        Start-Sleep -Milliseconds 400
        try {
            $resp = Invoke-WebRequest -Uri $ApiHealthUrl -UseBasicParsing -TimeoutSec 2 -ErrorAction Stop
            if ($resp.StatusCode -eq 200) { break }
        } catch {
            # still booting
        }
    }
} else {
    Write-Host "OpenTender India AI API is already running on port 8000"
}

$webListening = Get-NetTCPConnection -LocalPort 5173 -State Listen -ErrorAction SilentlyContinue
if (-not $webListening) {
    Write-Host "Starting OpenTender India web dashboard on $WebUrl ..."
    Start-Process -FilePath "powershell.exe" `
        -ArgumentList "-NoExit", "-Command", "Set-Location '$WebDir'; npm run dev -- --port 5173" `
        -WorkingDirectory $WebDir

    $deadline = (Get-Date).AddSeconds(25)
    while ((Get-Date) -lt $deadline) {
        Start-Sleep -Milliseconds 500
        try {
            $resp = Invoke-WebRequest -Uri $WebUrl -UseBasicParsing -TimeoutSec 2 -ErrorAction Stop
            if ($resp.StatusCode -eq 200) { break }
        } catch {
            # still booting
        }
    }
} else {
    Write-Host "OpenTender India is already running on $WebUrl"
}

$chromeCmd = Get-Command "chrome.exe" -ErrorAction SilentlyContinue
$chromePaths = @(
    "$env:ProgramFiles\Google\Chrome\Application\chrome.exe",
    "${env:ProgramFiles(x86)}\Google\Chrome\Application\chrome.exe",
    "$env:LocalAppData\Google\Chrome\Application\chrome.exe"
)
$chromeExe = if ($chromeCmd) { $chromeCmd.Source } else { $chromePaths | Where-Object { Test-Path $_ } | Select-Object -First 1 }

if ($chromeExe) {
    Start-Process -FilePath $chromeExe -ArgumentList $WebUrl
} else {
    Start-Process -FilePath $WebUrl
}
