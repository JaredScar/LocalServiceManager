# Applies NSSM changes queued by the dashboard, and writes the service list.
# install.ps1 registers this as a SYSTEM scheduled task. The dashboard service
# can write the pending file and cannot run nssm, so only this task installs,
# edits, removes, or starts those services.

param(
  [string]$Dir = 'C:\apps\svcdash',
  [switch]$Inventory,
  [switch]$SelfTest
)

$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'

$script:NssmExe = ''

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
  $reg = "HKLM:\SYSTEM\CurrentControlSet\Services\$script:ServiceName\Parameters"
  try {
    $app = (Get-ItemProperty -LiteralPath $reg -Name Application -ErrorAction Stop).Application
    if ($app) {
      $app = [Environment]::ExpandEnvironmentVariables(([string]$app).Trim().Trim('"'))
      if ($app -and (Test-Path -LiteralPath $app)) { return $app }
    }
  } catch {
    Write-Log "Could not read the dashboard program: $($_.Exception.Message)"
  }
  $fallback = 'C:\Program Files\nodejs\node.exe'
  if (Test-Path -LiteralPath $fallback) { return $fallback }
  $node = Get-Command node.exe -ErrorAction SilentlyContinue
  if ($node -and $node.Source) { return $node.Source }
  return $fallback
}

function Get-ServiceExecutable([string]$PathName) {
  if (-not $PathName) { return '' }
  $text = $PathName.Trim()
  if ($text.StartsWith('"')) {
    $end = $text.IndexOf('"', 1)
    if ($end -gt 1) { return $text.Substring(1, $end - 1) }
    return ''
  }
  $match = [regex]::Match($text, '(?i)^(.+?\.exe)(?:\s|$)')
  if ($match.Success) { return $match.Groups[1].Value }
  return ''
}

