# Applies settings saved from the dashboard. install.ps1 registers this as a
# SYSTEM scheduled task. The dashboard service can write the pending file and
# cannot write config.json, so only this task replaces the file and restarts
# the service. config history, collected data, and logs are left in place.

param(
  [string]$Dir = 'C:\apps\svcdash',
  [string]$Service = 'svcdash'
)

$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'

$identity = [Security.Principal.WindowsIdentity]::GetCurrent()
$principal = New-Object Security.Principal.WindowsPrincipal($identity)
$isSystem = $identity.User.Value -eq 'S-1-5-18'
$isAdmin = $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
if (-not $isSystem -and -not $isAdmin) {
  throw 'Run this script as administrator.'
}

$pending = Join-Path $Dir 'state\config-pending.json'
if (-not (Test-Path -LiteralPath $pending)) { exit 0 }

function Write-Log($text) {
  $line = '{0} {1}' -f (Get-Date).ToUniversalTime().ToString('o'), $text
  try {
    $logDir = Join-Path $Dir 'logs'
    New-Item -ItemType Directory -Force -Path $logDir | Out-Null
    Add-Content -LiteralPath (Join-Path $logDir 'config.log') -Value $line -Encoding ascii
  } catch {
    Write-Warning $line
  }
}

function Write-Status($phase, $errorText) {
  try {
    $dir = Join-Path $Dir 'state'
    New-Item -ItemType Directory -Force -Path $dir | Out-Null
    $payload = [ordered]@{
      phase = $phase
      at    = (Get-Date).ToUniversalTime().ToString('o')
      error = $errorText
    }
    $path = Join-Path $dir 'config-status.json'
    $tmp = "$path.tmp"
    Set-Content -LiteralPath $tmp -Value ($payload | ConvertTo-Json -Compress) -Encoding ascii
    Move-Item -LiteralPath $tmp -Destination $path -Force
  } catch {
    Write-Log "Could not write settings status: $($_.Exception.Message)"
  }
}

function Get-NodePath {
  $nssm = Get-Command nssm -ErrorAction SilentlyContinue
  if ($nssm) {
    $app = (& nssm get $Service Application 2>$null | Out-String).Trim()
    if ($app -and (Test-Path -LiteralPath $app)) { return $app }
  }
  return 'C:\Program Files\nodejs\node.exe'
}

function Format-Arguments([string[]]$ArgumentList) {
  ($ArgumentList | ForEach-Object {
    if ($_ -match '[\s"]') { '"{0}"' -f ($_ -replace '"', '\"') } else { $_ }
  }) -join ' '
}

function Invoke-Node([string[]]$ArgumentList) {
  $outFile = Join-Path $env:TEMP ("svcdash-cfg-out-" + [guid]::NewGuid().ToString('n'))
  $errFile = Join-Path $env:TEMP ("svcdash-cfg-err-" + [guid]::NewGuid().ToString('n'))
  try {
    $proc = Start-Process -FilePath $node -ArgumentList (Format-Arguments $ArgumentList) -Wait -PassThru -WindowStyle Hidden `
      -RedirectStandardOutput $outFile -RedirectStandardError $errFile
    $stdout = if (Test-Path -LiteralPath $outFile) { (Get-Content -LiteralPath $outFile -Raw) } else { '' }
    $stderr = if (Test-Path -LiteralPath $errFile) { (Get-Content -LiteralPath $errFile -Raw) } else { '' }
    return @{ code = $proc.ExitCode; stdout = [string]$stdout; stderr = [string]$stderr }
  } finally {
    Remove-Item -LiteralPath $outFile, $errFile -Force -ErrorAction SilentlyContinue
  }
}

function Wait-Healthy($port, $listen) {
  $target = $listen
  if ($target -match ':' -and $target -notmatch '^\[') { $target = "[$target]" }
  $url = "http://${target}:$port/healthz"
  for ($i = 0; $i -lt 25; $i++) {
    try {
      $response = Invoke-WebRequest -Uri $url -UseBasicParsing -TimeoutSec 3
      if ($response.Content -match 'ok') { return $true }
    } catch {
      Start-Sleep -Seconds 1
    }
  }
  return $false
}

$node = Get-NodePath
$script = Join-Path $Dir 'lib\config-doc.js'
$configPath = Join-Path $Dir 'config.json'
$backup = Join-Path $Dir 'config.previous.json'
$rejected = Join-Path $Dir 'state\config-rejected.json'

if (-not (Test-Path -LiteralPath $node)) { throw "Node.js was not found at $node." }
if (-not (Test-Path -LiteralPath $script)) { throw "Missing $script." }

Write-Log 'Applying settings saved from the dashboard.'
Write-Status 'applying' $null

try {
  $applied = Invoke-Node @($script, 'apply', $pending, $configPath, $backup)
  if ($applied.code -ne 0) {
    $why = ($applied.stderr.Trim() -replace '\s+', ' ')
    if (-not $why) { $why = "Could not apply settings (exit $($applied.code))." }
    if (Test-Path -LiteralPath $pending) { Move-Item -LiteralPath $pending -Destination $rejected -Force }
    Write-Log "Settings were rejected: $why"
    Write-Status 'failed' $why
    exit 1
  }
  $port = 3090
  $listen = '127.0.0.1'
  if ($applied.stdout -match '(?m)^PORT (\d+)\s*$') { $port = [int]$Matches[1] }
  if ($applied.stdout -match '(?m)^HOST (\S+)\s*$') { $listen = $Matches[1].Trim() }
  if ($listen -eq '0.0.0.0' -or $listen -eq '::') { $listen = '127.0.0.1' }

  & (Join-Path $Dir 'install.ps1') -Dir $Dir -Node $node
  if (-not (Wait-Healthy $port $listen)) { throw 'The dashboard did not answer after the new settings were saved.' }

  Write-Log "Settings applied. Listening on port $port."
  Write-Status 'applied' $null
} catch {
  $why = $_.Exception.Message
  Write-Log "Settings failed: $why"
  try {
    if (Test-Path -LiteralPath $backup) {
      Write-Log 'Restoring the previous config.'
      $restored = Invoke-Node @($script, 'restore', $backup, $configPath)
      if ($restored.code -ne 0) { throw $restored.stderr }
      & (Join-Path $Dir 'install.ps1') -Dir $Dir -Node $node
    }
  } catch {
    Write-Log "Restore failed: $($_.Exception.Message)"
  }
  Write-Status 'failed' $why
  exit 1
}
