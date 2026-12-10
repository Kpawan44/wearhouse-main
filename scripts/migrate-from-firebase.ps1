<#
.SYNOPSIS
    Brings your existing Firebase data into the local warehouse database.

.DESCRIPTION
    Runs the import in the safe order: a dry run first, then your explicit
    go-ahead, then the write, then a reconciliation check that proves the
    imported balances agree with the imported ledger.

    Run from the project folder on a machine with internet access:

      powershell -ExecutionPolicy Bypass -File scripts\migrate-from-firebase.ps1

    Two things to know before you start:

      - Run this BEFORE deploying the tightened firestore.rules. Those rules
        require an authenticated operator, and this import reads anonymously.

      - Operator PINs are not carried over. They were stored in plaintext in a
        collection the old rules left world-readable, so they are treated as
        compromised. Each operator gets a one-time PIN, printed once at the
        end, which they must change at first sign-in. Copy that list somewhere
        before closing the window.

.PARAMETER SkipDryRun
    Go straight to the write. Not recommended.
#>

param(
    [switch] $SkipDryRun
)

$ErrorActionPreference = "Stop"

function Write-Step($m) { Write-Host "`n>> $m" -ForegroundColor Cyan }
function Write-Ok($m)   { Write-Host "   $m"   -ForegroundColor Green }
function Write-Warn($m) { Write-Host "   $m"   -ForegroundColor Yellow }
function Write-Err($m)  { Write-Host "   $m"   -ForegroundColor Red }

$ProjectRoot = Split-Path -Parent $PSScriptRoot
$ServerDir   = Join-Path $ProjectRoot "server"
$Script      = Join-Path $ServerDir "src\migrate-firebase.js"
$DbPath      = if ($env:STOCKFLOW_DB) { $env:STOCKFLOW_DB } else { Join-Path $ServerDir "data\stockflow.db" }

if (-not (Test-Path $Script)) {
    Write-Err "Could not find $Script"
    Write-Host "Run this from inside the StockFlow project folder."
    exit 1
}

# ------------------------------------------------------------------ preflight

Write-Step "Checking Node.js"
$node = Get-Command node -ErrorAction SilentlyContinue
if (-not $node) {
    Write-Err "Node.js is not installed, or not on the PATH. Install the LTS build from https://nodejs.org"
    exit 1
}
Write-Ok "Node.js $(& node --version)"

Write-Step "Checking internet access to Firebase"
try {
    $null = Invoke-WebRequest -Uri "https://firestore.googleapis.com" -TimeoutSec 10 -UseBasicParsing
    Write-Ok "Firestore is reachable"
} catch {
    # A 4xx still proves the host answered; only a transport failure matters.
    if ($_.Exception.Response) {
        Write-Ok "Firestore is reachable"
    } else {
        Write-Err "Cannot reach firestore.googleapis.com from this machine."
        Write-Host "   The import reads your live Firebase data, so it needs internet access."
        exit 1
    }
}

Write-Step "Installing the Firebase SDK (needed only for reading, not at runtime)"
Push-Location $ServerDir
try {
    & npm install --include=dev --no-audit --no-fund
    if ($LASTEXITCODE -ne 0) { throw "npm install failed with exit code $LASTEXITCODE" }
    Write-Ok "Ready"
} finally {
    Pop-Location
}

# ------------------------------------------------------- existing data check

if (Test-Path $DbPath) {
    $size = [math]::Round((Get-Item $DbPath).Length / 1MB, 2)
    Write-Step "An existing local database was found"
    Write-Warn "$DbPath ($size MB)"
    Write-Warn "The import updates rows that match and adds the rest. It does not wipe anything,"
    Write-Warn "but if you have already been entering live stock here, importing on top of it"
    Write-Warn "will overwrite those balances with the Firebase ones."
    Write-Host ""
    $answer = Read-Host "   Type 'yes' to continue"
    if ($answer -ne "yes") {
        Write-Host "`nStopped. Nothing was changed." -ForegroundColor Yellow
        exit 0
    }

    Write-Step "Taking a backup first"
    Push-Location $ServerDir
    try {
        & node "src\backup.js"
        if ($LASTEXITCODE -ne 0) { Write-Warn "The backup reported a problem — check the output above." }
    } finally {
        Pop-Location
    }
}

# -------------------------------------------------------------------- dry run

if (-not $SkipDryRun) {
    Write-Step "Dry run — reading your Firebase data, writing nothing"
    Push-Location $ServerDir
    try {
        & node "src\migrate-firebase.js"
        $dryRunCode = $LASTEXITCODE
    } finally {
        Pop-Location
    }

    if ($dryRunCode -ne 0) {
        Write-Host ""
        Write-Err "The dry run did not succeed, so nothing was imported."
        Write-Host "   The output above says why. The usual causes are no internet access,"
        Write-Host "   or the tightened Firestore rules already being deployed."
        exit 1
    }

    Write-Host ""
    Write-Host "   Check the counts above against what you expect to see in your warehouse." -ForegroundColor White
    Write-Host "   If products, stocks or movements look too low, stop here and work out why." -ForegroundColor White
    Write-Host ""
    $answer = Read-Host "   Type 'import' to write this into the local database"
    if ($answer -ne "import") {
        Write-Host "`nStopped. Nothing was imported." -ForegroundColor Yellow
        exit 0
    }
}

