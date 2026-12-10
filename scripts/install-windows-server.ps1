<#
.SYNOPSIS
    Sets up the StockFlow warehouse server on this Windows PC so it starts
    automatically and keeps running without anyone signed in.

.DESCRIPTION
    Registers two scheduled tasks:

      StockFlow Server  - starts the server at boot, as SYSTEM, and restarts it
                          if it ever stops.
      StockFlow Backup  - takes a verified database backup every night.

    Scheduled tasks are used rather than a service wrapper so that nothing has
    to be downloaded: everything needed is already part of Windows.

    Run this from an elevated PowerShell prompt (right-click,
    "Run as administrator") in the project folder:

      powershell -ExecutionPolicy Bypass -File scripts\install-windows-server.ps1

.PARAMETER Port
    Port the server listens on. Default 4000.

.PARAMETER BackupDir
    Where nightly backups are written. Put this on a different drive from the
    database if you can — a failed disk should not take both with it.

.PARAMETER BackupTime
    Time of the nightly backup, 24-hour HH:mm. Default 01:30.
#>

param(
    [int]    $Port       = 4000,
    [string] $BackupDir  = "",
    [string] $BackupTime = "01:30"
)

$ErrorActionPreference = "Stop"

function Write-Step($message) { Write-Host "`n>> $message" -ForegroundColor Cyan }
function Write-Ok($message)   { Write-Host "   $message" -ForegroundColor Green }
function Write-Warn($message) { Write-Host "   $message" -ForegroundColor Yellow }

# ---------------------------------------------------------------- preflight

