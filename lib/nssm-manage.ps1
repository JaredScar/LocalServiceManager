# Applies NSSM changes queued by the dashboard, and writes the service list.
# install.ps1 registers this as a SYSTEM scheduled task. The dashboard service
# can write the pending file and cannot run nssm, so only this task installs,
# edits, removes, or starts those services.

param(
  [string]$Dir = 'C:\apps\svcdash',
  [switch]$Inventory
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

$script:NssmExe = ''
$found = Get-Command nssm -ErrorAction SilentlyContinue
if ($found) { $script:NssmExe = $found.Source }

function Write-Log($text) {
  $line = '{0} {1}' -f (Get-Date).ToUniversalTime().ToString('o'), $text
  try {
    $logDir = Join-Path $Dir 'logs'
    New-Item -ItemType Directory -Force -Path $logDir | Out-Null
    Add-Content -LiteralPath (Join-Path $logDir 'nssm.log') -Value $line -Encoding ascii
  } catch {
    Write-Warning $line
  }
}

function Write-Status($phase, $action, $name, $errorText) {
  try {
    $dir = Join-Path $Dir 'state'
    New-Item -ItemType Directory -Force -Path $dir | Out-Null
    $payload = [ordered]@{
      phase  = $phase
      action = $action
      name   = $name
      at     = (Get-Date).ToUniversalTime().ToString('o')
      error  = $errorText
    }
    $path = Join-Path $dir 'nssm-status.json'
    $tmp = "$path.tmp"
    Set-Content -LiteralPath $tmp -Value ($payload | ConvertTo-Json -Compress) -Encoding ascii
    Move-Item -LiteralPath $tmp -Destination $path -Force
  } catch {
    Write-Log "Could not write NSSM status: $($_.Exception.Message)"
  }
}

function Get-NodePath {
  if ($script:NssmExe) {
    $app = & $script:NssmExe get $script:ServiceName Application 2>$null | Out-String
    $app = ([string]$app).Trim()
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
  $outFile = Join-Path $env:TEMP ("svcdash-nssm-out-" + [guid]::NewGuid().ToString('n'))
  $errFile = Join-Path $env:TEMP ("svcdash-nssm-err-" + [guid]::NewGuid().ToString('n'))
  try {
    $proc = Start-Process -FilePath $script:Node -ArgumentList (Format-Arguments $ArgumentList) -Wait -PassThru -WindowStyle Hidden `
      -RedirectStandardOutput $outFile -RedirectStandardError $errFile
    $stdout = if (Test-Path -LiteralPath $outFile) { (Get-Content -LiteralPath $outFile -Raw) } else { '' }
    $stderr = if (Test-Path -LiteralPath $errFile) { (Get-Content -LiteralPath $errFile -Raw) } else { '' }
    return @{ code = $proc.ExitCode; stdout = [string]$stdout; stderr = [string]$stderr }
  } finally {
    Remove-Item -LiteralPath $outFile, $errFile -Force -ErrorAction SilentlyContinue
  }
}

function As-List($value) {
  if ($null -eq $value) { return @() }
  return @($value)
}

function Same-Bytes($path, [byte[]]$bytes) {
  if (-not (Test-Path -LiteralPath $path)) { return $false }
  $now = [System.IO.File]::ReadAllBytes($path)
  if ($now.Length -ne $bytes.Length) { return $false }
  for ($i = 0; $i -lt $now.Length; $i++) {
    if ($now[$i] -ne $bytes[$i]) { return $false }
  }
  return $true
}

function To-WinPath([string]$Value) {
  if (-not $Value) { return '' }
  if ($Value.StartsWith('\\')) { return $Value }
  return $Value.Replace('/', '\')
}

function To-DisplayPath([string]$Value) {
  if (-not $Value) { return '' }
  if ($Value.StartsWith('\\')) { return $Value }
  return $Value.Replace('\', '/')
}

function Get-NssmText([string]$Name, [string]$Parameter, [string]$Sub) {
  $previous = $ErrorActionPreference
  $ErrorActionPreference = 'Continue'
  try {
    if ($Sub) { $text = & $script:NssmExe get $Name $Parameter $Sub 2>$null | Out-String }
    else { $text = & $script:NssmExe get $Name $Parameter 2>$null | Out-String }
    if ($LASTEXITCODE -ne 0) { return '' }
    return ([string]$text).Trim()
  } catch {
    return ''
  } finally {
    $ErrorActionPreference = $previous
  }
}

function Invoke-Nssm([string]$Label, [string[]]$NssmArgs) {
  & $script:NssmExe @NssmArgs
  if ($LASTEXITCODE -ne 0) { throw "nssm could not $Label (exit $LASTEXITCODE)." }
}

function Set-OrReset([string]$Name, [string]$Parameter, [string]$Value) {
  if ([string]::IsNullOrEmpty($Value)) {
    Invoke-Nssm "clear $Parameter" @('reset', $Name, $Parameter)
  } else {
    Invoke-Nssm "set $Parameter" @('set', $Name, $Parameter, $Value)
  }
}

function Convert-Startup([string]$Value, $service) {
  switch (($Value | Out-String).Trim()) {
    'SERVICE_AUTO_START' { return 'auto' }
    'SERVICE_DELAYED_AUTO_START' { return 'delayed' }
    'SERVICE_DEMAND_START' { return 'manual' }
    'SERVICE_DISABLED' { return 'disabled' }
  }
  if ($service.StartMode -eq 'Disabled') { return 'disabled' }
  if ($service.StartMode -eq 'Manual') { return 'manual' }
  if ($service.DelayedAutoStart) { return 'delayed' }
  return 'auto'
}

function Get-SelfName {
  try {
    $cfg = Get-Content -LiteralPath (Join-Path $Dir 'config.json') -Raw | ConvertFrom-Json
    if ($cfg.self) { return [string]$cfg.self }
  } catch {
    Write-Log "Could not read the dashboard service name: $($_.Exception.Message)"
  }
  return 'svcdash'
}

function Test-NssmService([string]$Name) {
  $svc = Get-CimInstance Win32_Service -Filter ("Name='{0}'" -f $Name.Replace("'", "''"))
  if (-not $svc) { return $false }
  return ([string]$svc.PathName -match '(?i)(?:^|[\s"\\/])nssm\.exe(?:$|[\s"])')
}

function Set-ServiceSettings([string]$Name, $spec) {
  Invoke-Nssm 'set the program' @('set', $Name, 'Application', (To-WinPath ([string]$spec.application)))
  Set-OrReset $Name 'AppDirectory' (To-WinPath ([string]$spec.directory))
  Set-OrReset $Name 'AppParameters' ([string]$spec.parameters)
  Invoke-Nssm 'set the display name' @('set', $Name, 'DisplayName', ([string]$spec.displayName))
  Set-OrReset $Name 'Description' ([string]$spec.description)
  $startup = @{
    auto    = 'SERVICE_AUTO_START'
    delayed = 'SERVICE_DELAYED_AUTO_START'
    manual  = 'SERVICE_DEMAND_START'
    disabled = 'SERVICE_DISABLED'
  }[[string]$spec.startup]
  if (-not $startup) { throw 'Startup type was not recognized.' }
  Invoke-Nssm 'set startup' @('set', $Name, 'Start', $startup)
  Set-OrReset $Name 'AppStdout' (To-WinPath ([string]$spec.stdout))
  Set-OrReset $Name 'AppStderr' (To-WinPath ([string]$spec.stderr))
  Invoke-Nssm 'set log rotation' @('set', $Name, 'AppRotateFiles', ($(if ($spec.rotateFiles) { '1' } else { '0' })))
  Invoke-Nssm 'set online rotation' @('set', $Name, 'AppRotateOnline', ($(if ($spec.rotateOnline) { '1' } else { '0' })))
  Invoke-Nssm 'set the rotate size' @('set', $Name, 'AppRotateBytes', ([string][int64]$spec.rotateBytes))
  $exit = [string]$spec.exit
  if ($exit -ne 'Restart' -and $exit -ne 'Exit') { throw 'Exit action was not recognized.' }
  Invoke-Nssm 'set the exit action' @('set', $Name, 'AppExit', 'Default', $exit)
  Invoke-Nssm 'set the restart delay' @('set', $Name, 'AppRestartDelay', ([string][int64]$spec.restartDelay))
  Invoke-Nssm 'set the restart throttle' @('set', $Name, 'AppThrottle', ([string][int64]$spec.throttle))
  $envLines = @(As-List $spec.environment | Where-Object { $_ })
  $reg = "HKLM:\SYSTEM\CurrentControlSet\Services\$Name\Parameters"
  if ($envLines.Count -eq 0) {
    Remove-ItemProperty -LiteralPath $reg -Name AppEnvironmentExtra -ErrorAction SilentlyContinue
  } else {
    New-ItemProperty -LiteralPath $reg -Name AppEnvironmentExtra -PropertyType MultiString -Value $envLines -Force | Out-Null
  }
}

function Write-Inventory([string]$errorText) {
  $services = New-Object System.Collections.ArrayList
  $self = Get-SelfName
  if ($script:NssmExe) {
    $foundServices = @(Get-CimInstance Win32_Service | Where-Object {
      $_.PathName -and ([string]$_.PathName -match '(?i)(?:^|[\s"\\/])nssm\.exe(?:$|[\s"])')
    })
    foreach ($svc in $foundServices) {
      $name = [string]$svc.Name
      $envRaw = Get-NssmText $name 'AppEnvironmentExtra'
      $envLines = @()
      if ($envRaw) {
        $envLines = @($envRaw -split '\r?\n' | ForEach-Object { $_.Trim() } | Where-Object { $_ -match '^[A-Za-z_][A-Za-z0-9_]*=' })
      }
      $exit = Get-NssmText $name 'AppExit' 'Default'
      if ($exit -ne 'Exit') { $exit = 'Restart' }
      $bytesText = Get-NssmText $name 'AppRotateBytes'
      $bytes = 0
      if ($bytesText -match '^\d+$') { $bytes = [int64]$bytesText }
      $delayText = Get-NssmText $name 'AppRestartDelay'
      $delay = 0
      if ($delayText -match '^\d+$') { $delay = [int64]$delayText }
      $throttleText = Get-NssmText $name 'AppThrottle'
      $throttle = 1500
      if ($throttleText -match '^\d+$') { $throttle = [int64]$throttleText }
      $item = @{
        name          = $name
        displayName   = [string]$svc.DisplayName
        description   = ([string](Get-NssmText $name 'Description'))
        state         = [string]$svc.State
        startup       = (Convert-Startup (Get-NssmText $name 'Start') $svc)
        account       = [string]$svc.StartName
        application   = (To-DisplayPath (Get-NssmText $name 'Application'))
        parameters    = (Get-NssmText $name 'AppParameters')
        directory     = (To-DisplayPath (Get-NssmText $name 'AppDirectory'))
        stdout        = (To-DisplayPath (Get-NssmText $name 'AppStdout'))
        stderr        = (To-DisplayPath (Get-NssmText $name 'AppStderr'))
        rotateFiles   = ((Get-NssmText $name 'AppRotateFiles') -eq '1')
        rotateOnline  = ((Get-NssmText $name 'AppRotateOnline') -ne '0')
        rotateBytes   = $bytes
        exit          = $exit
        restartDelay  = $delay
        throttle      = $throttle
        environment   = @($envLines)
        self          = ($name -eq $self)
      }
      if ($item.description.Length -gt 1024) { $item.description = $item.description.Substring(0, 1024) }
      if ($item.parameters.Length -gt 4000) { $item.parameters = $item.parameters.Substring(0, 4000) }
      [void]$services.Add($item)
    }
  } elseif (-not $errorText) {
    $errorText = 'nssm is not on PATH.'
  }

  $payload = @{
    generatedAt = (Get-Date).ToUniversalTime().ToString('o')
    error       = $errorText
    services    = @($services.ToArray())
  }
  Add-Type -AssemblyName System.Web.Extensions
  $serializer = New-Object System.Web.Script.Serialization.JavaScriptSerializer
  $serializer.MaxJsonLength = 8388608
  $json = $serializer.Serialize($payload)
  $outDir = Join-Path $Dir 'collected'
  New-Item -ItemType Directory -Force -Path $outDir | Out-Null
  $outPath = Join-Path $outDir 'nssm.json'
  $utf8 = New-Object System.Text.UTF8Encoding $false
  [System.IO.File]::WriteAllText($outPath, $json, $utf8)
}

function Apply-Pending {
  $pending = Join-Path $Dir 'state\nssm-pending.json'
  if (-not (Test-Path -LiteralPath $pending)) { return }
  $before = [System.IO.File]::ReadAllBytes($pending)
  $rejected = Join-Path $Dir 'state\nssm-rejected.json'
  $action = $null
  $name = $null
  try {
    Write-Status 'applying' $null $null $null
    $script:Node = Get-NodePath
    if (-not (Test-Path -LiteralPath $script:Node)) { throw "Node.js was not found at $script:Node." }
    $checked = Invoke-Node @((Join-Path $Dir 'lib\nssm-doc.js'), 'validate', $pending)
    if ($checked.code -ne 0) {
      $why = ($checked.stderr.Trim() -replace '\s+', ' ')
      if (-not $why) { $why = "Could not check the NSSM change (exit $($checked.code))." }
      throw $why
    }
    $doc = $checked.stdout | ConvertFrom-Json
    $action = [string]$doc.action
    $name = [string]$doc.name
    $self = Get-SelfName
    if ($name -and ($name -eq $self)) { throw 'The dashboard service cannot be changed from this page.' }
    if (-not $script:NssmExe) { throw 'nssm is not on PATH.' }
    Write-Log "Applying $action $name"
    Write-Status 'applying' $action $name $null
    if ($action -eq 'install') {
      if (Get-Service -Name $name -ErrorAction SilentlyContinue) { throw "$name is already a Windows service." }
      Invoke-Nssm 'install the service' @('install', $name, (To-WinPath ([string]$doc.spec.application)))
      try {
        Set-ServiceSettings $name $doc.spec
      } catch {
        & $script:NssmExe remove $name confirm | Out-Null
        throw
      }
    } else {
      if (-not (Test-NssmService $name)) { throw "$name is not a service run by NSSM." }
      switch ($action) {
        'start' { Start-Service -Name $name }
        'stop' { Stop-Service -Name $name -Force }
        'restart' { Restart-Service -Name $name -Force }
        'remove' {
          Stop-Service -Name $name -Force -ErrorAction SilentlyContinue
          Invoke-Nssm 'remove the service' @('remove', $name, 'confirm')
        }
        'edit' { Set-ServiceSettings $name $doc.spec }
        default { throw "Unknown action $action." }
      }
    }
    if (Same-Bytes $pending $before) { Remove-Item -LiteralPath $pending -Force }
    Write-Log "Applied $action $name"
    Write-Status 'applied' $action $name $null
  } catch {
    $why = $_.Exception.Message
    if (-not $why) { $why = 'The NSSM change did not apply.' }
    $why = ($why -replace '\s+', ' ').Trim()
    if (Same-Bytes $pending $before) { Move-Item -LiteralPath $pending -Destination $rejected -Force }
    Write-Log "NSSM change failed: $why"
    Write-Status 'failed' $action $name $why
    throw $why
  }
}

$script:ServiceName = Get-SelfName
$failed = $null
if (-not $Inventory) {
  try {
    Apply-Pending
  } catch {
    $failed = $_.Exception.Message
    if (-not $failed) { $failed = 'The NSSM change did not apply.' }
  }
}

try {
  Write-Inventory $(if ($script:NssmExe) { $null } else { 'nssm is not on PATH.' })
} catch {
  Write-Log "Could not list NSSM services: $($_.Exception.Message)"
  try { Write-Inventory $_.Exception.Message } catch { Write-Log "Could not write the NSSM list: $($_.Exception.Message)" }
}

if ($failed) { exit 1 }
exit 0
