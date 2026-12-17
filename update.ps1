#Requires -RunAsAdministrator
# Applies a newer GitHub release of the dashboard. install.ps1 registers this
# as a SYSTEM scheduled task. The dashboard service is not allowed to write
# its own program files, and it is not allowed to change this script.
# config.json, state\, collected\, and logs\ are left in place.

param(
  [string]$Dir = 'C:\apps\svcdash',
  [string]$Service = 'svcdash'
)

$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12

$script:Current = $null
$script:Latest = $null

function Write-Log($text) {
  $line = '{0} {1}' -f (Get-Date).ToUniversalTime().ToString('o'), $text
  try {
    $logDir = Join-Path $Dir 'logs'
    New-Item -ItemType Directory -Force -Path $logDir | Out-Null
    Add-Content -LiteralPath (Join-Path $logDir 'update.log') -Value $line -Encoding ascii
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
      from  = $script:Current
      to    = $script:Latest
      error = $errorText
    }
    $path = Join-Path $dir 'updater.json'
    $tmp = "$path.tmp"
    Set-Content -LiteralPath $tmp -Value ($payload | ConvertTo-Json -Compress) -Encoding ascii
    Move-Item -LiteralPath $tmp -Destination $path -Force
  } catch {
    Write-Log "Could not write updater status: $($_.Exception.Message)"
  }
}

function Read-Version($path) {
  if (-not (Test-Path -LiteralPath $path)) { return $null }
  $data = Get-Content -LiteralPath $path -Raw | ConvertFrom-Json
  $version = [string]$data.version
  if ($version -notmatch '^\d+\.\d+\.\d+$') { return $null }
  return $version
}

function Compare-Release([string]$left, [string]$right) {
  $a = $left.Split('.')
  $b = $right.Split('.')
  for ($i = 0; $i -lt 3; $i++) {
    $diff = [int]$a[$i] - [int]$b[$i]
    if ($diff -ne 0) { return $diff }
  }
  return 0
}

function Get-Release($repo) {
  $headers = @{
    'User-Agent' = 'svcdash'
    Accept       = 'application/vnd.github+json'
  }
  $release = Invoke-RestMethod -Headers $headers -Uri "https://api.github.com/repos/$repo/releases/latest"
  $tag = [string]$release.tag_name
  if ($tag -notmatch '^v(\d+\.\d+\.\d+)$') { throw "Latest release tag is not a numbered version: $tag" }
  $version = $Matches[1]
  if ($release.draft -or $release.prerelease) { throw "Latest release $tag is not a stable version." }
  $expected = "https://github.com/$repo/releases/download/$tag/LocalServiceManager.zip"
  $asset = @($release.assets) | Where-Object { $_ -and $_.name -eq 'LocalServiceManager.zip' } | Select-Object -First 1
  # The release page can exist before the workflow uploads the zip. That is a
  # wait, not a broken install: the next run tries again.
  $ready = [bool]($asset -and [string]$asset.browser_download_url -eq $expected)
  return [pscustomobject]@{
    Version = $version
    Tag     = $tag
    Url     = $expected
    Ready   = $ready
  }
}

function Save-Url($url, $dest) {
  $curl = Get-Command curl.exe -ErrorAction SilentlyContinue
  if ($curl) {
    # Windows curl rejects the one-token form --proto-redir=https and exits 2
    # before it downloads anything. The value has to be a separate argument.
    & curl.exe -fL --proto '=https' --proto-redir 'https' --retry 3 --retry-delay 2 -o $dest $url
    if ($LASTEXITCODE -eq 0 -and (Test-Path -LiteralPath $dest) -and ((Get-Item -LiteralPath $dest).Length -gt 0)) { return }
    Write-Log "curl.exe could not download the release (exit $LASTEXITCODE). Trying the Windows download instead."
    Remove-Item -LiteralPath $dest -Force -ErrorAction SilentlyContinue
  }
  Invoke-WebRequest -Headers @{ 'User-Agent' = 'svcdash' } -Uri $url -OutFile $dest -UseBasicParsing
}

function Copy-Tree($from, $to) {
  New-Item -ItemType Directory -Force -Path $to | Out-Null
  $previous = $ErrorActionPreference
  $ErrorActionPreference = 'Continue'
  & robocopy $from $to /E /NFL /NDL /NJH /NP | Out-Null
  $code = $LASTEXITCODE
  $ErrorActionPreference = $previous
  if ($code -ge 8) { throw "Copying $from failed (robocopy exit $code)." }
}

