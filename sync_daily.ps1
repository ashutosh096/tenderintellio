<#
.SYNOPSIS
Silent, non-interactive 11:00 PM daily sync for OpenTender India:
- Fetches National, State, and PSU HTTP portals concurrently (concurrency=5, adaptive 20->15->10->5->2, early-stop)
- Fetches Group 4 portals via silent headless Chrome (gem_browser uses 3 concurrent headless tabs)
- Extracts full PDFs & evidence_chunks for EHM-relevant tenders (fit_score >= 60 or starred)
- Preserves all closed/historical tenders in TenderStore & SQLite (retention=90d); cleans only orphaned shards
- Validates store, builds search & SQLite indexes (auto-reloaded on port 8000), publishes public data & daily brief
#>

param(
    [switch]$QuickCheck
)

$ErrorActionPreference = "Continue"
Set-Location $PSScriptRoot

$LogDir = Join-Path $PSScriptRoot "data\logs"
New-Item -ItemType Directory -Force -Path $LogDir | Out-Null

# Rotate logs older than 30 days
$Cutoff = (Get-Date).AddDays(-30)
Get-ChildItem -Path $LogDir -Filter "sync_*.log" -ErrorAction SilentlyContinue |
    Where-Object { $_.LastWriteTime -lt $Cutoff } |
    Remove-Item -Force -ErrorAction SilentlyContinue

$DateStamp = Get-Date -Format "yyyy-MM-dd"
$LogFile = Join-Path $LogDir "sync_$DateStamp.log"

function Write-SyncLog {
    param([string]$Message)
    $ts = Get-Date -Format "yyyy-MM-dd HH:mm:ss"
    $line = "[$ts] $Message"
    Add-Content -Path $LogFile -Value $line -Encoding UTF8
    if ([Environment]::UserInteractive -and -not $env:NO_SYNC_CONSOLE) {
        Write-Host $line
    }
}

$Py = if (Test-Path ".venv\Scripts\python.exe") { (Resolve-Path ".venv\Scripts\python.exe").Path } else { "python" }

function Invoke-PyStep {
    param(
        [string]$Label,
        [string[]]$PyArgs,
        [switch]$Fatal
    )
    Write-SyncLog "START $Label ($($PyArgs -join ' '))"
    $output = & $Py @PyArgs 2>&1
    $code = $LASTEXITCODE
    foreach ($ln in $output) {
        Add-Content -Path $LogFile -Value ("  " + [string]$ln) -Encoding UTF8
    }
    if ($code -ne 0) {
        Write-SyncLog "WARN  $Label exited with code $code"
        if ($Fatal) {
            throw "$Label failed with exit code $code"
        }
    } else {
        Write-SyncLog "DONE  $Label"
    }
}

if ($QuickCheck) {
    $LIMIT_GEM    = 10
    $LIMIT_HTTP   = 10
    $LIMIT_GEPNIC = 10
    $LIMIT_AGENCY = 10
    $LIMIT_PDF    = 10
    $BrowserSources = @("gem_browser")
} else {
    $LIMIT_GEM    = 500
    $LIMIT_HTTP   = 20
    $LIMIT_GEPNIC = 20
    $LIMIT_AGENCY = 20
    $LIMIT_PDF    = 60
    $BrowserSources = @(
        "gem_browser", "up_browser", "central_browser", "defproc_browser",
        "bee_browser", "niti_browser", "ndma_browser", "cgwb_browser"
    )
}

Write-SyncLog "=== OpenTender Daily Sync started (QuickCheck=$QuickCheck) ==="

# 1/7 Concurrent HTTP Fetch across active National, State & PSU portals
if ($QuickCheck) {
    foreach ($src in @("niua_tenders", "mahagenco_notices")) {
        Invoke-PyStep -Label "fetch $src" -PyArgs @("cli.py", "fetch", $src, "--limit", "$LIMIT_HTTP")
    }
} else {
    Invoke-PyStep -Label "fetch --all (concurrency=5, adaptive limit=$LIMIT_HTTP)" -PyArgs @("cli.py", "fetch", "--all", "--concurrency", "5", "--limit", "$LIMIT_HTTP")
}

# 2/7 Headless Browser Portals (gem_browser uses 3 concurrent headless tabs)
foreach ($bsrc in $BrowserSources) {
    $lim = if ($bsrc -eq "gem_browser") { $LIMIT_GEM } elseif ($bsrc -in @("up_browser", "central_browser", "defproc_browser")) { $LIMIT_GEPNIC } else { $LIMIT_AGENCY }
    Invoke-PyStep -Label "fetch-browser $bsrc" -PyArgs @("cli.py", "fetch-browser", $bsrc, "--limit", "$lim")
}

# 3/7 Tiered Full-Detail PDF & Evidence Extraction (EHM-relevant tenders: fit_score >= 60 or starred)
Invoke-PyStep -Label "extract-pdfs (EHM >= 60)" -PyArgs @("cli.py", "extract-pdfs", "--ehm-only", "--min-fit-score", "60", "--limit", "$LIMIT_PDF")

# 4/7 Preserve closed tenders in TenderStore while cleaning orphaned shards & 90d+ PDF caches
Invoke-PyStep -Label "cleanup (grace=90d, preserve store)" -PyArgs @("cli.py", "cleanup", "--expired-grace-days", "90")

# 5/7 Validate Canonical Store
Invoke-PyStep -Label "validate" -PyArgs @("cli.py", "validate") -Fatal

# 6/7 Build Search Index (retention=90d keeps historical/closed tenders intact), Detail Shards & SQLite Index
Invoke-PyStep -Label "build-index (retention=90d)" -PyArgs @("cli.py", "build-index", "--retention-days", "90") -Fatal

# 7/7 Publish to apps/web/public/data, prune orphaned shards & generate Daily Brief
Write-SyncLog "START publish static indexes"
New-Item -ItemType Directory -Force -Path "apps\web\public\data\index" | Out-Null
New-Item -ItemType Directory -Force -Path "apps\web\public\data\index\chunks" | Out-Null
New-Item -ItemType Directory -Force -Path "apps\web\public\data\details" | Out-Null
Copy-Item "data\indexes\search-docs.json.gz" "apps\web\public\data\index\" -Force
if (Test-Path "data\indexes\chunks\*") {
    Copy-Item "data\indexes\chunks\*" "apps\web\public\data\index\chunks\" -Force
}
Copy-Item "data\index\*" "apps\web\public\data\index\" -Recurse -Force
Copy-Item "data\details\*" "apps\web\public\data\details\" -Recurse -Force
Write-SyncLog "DONE  publish static indexes"

Invoke-PyStep -Label "cleanup-shards (grace=90d)" -PyArgs @("cli.py", "cleanup", "--expired-grace-days", "90")
Invoke-PyStep -Label "daily-brief" -PyArgs @("cli.py", "daily-brief")
Write-SyncLog "=== OpenTender Daily Sync completed ==="