if (-not ([Security.Principal.WindowsPrincipal] [Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole(
        [Security.Principal.WindowsBuiltInRole]::Administrator)) {
    Write-Host "This script needs to run as administrator." -ForegroundColor Red
    Write-Host "Right-click PowerShell and choose 'Run as administrator', then run it again."
    exit 1
}

$ProjectRoot = Split-Path -Parent $PSScriptRoot
$ServerDir   = Join-Path $ProjectRoot "server"
$EntryPoint  = Join-Path $ServerDir "src\index.js"
$DataDir     = Join-Path $ServerDir "data"

if (-not (Test-Path $EntryPoint)) {
    Write-Host "Could not find $EntryPoint." -ForegroundColor Red
    Write-Host "Run this script from inside the StockFlow project folder."
    exit 1
}

if ([string]::IsNullOrWhiteSpace($BackupDir)) {
    $BackupDir = Join-Path $ServerDir "backups"
}

Write-Step "Checking Node.js"
$node = (Get-Command node -ErrorAction SilentlyContinue)
if (-not $node) {
    Write-Host "Node.js is not installed, or not on the system PATH." -ForegroundColor Red
    Write-Host "Install the Node.js LTS build from https://nodejs.org and run this script again."
    exit 1
}
$nodeVersion = (& node --version)
$parts = $nodeVersion.TrimStart('v').Split('.')
$majorVersion = [int]$parts[0]
$minorVersion = [int]$parts[1]
# 22.5 is where Node gained built-in SQLite, which this server uses instead of
# a native addon.
if ($majorVersion -lt 22 -or ($majorVersion -eq 22 -and $minorVersion -lt 5)) {
    Write-Host "Node.js $nodeVersion is too old; 22.5 or newer is required." -ForegroundColor Red
    Write-Host "Install the current LTS build from https://nodejs.org and run this again."
    exit 1
}
Write-Ok "Node.js $nodeVersion at $($node.Source)"

# -------------------------------------------------------------- dependencies

Write-Step "Installing server dependencies"
Push-Location $ServerDir
try {
    & npm install --omit=dev --no-audit --no-fund
    if ($LASTEXITCODE -ne 0) { throw "npm install failed with exit code $LASTEXITCODE" }
    Write-Ok "Dependencies installed"
} finally {
    Pop-Location
}

Write-Step "Building the web app"
Push-Location $ProjectRoot
try {
    if (-not (Test-Path (Join-Path $ProjectRoot "node_modules"))) {
        & npm install --no-audit --no-fund
        if ($LASTEXITCODE -ne 0) { throw "npm install failed with exit code $LASTEXITCODE" }
    }
    # build:local is what points the built app at this server instead of
    # Firebase. A plain "npm run build" would still try to reach Google.
    & npm run build:local
    if ($LASTEXITCODE -ne 0) { throw "The web app build failed with exit code $LASTEXITCODE" }
    Write-Ok "Web app built into dist\"
} finally {
    Pop-Location
}

New-Item -ItemType Directory -Force -Path $DataDir   | Out-Null
New-Item -ItemType Directory -Force -Path $BackupDir | Out-Null

# ------------------------------------------------------------------ firewall

Write-Step "Allowing terminals on the local network to reach port $Port"
$ruleName = "StockFlow Server (TCP $Port)"
try {
    Get-NetFirewallRule -DisplayName $ruleName -ErrorAction SilentlyContinue | Remove-NetFirewallRule
    # Scoped to private networks: the server should be reachable from the
    # warehouse LAN, not from any public network this PC later joins.
    New-NetFirewallRule -DisplayName $ruleName `
        -Direction Inbound -Action Allow -Protocol TCP -LocalPort $Port `
        -Profile Private,Domain | Out-Null
    Write-Ok "Firewall rule added for private and domain networks"
} catch {
    Write-Warn "Could not add the firewall rule automatically: $($_.Exception.Message)"
    Write-Warn "Add an inbound TCP allow rule for port $Port by hand if terminals cannot connect."
}

# -------------------------------------------------------------------- tasks

Write-Step "Registering the server to start at boot"

$serverTaskName = "StockFlow Server"
Unregister-ScheduledTask -TaskName $serverTaskName -Confirm:$false -ErrorAction SilentlyContinue

$serverAction = New-ScheduledTaskAction -Execute $node.Source `
    -Argument "`"$EntryPoint`"" -WorkingDirectory $ServerDir

$serverTrigger = New-ScheduledTaskTrigger -AtStartup

# RestartCount/RestartInterval are what make this behave like a service: if the
# process exits for any reason, Windows starts it again.
$serverSettings = New-ScheduledTaskSettingsSet `
    -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries `
    -StartWhenAvailable -RestartCount 999 -RestartInterval (New-TimeSpan -Minutes 1) `
    -ExecutionTimeLimit (New-TimeSpan -Seconds 0)

$serverPrincipal = New-ScheduledTaskPrincipal -UserId "SYSTEM" -LogonType ServiceAccount -RunLevel Highest

Register-ScheduledTask -TaskName $serverTaskName `
    -Action $serverAction -Trigger $serverTrigger -Settings $serverSettings -Principal $serverPrincipal `
    -Description "StockFlow warehouse ERP server. Holds the authoritative stock database for all terminals." `
    | Out-Null

# The server reads these from the environment; set them machine-wide so the
# SYSTEM-owned task picks them up.
[Environment]::SetEnvironmentVariable("PORT", "$Port", "Machine")
[Environment]::SetEnvironmentVariable("STOCKFLOW_DB", (Join-Path $DataDir "stockflow.db"), "Machine")
[Environment]::SetEnvironmentVariable("STOCKFLOW_BACKUP_DIR", $BackupDir, "Machine")

Write-Ok "Task '$serverTaskName' registered (starts at boot, restarts if it stops)"

Write-Step "Registering the nightly backup"

$backupTaskName = "StockFlow Backup"
Unregister-ScheduledTask -TaskName $backupTaskName -Confirm:$false -ErrorAction SilentlyContinue

$backupAction = New-ScheduledTaskAction -Execute $node.Source `
    -Argument "`"$(Join-Path $ServerDir 'src\backup.js')`" --out `"$BackupDir`" --keep 30" `
    -WorkingDirectory $ServerDir

$backupTrigger  = New-ScheduledTaskTrigger -Daily -At $BackupTime
$backupSettings = New-ScheduledTaskSettingsSet -StartWhenAvailable -AllowStartIfOnBatteries

Register-ScheduledTask -TaskName $backupTaskName `
    -Action $backupAction -Trigger $backupTrigger -Settings $backupSettings -Principal $serverPrincipal `
    -Description "Nightly verified backup of the StockFlow database." | Out-Null

Write-Ok "Task '$backupTaskName' registered for $BackupTime daily"

# ------------------------------------------------------------------- startup

Write-Step "Starting the server"
Start-ScheduledTask -TaskName $serverTaskName
Start-Sleep -Seconds 4

$healthy = $false
for ($i = 0; $i -lt 10; $i++) {
    try {
        $response = Invoke-RestMethod -Uri "http://localhost:$Port/api/health" -TimeoutSec 3
        if ($response.ok) { $healthy = $true; break }
    } catch { Start-Sleep -Seconds 2 }
}

if (-not $healthy) {
    Write-Warn "The server did not answer on port $Port yet."
    Write-Warn "Check it with:  Get-ScheduledTaskInfo -TaskName '$serverTaskName'"
    Write-Warn "Or run it in the foreground to see the error:  cd server; node src\index.js"
} else {
    Write-Ok "Server is answering on port $Port"
}

# ------------------------------------------------------------------ summary

$addresses = Get-NetIPAddress -AddressFamily IPv4 |
    Where-Object { $_.IPAddress -notlike "127.*" -and $_.IPAddress -notlike "169.254.*" } |
    Select-Object -ExpandProperty IPAddress

Write-Host "`n======================================================================" -ForegroundColor Green
Write-Host " StockFlow server is installed." -ForegroundColor Green
Write-Host "======================================================================" -ForegroundColor Green
Write-Host ""
Write-Host " Terminals on the warehouse network should use:"
foreach ($address in $addresses) { Write-Host "     http://$address`:$Port" -ForegroundColor White }
Write-Host ""
Write-Host " Database:  $(Join-Path $DataDir 'stockflow.db')"
Write-Host " Backups:   $BackupDir (nightly at $BackupTime, 30 kept)"
Write-Host ""

if ($healthy) {
    try {
        $health = Invoke-RestMethod -Uri "http://localhost:$Port/api/health" -TimeoutSec 3
        if ($health.users -eq 0) {
            Write-Host " NEXT STEP - create the first administrator account:" -ForegroundColor Yellow
            Write-Host "     npm run server:init-admin" -ForegroundColor White
            Write-Host ""
        }
    } catch { }
}

Write-Host " To reach this server from outside the factory, see the Cloudflare"
Write-Host " Tunnel section in server\README.md. It needs no fixed IP, no port"
Write-Host " forwarding and no monthly cost."
Write-Host ""