# ---------------------------------------------------------------------- write

Write-Step "Importing"
Push-Location $ServerDir
try {
    & node "src\migrate-firebase.js" --write
    $writeCode = $LASTEXITCODE
} finally {
    Pop-Location
}

if ($writeCode -ne 0) {
    Write-Host ""
    Write-Err "The import failed. See the output above."
    Write-Host "   Nothing is half-applied: each collection is written in a transaction."
    exit 1
}

Write-Host ""
Write-Warn "If one-time PINs were printed above, copy them now — they are not stored"
Write-Warn "anywhere and cannot be shown again. Each operator changes theirs at first"
Write-Warn "sign-in. You can always issue a new one from the server with:"
Write-Warn "  cd server; npm run init-admin"

# --------------------------------------------------------------- verification

Write-Step "Checking the imported books agree with the imported ledger"

$serverWasRunning = $false
try {
    $null = Invoke-RestMethod -Uri "http://localhost:4000/api/health" -TimeoutSec 4
    $serverWasRunning = $true
} catch { }

if (-not $serverWasRunning) {
    Write-Warn "The server is not running, so the check was skipped."
    Write-Warn "Start it and run this to verify:"
    Write-Warn "  curl http://localhost:4000/api/stock/reconcile"
} else {
    try {
        # Reconciliation needs an operator session, so this needs a sign-in.
        Write-Host "   Sign in as a Super Admin to run the check." -ForegroundColor White
        $username = Read-Host "   Username"
        $securePin = Read-Host "   PIN" -AsSecureString
        $pin = [Runtime.InteropServices.Marshal]::PtrToStringAuto(
            [Runtime.InteropServices.Marshal]::SecureStringToBSTR($securePin))

        $login = Invoke-RestMethod -Uri "http://localhost:4000/api/auth/login" -Method Post `
            -ContentType "application/json" `
            -Body (@{ username = $username; pin = $pin } | ConvertTo-Json)

        $result = Invoke-RestMethod -Uri "http://localhost:4000/api/stock/reconcile" `
            -Headers @{ Authorization = "Bearer $($login.token)" }

        Write-Host ""
        Write-Host "   Stock rows checked: $($result.checked)" -ForegroundColor White
        Write-Host "   In agreement:       $($result.healthy)" -ForegroundColor White

        if ($result.discrepancies.Count -eq 0) {
            Write-Ok "Every balance matches the ledger."
        } else {
            Write-Warn "$($result.discrepancies.Count) row(s) disagree with the ledger:"
            foreach ($d in $result.discrepancies | Select-Object -First 15) {
                Write-Host "     $($d.itemCode) at $($d.warehouseId): balance $($d.availableQty), ledger $($d.ledgerQty), difference $($d.difference)" -ForegroundColor Yellow
            }
            Write-Host ""
            Write-Warn "This is normal when the old system's ledger was incomplete — the balance"
            Write-Warn "was right but the movements explaining it were never recorded. Treat the"
            Write-Warn "balances as correct, and enter a stock adjustment for anything you"
            Write-Warn "re-count differently. New movements from here on will always reconcile."
        }

        if ($result.strandedInTransit -and $result.strandedInTransit.Count -gt 0) {
            Write-Host ""
            Write-Warn "$($result.strandedInTransit.Count) item(s) are marked in-transit with no open transfer."
            Write-Warn "These are transfers that were dispatched but never received. Receive or"
            Write-Warn "cancel them so the stock is not stuck."
        }
    } catch {
        Write-Warn "Could not run the check: $($_.Exception.Message)"
        Write-Warn "Run it yourself once signed in — see server\README.md."
    }
}

Write-Host "`n======================================================================" -ForegroundColor Green
Write-Host " Import finished." -ForegroundColor Green
Write-Host "======================================================================" -ForegroundColor Green
Write-Host ""
Write-Host " Next:"
Write-Host "   1. Open the app from a terminal and spot-check a few SKUs you know"
Write-Host "      well against the physical shelf."
Write-Host "   2. Give each operator their one-time PIN."
Write-Host "   3. Once you are happy, deploy the tightened Firestore rules to close"
Write-Host "      the old cloud database:  firebase deploy --only firestore:rules"
Write-Host "   4. For access from outside the factory:"
Write-Host "      scripts\setup-cloudflare-tunnel.ps1 -Hostname stock.growupsocials.in"
Write-Host ""
