<#
.SYNOPSIS
    Publishes the warehouse server on a subdomain of your own domain, through a
    free Cloudflare Tunnel.

.DESCRIPTION
    No fixed IP, no port forwarding, no router changes, no monthly cost. The
    warehouse PC makes an outbound connection to Cloudflare, so nothing has to
    be opened to the internet.

    Run from an elevated PowerShell prompt in the project folder:

      powershell -ExecutionPolicy Bypass -File scripts\setup-cloudflare-tunnel.ps1 -Hostname stock.growupsocials.in

    One step is interactive: Cloudflare opens a browser so you can authorise
    this machine against your account. The script waits for you.

    IMPORTANT: a tunnel alone puts your sign-in screen on the public internet.
    The script finishes by walking you through Cloudflare Access, which
    restricts who can even load the page. Do not skip it.

.PARAMETER Hostname
    The public name to publish, e.g. stock.growupsocials.in. The domain must
    already be on your Cloudflare account.

.PARAMETER Port
    Local port the StockFlow server listens on. Default 4000.

.PARAMETER TunnelName
    Name for the tunnel in your Cloudflare account. Default "stockflow".
#>

param(
    [Parameter(Mandatory = $true)]
    [string] $Hostname,

    [int]    $Port       = 4000,
    [string] $TunnelName = "stockflow"
)

$ErrorActionPreference = "Stop"

function Write-Step($m) { Write-Host "`n>> $m" -ForegroundColor Cyan }
function Write-Ok($m)   { Write-Host "   $m"   -ForegroundColor Green }
function Write-Warn($m) { Write-Host "   $m"   -ForegroundColor Yellow }
function Write-Err($m)  { Write-Host "   $m"   -ForegroundColor Red }

# ----------------------------------------------------------------- preflight