function Copy-Release($src, $dest) {
  foreach ($name in @('server.js', 'version.json', 'collect.ps1', 'install.ps1', 'update.ps1', 'config.example.json')) {
    $file = Join-Path $src $name
    if (-not (Test-Path -LiteralPath $file)) { throw "The archive is missing $name." }
    Copy-Item -LiteralPath $file -Destination (Join-Path $dest $name) -Force
  }
  foreach ($name in @('README.md', 'setup.ps1')) {
    $file = Join-Path $src $name
    if (Test-Path -LiteralPath $file) { Copy-Item -LiteralPath $file -Destination (Join-Path $dest $name) -Force }
  }
  Copy-Tree (Join-Path $src 'lib') (Join-Path $dest 'lib')
  Copy-Tree (Join-Path $src 'public') (Join-Path $dest 'public')
  $uninstall = Join-Path $src 'installer\windows\uninstall.ps1'
  if (Test-Path -LiteralPath $uninstall) {
    Copy-Item -LiteralPath $uninstall -Destination (Join-Path $dest 'uninstall.ps1') -Force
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

function Wait-Healthy($port) {
  $url = "http://127.0.0.1:$port/healthz"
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

if (-not (Test-Path -LiteralPath (Join-Path $Dir 'server.js'))) {
  throw "server.js was not found in $Dir."
}
if (-not (Get-Service $Service -ErrorAction SilentlyContinue)) {
  throw "The $Service service is not installed."
}

$configPath = Join-Path $Dir 'config.json'
$config = Get-Content -LiteralPath $configPath -Raw | ConvertFrom-Json
$repo = 'JaredScar/LocalServiceManager'
if ($config.updates -and $config.updates.repo) {
  $wanted = [string]$config.updates.repo
  if ($wanted -match '^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$') { $repo = $wanted }
  else { Write-Log "Ignoring updates.repo '$wanted'. Using $repo." }
}
if ($config.updates -and $config.updates.PSObject.Properties.Name -contains 'enabled' -and $config.updates.enabled -eq $false) {
  Write-Log 'Automatic updates are turned off in config.json.'
  Write-Status 'disabled' $null
  exit 0
}

$script:Current = Read-Version (Join-Path $Dir 'version.json')
if (-not $script:Current) { $script:Current = '0.0.0' }
$port = 3090
if ($config.port) { $port = [int]$config.port }

$copied = $false
$stopped = $false
$backup = Join-Path $Dir 'state\previous-release'
$work = Join-Path $env:TEMP ("svcdash-update-" + [guid]::NewGuid().ToString('n'))

try {
  $release = Get-Release $repo
  $version = [string]$release.Version
  $tag = [string]$release.Tag
  $url = [string]$release.Url
  $script:Latest = $version
  if (-not $release.Ready) {
    Write-Log "Release $tag does not have LocalServiceManager.zip yet. The next run will try again."
    Write-Status 'waiting' $null
    exit 0
  }
  if ((Compare-Release $version $script:Current) -le 0) {
    Write-Log "$script:Current is current ($tag)."
    Write-Status 'current' $null
    exit 0
  }

  Write-Log "Updating $script:Current to $version."
  Write-Status 'installing' $null
  New-Item -ItemType Directory -Path $work | Out-Null
  $zip = Join-Path $work 'LocalServiceManager.zip'
  Save-Url $url $zip
  $zipInfo = Get-Item -LiteralPath $zip
  if ($zipInfo.Length -gt 80MB) { throw "The release archive is $($zipInfo.Length) bytes, which is larger than this updater accepts." }
  $src = Join-Path $work 'src'
  Expand-Archive -LiteralPath $zip -DestinationPath $src -Force
  $packed = Read-Version (Join-Path $src 'version.json')
  if ($packed -ne $version) { throw "The archive says $packed, but the release tag is $tag." }

  Write-Log 'Stopping the dashboard.'
  Stop-Service $Service -Force -ErrorAction SilentlyContinue
  $stopped = $true
  Start-Sleep -Seconds 2

  if (Test-Path -LiteralPath $backup) { Remove-Item -LiteralPath $backup -Recurse -Force }
  New-Item -ItemType Directory -Path $backup | Out-Null
  Copy-Release $Dir $backup
  Copy-Release $src $Dir
  $copied = $true
  Get-ChildItem -LiteralPath $Dir -Recurse -File | Unblock-File -ErrorAction SilentlyContinue

  $node = Get-NodePath
  Write-Log "Registering $version."
  & (Join-Path $Dir 'install.ps1') -Dir $Dir -Node $node
  if (-not (Wait-Healthy $port)) { throw 'The dashboard did not answer /healthz after the update.' }

  Write-Log "Updated to $version."
  Write-Status 'current' $null
}
catch {
  $why = $_.Exception.Message
  Write-Log "Update failed: $why"
  try {
    if ($copied -and (Test-Path -LiteralPath (Join-Path $backup 'server.js'))) {
      Write-Log 'Restoring the previous version.'
      Copy-Release $backup $Dir
      & (Join-Path $Dir 'install.ps1') -Dir $Dir -Node (Get-NodePath)
    } elseif ($stopped) {
      Start-Service $Service -ErrorAction SilentlyContinue
    }
  } catch {
    Write-Log "Restore failed: $($_.Exception.Message)"
  }
  Write-Status 'failed' $why
  exit 1
}
finally {
  if (Test-Path -LiteralPath $work) { Remove-Item -LiteralPath $work -Recurse -Force -ErrorAction SilentlyContinue }
}