function Get-NssmFileName([string]$Exe) {
  if (-not $Exe) { return '' }
  $slash = [Math]::Max($Exe.LastIndexOf('\'), $Exe.LastIndexOf('/'))
  if ($slash -ge 0) { return $Exe.Substring($slash + 1) }
  return $Exe
}

function Test-NssmFileName([string]$Exe) {
  # Path.GetFileName throws on quotes and other characters that appear in service paths.
  return (Get-NssmFileName $Exe) -match '^(?i)nssm(?:64)?\.exe$'
}

function Test-SafeServiceName([string]$Name) {
  if (-not $Name -or $Name -eq '.' -or $Name -eq '..') { return $false }
  return $Name -match '^[A-Za-z0-9][A-Za-z0-9 _.()+&-]{0,255}$'
}

function Test-NssmExecutable([string]$PathName) {
  try {
    if (-not $PathName) { return $false }
    if ($PathName -match '(?i)(^|[\s"\\/])nssm(?:64)?\.exe($|[\s"])') { return $true }
    $exe = Get-ServiceExecutable $PathName
    if (-not $exe) { return $false }
    return Test-NssmFileName $exe
  } catch {
    return $false
  }
}

function Get-ServiceImagePath([string]$Name) {
  try {
    if (-not (Test-SafeServiceName $Name)) { return '' }
    $key = "HKLM:\SYSTEM\CurrentControlSet\Services\$Name"
    if (-not (Test-Path -LiteralPath $key)) { return '' }
    return [string](Get-Item -LiteralPath $key).GetValue('ImagePath')
  } catch {
    return ''
  }
}

function Test-NssmRegistry([string]$Name) {
  # NSSM stores the program under Parameters\Application. The image path is the
  # usual signal; this catches a service whose PathName the parser cannot read.
  try {
    if (-not (Test-SafeServiceName $Name)) { return $false }
    $key = "HKLM:\SYSTEM\CurrentControlSet\Services\$Name\Parameters"
    if (-not (Test-Path -LiteralPath $key)) { return $false }
    $item = Get-Item -LiteralPath $key
    $app = $item.GetValue('Application')
    if ($null -eq $app -or -not ([string]$app).Trim()) { return $false }
    if ($null -ne $item.GetValue('AppDirectory')) { return $true }
    if ($null -ne $item.GetValue('AppParameters')) { return $true }
    if ($null -ne $item.GetValue('AppStdout')) { return $true }
    if (Test-Path -LiteralPath (Join-Path $key 'AppExit')) { return $true }
    return $false
  } catch {
    return $false
  }
}

function Add-NssmCandidate($list, [string]$Path) {
  if (-not $Path) { return }
  if ($list.Contains($Path)) { return }
  [void]$list.Add($Path)
}

function Find-NssmExe($services) {
  $candidates = New-Object System.Collections.Generic.List[string]
  foreach ($svc in @($services)) {
    try {
      if (-not $svc) { continue }
      $paths = @([string]$svc.PathName)
      if ($svc.Name) { $paths += Get-ServiceImagePath ([string]$svc.Name) }
      foreach ($raw in $paths) {
        $exe = Get-ServiceExecutable $raw
        if ($exe -and (Test-NssmFileName $exe)) { Add-NssmCandidate $candidates $exe }
      }
    } catch {
      Write-Log "Skipped a service while finding nssm.exe: $($_.Exception.Message)"
    }
  }
  $cmd = Get-Command nssm.exe -ErrorAction SilentlyContinue
  if (-not $cmd) { $cmd = Get-Command nssm -ErrorAction SilentlyContinue }
  if ($cmd -and $cmd.Source -and ([string]$cmd.Source -match '(?i)\.exe$')) { Add-NssmCandidate $candidates ([string]$cmd.Source) }
  $roots = @(
    "$env:ProgramFiles\nssm",
    "${env:ProgramFiles(x86)}\nssm",
    'C:\nssm',
    'C:\tools\nssm',
    'C:\ProgramData\chocolatey\lib\NSSM\tools',
    'C:\ProgramData\chocolatey\bin'
  )
  foreach ($root in $roots) {
    foreach ($rel in @('win64\nssm.exe', 'win32\nssm.exe', 'nssm.exe')) {
      Add-NssmCandidate $candidates (Join-Path $root $rel)
    }
  }
  foreach ($path in $candidates) {
    try {
      if ($path -and (Test-Path -LiteralPath $path)) { return (Resolve-Path -LiteralPath $path).Path }
    } catch {
      Write-Log "Skipped nssm candidate: $($_.Exception.Message)"
    }
  }
  return ''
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

function Invoke-Nssm([string]$Label, [string[]]$NssmArgs) {
  if (-not $script:NssmExe) { throw 'nssm.exe was not found.' }
  $outFile = Join-Path $env:TEMP ("svcdash-nssm-cmd-out-" + [guid]::NewGuid().ToString('n'))
  $errFile = Join-Path $env:TEMP ("svcdash-nssm-cmd-err-" + [guid]::NewGuid().ToString('n'))
  try {
    $proc = Start-Process -FilePath $script:NssmExe -ArgumentList (Format-Arguments $NssmArgs) -Wait -PassThru -WindowStyle Hidden `
      -RedirectStandardOutput $outFile -RedirectStandardError $errFile
    if ($proc.ExitCode -eq 0) { return }
    $detail = ''
    if (Test-Path -LiteralPath $errFile) { $detail = [string](Get-Content -LiteralPath $errFile -Raw) }
    if (-not $detail.Trim() -and (Test-Path -LiteralPath $outFile)) { $detail = [string](Get-Content -LiteralPath $outFile -Raw) }
    $detail = ($detail -replace '\s+', ' ').Trim()
    if ($detail.Length -gt 240) { $detail = $detail.Substring(0, 240) }
    if ($detail) { throw "nssm could not $Label (exit $($proc.ExitCode)). $detail" }
    throw "nssm could not $Label (exit $($proc.ExitCode))."
  } finally {
    Remove-Item -LiteralPath $outFile, $errFile -Force -ErrorAction SilentlyContinue
  }
}

function Set-OrReset([string]$Name, [string]$Parameter, [string]$Value) {
  if ([string]::IsNullOrEmpty($Value)) {
    Invoke-Nssm "clear $Parameter" @('reset', $Name, $Parameter)
  } else {
    Invoke-Nssm "set $Parameter" @('set', $Name, $Parameter, $Value)
  }
}

function Convert-Startup($service) {
  try {
    if ($service.StartMode -eq 'Disabled') { return 'disabled' }
    if ($service.StartMode -eq 'Manual') { return 'manual' }
    # Some services deny this property. A throw here used to abandon the whole list.
    $delayed = $false
    try { $delayed = [bool]$service.DelayedAutoStart } catch { $delayed = $false }
    if ($delayed) { return 'delayed' }
  } catch { }
  return 'auto'
}

function Get-RegDword($props, [string]$Name) {
  if (-not $props -or -not $props.PSObject.Properties[$Name]) { return $null }
  $value = $props.$Name
  if ($null -eq $value -or $value -is [string]) { return $null }
  return [uint32]$value
}

function Get-RegText($props, [string]$Name) {
  if (-not $props -or -not $props.PSObject.Properties[$Name]) { return '' }
  $value = $props.$Name
  if ($null -eq $value) { return '' }
  return [Environment]::ExpandEnvironmentVariables(([string]$value).Trim().Trim('"'))
}

function Get-RotateBytes($props) {
  $low = Get-RegDword $props 'AppRotateBytes'
  $high = Get-RegDword $props 'AppRotateBytesHigh'
  if ($null -eq $low -and $null -eq $high) { return 0 }
  if ($null -eq $low) { $low = [uint32]0 }
  if ($null -eq $high) { $high = [uint32]0 }
  $bytes = ([int64]$high * 4294967296) + [int64]$low
  if ($bytes -lt 0) { return 0 }
  if ($bytes -gt 1099511627776) { return 1099511627776 }
  return $bytes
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
  if (Test-NssmRegistry $Name) { return $true }
  try {
    $svc = Get-CimInstance Win32_Service -Filter ("Name='{0}'" -f $Name.Replace("'", "''"))
  } catch {
    return $false
  }
  if (-not $svc) { return $false }
  if (Test-NssmExecutable ([string]$svc.PathName)) { return $true }
  return (Test-NssmExecutable (Get-ServiceImagePath $Name))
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
  if ($exit -ne 'Restart' -and $exit -ne 'Exit' -and $exit -ne 'Ignore' -and $exit -ne 'Suicide') { throw 'Exit action was not recognized.' }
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

function Read-ServiceSettings([string]$Name) {
  $blank = @{
    application = ''; parameters = ''; directory = ''; stdout = ''; stderr = ''
    rotateFiles = $false; rotateOnline = $false; rotateBytes = 0
    exit = 'Restart'; restartDelay = 0; throttle = 1500; environment = @()
  }
  $key = "HKLM:\SYSTEM\CurrentControlSet\Services\$Name\Parameters"
  if (-not (Test-Path -LiteralPath $key)) { return $blank }
  $props = Get-ItemProperty -LiteralPath $key
  $envLines = @()
  if ($props.PSObject.Properties['AppEnvironmentExtra'] -and $props.AppEnvironmentExtra) {
    $envLines = @($props.AppEnvironmentExtra | ForEach-Object { "$_".Trim() } | Where-Object { $_ -match '^[A-Za-z_][A-Za-z0-9_]*=' })
  }
  $exit = 'Restart'
  $exitKey = Join-Path $key 'AppExit'
  if (Test-Path -LiteralPath $exitKey) {
    $rawExit = [string](Get-Item -LiteralPath $exitKey).GetValue('')
    if ($rawExit -eq 'Exit' -or $rawExit -eq 'Ignore' -or $rawExit -eq 'Suicide' -or $rawExit -eq 'Restart') { $exit = $rawExit }
  }
  $delay = Get-RegDword $props 'AppRestartDelay'
  $throttle = Get-RegDword $props 'AppThrottle'
  $rotate = Get-RegDword $props 'AppRotateFiles'
  $online = Get-RegDword $props 'AppRotateOnline'
  return @{
    application  = (To-DisplayPath (Get-RegText $props 'Application'))
    parameters   = ((Get-RegText $props 'AppParameters') -replace '\r?\n', ' ').Trim()
    directory    = (To-DisplayPath (Get-RegText $props 'AppDirectory'))
    stdout       = (To-DisplayPath (Get-RegText $props 'AppStdout'))
    stderr       = (To-DisplayPath (Get-RegText $props 'AppStderr'))
    rotateFiles  = ($null -ne $rotate -and $rotate -ne 0)
    rotateOnline = ($null -ne $online -and $online -ne 0)
    rotateBytes  = (Get-RotateBytes $props)
    exit         = $exit
    restartDelay = $(if ($null -eq $delay) { 0 } else { [int64]$delay })
    throttle     = $(if ($null -eq $throttle) { 1500 } else { [int64]$throttle })
    environment  = @($envLines)
  }
}

function Grant-Ace([string]$Path, [string]$Ace) {
  # A missing account makes icacls fail the whole command, so each grant is separate.
  # stderr stays off the console; a real failure is written to logs\nssm.log.
  $prev = $ErrorActionPreference
  $ErrorActionPreference = 'Continue'
  try {
    & icacls.exe $Path /grant $Ace 2>&1 | Out-Null
  } finally {
    $ErrorActionPreference = $prev
  }
  if ($LASTEXITCODE -ne 0) {
    Write-Log "Could not grant $Ace on $Path (icacls $LASTEXITCODE)."
  }
}

function Save-NssmJson([string]$Json) {
  $outDir = Join-Path $Dir 'collected'
  New-Item -ItemType Directory -Force -Path $outDir | Out-Null
  # install.ps1 removes inherited access on this folder. A new file can then be
  # invisible to NT SERVICE\svcdash, and Node reports that as a missing list.
  Grant-Ace $outDir 'Administrators:(OI)(CI)F'
  Grant-Ace $outDir 'SYSTEM:(OI)(CI)F'
  Grant-Ace $outDir 'NT SERVICE\svcdash:(OI)(CI)RX'
  $outPath = Join-Path $outDir 'nssm.json'
  $utf8 = New-Object System.Text.UTF8Encoding $false
  $tmp = Join-Path $outDir 'nssm.json.tmp'
  try {
    [System.IO.File]::WriteAllText($tmp, $Json, $utf8)
    if (Test-Path -LiteralPath $outPath) { Remove-Item -LiteralPath $outPath -Force }
    [System.IO.File]::Move($tmp, $outPath)
  } catch {
    [System.IO.File]::WriteAllText($outPath, $Json, $utf8)
    Remove-Item -LiteralPath $tmp -Force -ErrorAction SilentlyContinue
  }
  Grant-Ace $outPath 'Administrators:F'
  Grant-Ace $outPath 'SYSTEM:F'
  Grant-Ace $outPath 'NT SERVICE\svcdash:R'
}

function ConvertTo-JsonString([string]$Text) {
  if ($null -eq $Text) { return 'null' }
  $safe = $Text.Replace('\', '\\').Replace('"', '\"').Replace("`r", '\r').Replace("`n", '\n')
  if ($safe.Length -gt 240) { $safe = $safe.Substring(0, 240) }
  return '"' + $safe + '"'
}

function Convert-InventoryJson($payload) {
  try {
    Add-Type -AssemblyName System.Web.Extensions
    $serializer = New-Object System.Web.Script.Serialization.JavaScriptSerializer
    $serializer.MaxJsonLength = 8388608
    return $serializer.Serialize($payload)
  } catch {
    Write-Log "Could not encode the NSSM list: $($_.Exception.Message)"
  }
  # One service becomes an object under Windows PowerShell 5.1. The page accepts that.
  return (ConvertTo-Json -InputObject $payload -Depth 6 -Compress)
}

function Write-MinimalInventory([string]$Why) {
  if (-not $Why) { $Why = 'The NSSM list could not be written.' }
  $stamp = (Get-Date).ToUniversalTime().ToString('o')
  $body = '{"generatedAt":"' + $stamp + '","error":' + (ConvertTo-JsonString $Why) + ',"services":[]}'
  Save-NssmJson $body
  Write-Warning $Why
}

function Write-Inventory([string]$errorText) {
  $services = New-Object System.Collections.ArrayList
  $self = Get-SelfName
  $foundServices = New-Object System.Collections.ArrayList
  try {
    foreach ($svc in @(Get-CimInstance Win32_Service)) {
      try {
        $name = [string]$svc.Name
        $path = [string]$svc.PathName
        $image = Get-ServiceImagePath $name
        if ((Test-NssmExecutable $path) -or (Test-NssmExecutable $image) -or (Test-NssmRegistry $name)) {
          [void]$foundServices.Add($svc)
        }
      } catch {
        Write-Log "Skipped a service while listing NSSM: $($_.Exception.Message)"
      }
    }
  } catch {
    if (-not $errorText) { $errorText = "Could not list Windows services: $($_.Exception.Message)" }
    Write-Log $errorText
  }
  try {
    if (-not $script:NssmExe) { $script:NssmExe = Find-NssmExe $foundServices }
  } catch {
    Write-Log "Could not find nssm.exe: $($_.Exception.Message)"
  }
  if (-not $script:NssmExe -and -not $errorText) {
    $errorText = 'nssm.exe was not found. The list is from Windows, and changes apply once nssm.exe is available.'
  }
  foreach ($svc in $foundServices) {
    try {
      $name = [string]$svc.Name
      $settings = $null
      try {
        $settings = Read-ServiceSettings $name
      } catch {
        Write-Log "Could not read ${name}: $($_.Exception.Message)"
        $settings = @{
          application = ''; parameters = ''; directory = ''; stdout = ''; stderr = ''
          rotateFiles = $false; rotateOnline = $false; rotateBytes = 0
          exit = 'Restart'; restartDelay = 0; throttle = 1500; environment = @()
        }
      }
      $description = (([string]$svc.Description) -replace '\s+', ' ').Trim()
      $item = @{
        name          = $name
        displayName   = [string]$svc.DisplayName
        description   = $description
        state         = [string]$svc.State
        startup       = (Convert-Startup $svc)
        account       = [string]$svc.StartName
        application   = $settings.application
        parameters    = $settings.parameters
        directory     = $settings.directory
        stdout        = $settings.stdout
        stderr        = $settings.stderr
        rotateFiles   = [bool]$settings.rotateFiles
        rotateOnline  = [bool]$settings.rotateOnline
        rotateBytes   = $settings.rotateBytes
        exit          = $settings.exit
        restartDelay  = $settings.restartDelay
        throttle      = $settings.throttle
        environment   = @($settings.environment)
        self          = ($name -eq $self)
      }
      if ($item.description.Length -gt 1024) { $item.description = $item.description.Substring(0, 1024) }
      if ($item.parameters.Length -gt 4000) { $item.parameters = $item.parameters.Substring(0, 4000) }
      [void]$services.Add($item)
    } catch {
      Write-Log "Skipped a service while writing the NSSM list: $($_.Exception.Message)"
    }
  }
  if ($services.Count -eq 0 -and ((-not $errorText) -or $errorText -like 'nssm.exe was not found*')) {
    $image = Get-ServiceImagePath $self
    if ($image.Length -gt 160) { $image = $image.Substring(0, 160) }
    if (-not $image) { $image = '(no image path)' }
    $errorText = "No NSSM services were found. Dashboard image: $image"
  }

  $payload = @{
    generatedAt = (Get-Date).ToUniversalTime().ToString('o')
    error       = $(if ($errorText) { $errorText } else { $null })
    services    = @($services.ToArray())
  }
  Save-NssmJson (Convert-InventoryJson $payload)
  Write-Output ("NSSM services: {0}" -f $services.Count)
  if ($errorText) { Write-Warning $errorText }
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
    if (-not $script:NssmExe) { throw 'nssm.exe was not found.' }
    Write-Log "Applying $action $name"
    Write-Status 'applying' $action $name $null
    if ($action -eq 'install') {
      if (Get-Service -Name $name -ErrorAction SilentlyContinue) { throw "$name is already a Windows service." }
      Invoke-Nssm 'install the service' @('install', $name, (To-WinPath ([string]$doc.spec.application)))
      try {
        Set-ServiceSettings $name $doc.spec
      } catch {
        try { Invoke-Nssm 'remove the new service' @('remove', $name, 'confirm') } catch { Write-Log $_.Exception.Message }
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

function Invoke-SelfTest {
  function Assert-Equal($label, $actual, $expected) {
    if ([string]$actual -ne [string]$expected) { throw "$label : '$actual' <> '$expected'" }
  }
  Assert-Equal 'plain' (Get-ServiceExecutable 'C:\nssm\nssm.exe') 'C:\nssm\nssm.exe'
  Assert-Equal 'quoted' (Get-ServiceExecutable '"C:\Program Files\nssm\win64\nssm.exe"') 'C:\Program Files\nssm\win64\nssm.exe'
  Assert-Equal 'spaces' (Get-ServiceExecutable 'C:\Program Files\nssm\nssm.exe') 'C:\Program Files\nssm\nssm.exe'
  Assert-Equal 'args' (Get-ServiceExecutable 'C:\nssm\nssm.exe run') 'C:\nssm\nssm.exe'
  if (Test-NssmExecutable 'C:\tools\notnssm.exe') { throw 'notnssm.exe was treated as nssm' }
  if (Test-NssmExecutable '"C:\tools\notnssm.exe"') { throw 'quoted notnssm.exe was treated as nssm' }
  if (-not (Test-NssmExecutable 'C:\nssm\nssm.exe')) { throw 'nssm.exe was missed' }
  if (-not (Test-NssmExecutable '"C:\Program Files\nssm\nssm.exe"')) { throw 'quoted nssm.exe was missed' }
  if (-not (Test-NssmExecutable 'C:\apps\nssm\nssm64.exe')) { throw 'nssm64.exe was missed' }
  if (-not (Test-NssmExecutable '\??\C:\Program Files\nssm\nssm.exe')) { throw 'device path was missed' }
  $threw = $false
  try { [void](Test-NssmExecutable 'C:\bad|path\nssm.exe') } catch { $threw = $true }
  if ($threw) { throw 'a bad path made the NSSM test throw' }
  if (Test-NssmExecutable 'C:\tools\notnssm.exe extra') { throw 'notnssm.exe with args was treated as nssm' }
  if (Test-NssmRegistry 'svcdash-no-such-service') { throw 'a missing service looked like NSSM' }
  $manual = Convert-Startup ([pscustomobject]@{ StartMode = 'Manual'; DelayedAutoStart = $true })
  if ($manual -ne 'manual') { throw "manual startup became $manual" }
  $bytes = Get-RotateBytes ([pscustomobject]@{ AppRotateBytes = 5242880; AppRotateBytesHigh = 0 })
  if ($bytes -ne 5242880) { throw "rotate bytes $bytes" }
  if ((Get-RotateBytes ([pscustomobject]@{})) -ne 0) { throw 'missing rotate bytes' }
  $exitKey = Join-Path 'HKLM:\SYSTEM\CurrentControlSet\Services\svcdash\Parameters' 'AppExit'
  Assert-Equal 'exit key' $exitKey 'HKLM:\SYSTEM\CurrentControlSet\Services\svcdash\Parameters\AppExit'
  Write-Output 'selftest ok'
}

if ($SelfTest) {
  Invoke-SelfTest
  $probe = Join-Path $env:TEMP ("svcdash-nssm-selftest-" + [guid]::NewGuid().ToString('n'))
  $savedDir = $Dir
  try {
    $Dir = $probe
    Write-Inventory $null
    $file = Join-Path $probe 'collected\nssm.json'
    if (-not (Test-Path -LiteralPath $file)) { throw 'inventory file was not written' }
    $raw = Get-Content -LiteralPath $file -Raw
    if ($raw -notmatch '"generatedAt"') { throw 'inventory has no generatedAt' }
    if ($raw -notmatch '"services"\s*:\s*\[') { throw 'inventory services is not an array' }
  } finally {
    $Dir = $savedDir
    Remove-Item -LiteralPath $probe -Recurse -Force -ErrorAction SilentlyContinue
  }
  exit 0
}

$identity = [Security.Principal.WindowsIdentity]::GetCurrent()
$principal = New-Object Security.Principal.WindowsPrincipal($identity)
$isSystem = $identity.User.Value -eq 'S-1-5-18'
$isAdmin = $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
if (-not $isSystem -and -not $isAdmin) {
  throw 'Run this script as administrator.'
}

$script:ServiceName = Get-SelfName
try {
  $script:NssmExe = Find-NssmExe @()
} catch {
  Write-Log "Could not find nssm.exe: $($_.Exception.Message)"
  $script:NssmExe = ''
}
if (-not $script:NssmExe) { Write-Log 'nssm.exe was not found from a service path or PATH.' }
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
  Write-Inventory $null
} catch {
  $why = $_.Exception.Message
  if (-not $why) { $why = 'The NSSM list could not be written.' }
  Write-Log "Could not list NSSM services: $why"
  try {
    Write-Inventory $why
  } catch {
    Write-Log "Could not write the NSSM list: $($_.Exception.Message)"
    try { Write-MinimalInventory $why } catch { Write-Log "Could not write a fallback NSSM list: $($_.Exception.Message)" }
  }
}

$written = Join-Path $Dir 'collected\nssm.json'
if (-not (Test-Path -LiteralPath $written)) {
  throw "The NSSM list was not written to $written"
}

if ($failed) { exit 1 }
exit 0