if (-not ([Security.Principal.WindowsPrincipal] [Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole(
        [Security.Principal.WindowsBuiltInRole]::Administrator)) {
    Write-Err "This script needs to run as administrator."
    Write-Host "Right-click PowerShell, choose 'Run as administrator', then run it again."
    exit 1
}

if ($Hostname -notmatch '^[a-z0-9]([a-z0-9\-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9\-]*[a-z0-9])?)+$') {
    Write-Err "'$Hostname' does not look like a hostname."
    Write-Host "Pass something like:  -Hostname stock.growupsocials.in"
    exit 1
}

Write-Step "Checking the StockFlow server is running locally"
try {
    $health = Invoke-RestMethod -Uri "http://localhost:$Port/api/health" -TimeoutSec 5
    if (-not $health.ok) { throw "unexpected response" }
    Write-Ok "Server is answering on port $Port ($($health.users) operator account(s))"
} catch {
    Write-Err "Nothing is answering on http://localhost:$Port/api/health"
    Write-Host "   Start the server first, then run this again:"
    Write-Host "     Start-ScheduledTask -TaskName 'StockFlow Server'" -ForegroundColor White
    Write-Host "   or install it with scripts\install-windows-server.ps1"
    exit 1
}

Write-Step "Checking for cloudflared"
$cloudflared = (Get-Command cloudflared -ErrorAction SilentlyContinue)
if (-not $cloudflared) {
    Write-Err "cloudflared is not installed, or not on the PATH."
    Write-Host ""
    Write-Host "   Install it with winget:" -ForegroundColor White
    Write-Host "     winget install --id Cloudflare.cloudflared" -ForegroundColor White
    Write-Host ""
    Write-Host "   Or download it from:" -ForegroundColor White
    Write-Host "     https://developers.cloudflare.com/cloudflare-one/connections/connect-networks/downloads/"
    Write-Host ""
    Write-Host "   Then close and reopen PowerShell so the PATH refreshes, and run this again."
    exit 1
}
Write-Ok "cloudflared at $($cloudflared.Source)"

# --------------------------------------------------------------------- login

$certPath = Join-Path $env:USERPROFILE ".cloudflared\cert.pem"

if (Test-Path $certPath) {
    Write-Step "Already authorised against Cloudflare"
    Write-Ok "Using $certPath"
} else {
    Write-Step "Authorising this machine against your Cloudflare account"
    Write-Host ""
    Write-Host "   A browser window will open. Sign in to Cloudflare and pick the domain" -ForegroundColor White
    Write-Host "   that '$Hostname' belongs to. This script waits until you are done." -ForegroundColor White
    Write-Host ""
    Read-Host "   Press Enter to open the browser"

    & cloudflared tunnel login
    if (-not (Test-Path $certPath)) {
        Write-Err "Authorisation did not complete — $certPath was not created."
        Write-Host "   Run 'cloudflared tunnel login' by hand, then run this script again."
        exit 1
    }
    Write-Ok "Authorised"
}

# -------------------------------------------------------------------- tunnel

Write-Step "Setting up the tunnel '$TunnelName'"

$tunnelId = $null
try {
    $existing = & cloudflared tunnel list --output json 2>$null | ConvertFrom-Json
    $match = $existing | Where-Object { $_.name -eq $TunnelName } | Select-Object -First 1
    if ($match) {
        $tunnelId = $match.id
        Write-Ok "Reusing the existing tunnel ($tunnelId)"
    }
} catch {
    # An empty or unparseable list just means there is nothing to reuse.
}

if (-not $tunnelId) {
    & cloudflared tunnel create $TunnelName
    if ($LASTEXITCODE -ne 0) {
        Write-Err "Could not create the tunnel."
        exit 1
    }
    try {
        $created = & cloudflared tunnel list --output json 2>$null | ConvertFrom-Json
        $tunnelId = ($created | Where-Object { $_.name -eq $TunnelName } | Select-Object -First 1).id
    } catch { }

    if (-not $tunnelId) {
        Write-Err "The tunnel was created but its ID could not be read back."
        Write-Host "   Run 'cloudflared tunnel list' and set up config.yml by hand — see server\README.md."
        exit 1
    }
    Write-Ok "Tunnel created ($tunnelId)"
}

$credentialsFile = Join-Path $env:USERPROFILE ".cloudflared\$tunnelId.json"
if (-not (Test-Path $credentialsFile)) {
    Write-Err "Expected the tunnel credentials at $credentialsFile but it is not there."
    Write-Host "   Delete the tunnel with 'cloudflared tunnel delete $TunnelName' and run this again."
    exit 1
}

# -------------------------------------------------------------------- config

Write-Step "Writing the tunnel configuration"

# `ingress` sends everything for this hostname to the local server, and
# anything else to a 404 so the tunnel cannot be used to reach other services
# that happen to be listening on this PC.
$configBody = @"
# StockFlow warehouse server, published through Cloudflare Tunnel.
# Generated by scripts\setup-cloudflare-tunnel.ps1

tunnel: $tunnelId
credentials-file: CREDENTIALS_PATH_PLACEHOLDER

ingress:
  - hostname: $Hostname
    service: http://localhost:$Port
  - service: http_status:404
"@

# The Windows service runs as SYSTEM, which has its own profile directory, so
# the config and credentials have to exist there as well as under your own
# profile. Writing only to the user profile is the usual reason the service
# starts and then cannot find its tunnel.
$configTargets = @(
    @{ Dir = (Join-Path $env:USERPROFILE ".cloudflared"); Label = "your profile" },
    @{ Dir = "C:\Windows\System32\config\systemprofile\.cloudflared"; Label = "the SYSTEM profile (used by the service)" }
)

foreach ($target in $configTargets) {
    try {
        New-Item -ItemType Directory -Force -Path $target.Dir | Out-Null
        $credentialsTarget = Join-Path $target.Dir "$tunnelId.json"
        if ((Resolve-Path $credentialsFile).Path -ne $credentialsTarget) {
            Copy-Item $credentialsFile $credentialsTarget -Force
        }
        $body = $configBody.Replace("CREDENTIALS_PATH_PLACEHOLDER", $credentialsTarget)
        Set-Content -Path (Join-Path $target.Dir "config.yml") -Value $body -Encoding UTF8
        Write-Ok "Wrote config.yml to $($target.Label)"
    } catch {
        Write-Warn "Could not write to $($target.Dir): $($_.Exception.Message)"
    }
}

# ----------------------------------------------------------------------- DNS

Write-Step "Pointing $Hostname at the tunnel"
& cloudflared tunnel route dns $TunnelName $Hostname 2>&1 | ForEach-Object {
    if ($_ -match "already exists|record with that host") {
        Write-Ok "DNS record already points at this tunnel"
    } else {
        Write-Host "   $_"
    }
}

# ------------------------------------------------------- allow the new origin

Write-Step "Allowing browser requests from https://$Hostname"

# The server refuses browser requests from origins it does not know, so the
# new hostname has to be added or the page loads and then every request fails.
$newOrigin = "https://$Hostname"
$current = [Environment]::GetEnvironmentVariable("STOCKFLOW_ALLOWED_ORIGINS", "Machine")

if ([string]::IsNullOrWhiteSpace($current)) {
    $updated = $newOrigin
} elseif (($current -split ',' | ForEach-Object { $_.Trim() }) -contains $newOrigin) {
    $updated = $current
} else {
    $updated = "$current,$newOrigin"
}

[Environment]::SetEnvironmentVariable("STOCKFLOW_ALLOWED_ORIGINS", $updated, "Machine")
Write-Ok "STOCKFLOW_ALLOWED_ORIGINS = $updated"

Write-Step "Restarting the StockFlow server so it picks that up"
try {
    Restart-ScheduledTask -TaskName "StockFlow Server" -ErrorAction Stop
    Start-Sleep -Seconds 5
    Write-Ok "Server restarted"
} catch {
    Write-Warn "Could not restart the 'StockFlow Server' task: $($_.Exception.Message)"
    Write-Warn "Restart it yourself, or the new hostname will be refused."
}

# ------------------------------------------------------------------- service

Write-Step "Installing cloudflared as a service, so the tunnel survives a reboot"
$serviceExists = Get-Service -Name "cloudflared" -ErrorAction SilentlyContinue
if ($serviceExists) {
    Write-Ok "Service already installed; restarting it"
    Restart-Service -Name "cloudflared" -ErrorAction SilentlyContinue
} else {
    & cloudflared service install
    if ($LASTEXITCODE -ne 0) {
        Write-Warn "'cloudflared service install' reported a problem."
        Write-Warn "The tunnel can still be run in the foreground to test:"
        Write-Warn "  cloudflared tunnel run $TunnelName"
    } else {
        Write-Ok "Service installed"
        Start-Service -Name "cloudflared" -ErrorAction SilentlyContinue
    }
}

# -------------------------------------------------------------------- verify

Write-Step "Checking $Hostname from the outside"
Write-Host "   DNS can take a minute to propagate; trying for up to 90 seconds." -ForegroundColor Gray

$reachable = $false
for ($i = 0; $i -lt 18; $i++) {
    Start-Sleep -Seconds 5
    try {
        $remote = Invoke-RestMethod -Uri "https://$Hostname/api/health" -TimeoutSec 8
        if ($remote.ok) { $reachable = $true; break }
    } catch { }
}

if ($reachable) {
    Write-Ok "https://$Hostname is live"
} else {
    Write-Warn "Could not reach https://$Hostname yet."
    Write-Warn "Give DNS a few more minutes, then try the address in a browser."
    Write-Warn "If it still fails, check:  Get-Service cloudflared   and   cloudflared tunnel info $TunnelName"
}

# ------------------------------------------------------------------- Access

Write-Host "`n======================================================================" -ForegroundColor Yellow
Write-Host " ONE STEP LEFT, AND IT MATTERS" -ForegroundColor Yellow
Write-Host "======================================================================" -ForegroundColor Yellow
Write-Host ""
Write-Host " Right now anyone who knows https://$Hostname can load your" -ForegroundColor White
Write-Host " sign-in screen and try PINs against it. They would still need a valid" -ForegroundColor White
Write-Host " PIN, and the server locks an account after 5 wrong attempts — but the" -ForegroundColor White
Write-Host " warehouse database should not be sitting behind one guessable PIN on" -ForegroundColor White
Write-Host " the open internet." -ForegroundColor White
Write-Host ""
Write-Host " Put Cloudflare Access in front of it. It is free for up to 50 users," -ForegroundColor White
Write-Host " and it means the page will not even load for anyone you have not" -ForegroundColor White
Write-Host " listed:" -ForegroundColor White
Write-Host ""
Write-Host "   1. Open https://one.dash.cloudflare.com" -ForegroundColor Cyan
Write-Host "   2. Access > Applications > Add an application > Self-hosted"
Write-Host "   3. Name it StockFlow; subdomain 'stock', domain 'growupsocials.in'"
Write-Host "      (or whichever parts make up $Hostname)"
Write-Host "   4. Add a policy: Action 'Allow', include 'Emails' and list the"
Write-Host "      addresses of the people who should get in"
Write-Host "   5. Save"
Write-Host ""
Write-Host " After that, opening the address emails a one-time code to those" -ForegroundColor White
Write-Host " addresses. Everyone else gets a Cloudflare block page." -ForegroundColor White
Write-Host ""
Write-Host " Terminals inside the warehouse are unaffected: they keep using" -ForegroundColor Gray
Write-Host " http://<local-ip>:$Port directly and never touch the tunnel." -ForegroundColor Gray
Write-Host ""
