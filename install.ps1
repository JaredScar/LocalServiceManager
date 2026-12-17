#Requires -RunAsAdministrator
# Installs the service dashboard as a locked-down Windows service.
# Safe to re-run: it recreates the service and re-applies permissions
# (re-run it after adding services or log paths to config.json).
# To install or update from a GitHub release, run ServiceDashboard-Setup.exe.
# setup.ps1 does the same thing from PowerShell: it downloads a complete copy
# into this folder, then runs this script.

param(
  [string]$Dir  = "C:\apps\svcdash",
  [string]$Node = "C:\Program Files\nodejs\node.exe"
)

$ErrorActionPreference = 'Stop'
$svc = 'svcdash'

if (-not (Test-Path "$Dir\server.js")) { throw "server.js not found in $Dir. Copy the svcdash folder there first." }
if (-not (Test-Path $Node))            { throw "Node not found at $Node. Pass -Node with the right path." }
if (-not (Get-Command nssm -ErrorAction SilentlyContinue)) { throw "nssm is not on PATH." }

try {
  $config = Get-Content "$Dir\config.json" -Raw | ConvertFrom-Json
} catch {
  throw "config.json is not valid JSON. Use forward slashes in paths (C:/apps/...). Details: $($_.Exception.Message)"
}

New-Item -ItemType Directory "$Dir\logs" -Force | Out-Null

# --- (Re)create the service ---
if (Get-Service $svc -ErrorAction SilentlyContinue) {
  Stop-Service $svc -ErrorAction SilentlyContinue
  nssm remove $svc confirm | Out-Null
  Start-Sleep 2
}

nssm install $svc $Node "server.js" | Out-Null
nssm set $svc DisplayName "Service Dashboard" | Out-Null
nssm set $svc AppDirectory $Dir | Out-Null
nssm set $svc AppStdout "$Dir\logs\out.log" | Out-Null
nssm set $svc AppStderr "$Dir\logs\err.log" | Out-Null
nssm set $svc AppRotateFiles 1 | Out-Null
nssm set $svc AppRotateOnline 1 | Out-Null
nssm set $svc AppRotateBytes 5242880 | Out-Null
nssm set $svc Start SERVICE_DELAYED_AUTO_START | Out-Null
nssm set $svc AppExit Default Restart | Out-Null
nssm set $svc AppRestartDelay 5000 | Out-Null
# The page uses this to tell an installed copy apart from a checkout it must not overwrite.
nssm set $svc AppEnvironmentExtra "SVCDASH_SERVICE=1" | Out-Null

# Run as its own virtual account, not Administrator or SYSTEM
sc.exe config $svc obj= "NT SERVICE\$svc" | Out-Null

# --- File permissions: read its own code, write only its own logs ---
icacls $Dir         /grant "NT SERVICE\${svc}:(OI)(CI)RX" | Out-Null
icacls "$Dir\logs"  /grant "NT SERVICE\${svc}:(OI)(CI)M"  | Out-Null
# config.json decides what the dashboard may control, so the dashboard itself must not be able to edit it
icacls "$Dir\config.json" /inheritance:r /grant "Administrators:F" "SYSTEM:F" "NT SERVICE\${svc}:R" | Out-Null

# state: history and site checks, written by the dashboard
New-Item -ItemType Directory "$Dir\state" -Force | Out-Null
icacls "$Dir\state" /grant "NT SERVICE\${svc}:(OI)(CI)M" | Out-Null

# collected: written only by the SYSTEM collector task; the dashboard can only read it
New-Item -ItemType Directory "$Dir\collected" -Force | Out-Null
icacls "$Dir\collected" /inheritance:r /grant "Administrators:(OI)(CI)F" "SYSTEM:(OI)(CI)F" "NT SERVICE\${svc}:(OI)(CI)RX" | Out-Null
if ($LASTEXITCODE -ne 0) {
  Write-Warning "Could not set permissions on $Dir\collected (icacls $LASTEXITCODE). The NSSM list may stay hidden from the dashboard."
}

# collect.ps1 and update.ps1 run as SYSTEM, so only administrators may change them
icacls "$Dir\collect.ps1" /inheritance:r /grant "Administrators:F" "SYSTEM:F" "NT SERVICE\${svc}:R" | Out-Null
if (Test-Path "$Dir\update.ps1") {
  icacls "$Dir\update.ps1" /inheritance:r /grant "Administrators:F" "SYSTEM:F" "NT SERVICE\${svc}:R" | Out-Null
}
if (Test-Path "$Dir\lib\apply-config.ps1") {
  icacls "$Dir\lib\apply-config.ps1" /inheritance:r /grant "Administrators:F" "SYSTEM:F" "NT SERVICE\${svc}:R" | Out-Null
}
if (Test-Path "$Dir\lib\nssm-manage.ps1") {
  icacls "$Dir\lib\nssm-manage.ps1" /inheritance:r /grant "Administrators:F" "SYSTEM:F" "NT SERVICE\${svc}:R" | Out-Null
}
if (Test-Path "$Dir\version.json") {
  icacls "$Dir\version.json" /inheritance:r /grant "Administrators:F" "SYSTEM:F" "NT SERVICE\${svc}:R" | Out-Null
}

"`n--- Log access ---"
$logPaths = @()
foreach ($s in $config.services) { $logPaths += @($s.logs) }
if ($config.attackSources) {
  if ($config.attackSources.mariadbLog) { $logPaths += $config.attackSources.mariadbLog }
  if ($config.attackSources.caddyLogs)  { $logPaths += $config.attackSources.caddyLogs }
}
foreach ($p in ($logPaths | Select-Object -Unique)) {
    $win = $p -replace '/', '\'
    if (Test-Path $win -PathType Container) {
      icacls $win /grant "NT SERVICE\${svc}:(OI)(CI)RX" | Out-Null
      "Read access: $win"
    } elseif (Test-Path $win -PathType Leaf) {
      icacls $win /grant "NT SERVICE\${svc}:R" | Out-Null
      "Read access: $win"
    } else {
      Write-Warning "Not found, fix this path in config.json: $win"
    }
}

# --- Service control permissions ---
# Adds one entry to each controllable service's permissions so NT SERVICE\svcdash can
# query, start, stop and restart it. Nothing else on the system is affected.
"`n--- Service control ---"
$sidLine = (sc.exe showsid $svc) | Select-String 'SERVICE SID:'
$sid = ($sidLine.ToString() -split ':\s*', 2)[1].Trim()
$rights = 'CCLCSWRPWPDTLOCRRC'   # query config/status, list dependents, start, stop, pause, interrogate, read
$self = if ($config.self) { $config.self } else { 'svcdash' }

foreach ($s in $config.services) {
  $name = $s.name
  if ($name -ieq $self) { continue }
  if (-not (Get-Service $name -ErrorAction SilentlyContinue)) { Write-Warning "Service not installed, skipped: $name"; continue }

  $sddl = ((sc.exe sdshow $name) -join '').Trim()
  # Remove any entry we added before, so re-runs stay clean
  $sddl = $sddl -replace "\(A;;[A-Z]+;;;$([regex]::Escape($sid))\)", ''

  $allowed = ($config.allowControl -ne $false) -and ($s.control -ne $false)
  if ($allowed) {
    # Insert our entry at the end of the DACL (before the SACL if there is one)
    $m = [regex]::Match($sddl, '^(?<pre>.*?D:[A-Z]*)(?<aces>(\([^)]*\))*)(?<rest>.*)$')
    if (-not $m.Success) { Write-Warning "Could not parse permissions for $name, skipped"; continue }
    $sddl = $m.Groups['pre'].Value + $m.Groups['aces'].Value + "(A;;$rights;;;$sid)" + $m.Groups['rest'].Value
  }

  $result = sc.exe sdset $name $sddl
  if ($LASTEXITCODE -ne 0) { Write-Warning "Failed to update permissions for ${name}: $result"; continue }
  if ($allowed) { "Can control: $name" } else { "Read-only:   $name" }
}

# --- Collector scheduled task (runs as SYSTEM every 2 minutes) ---
"`n--- Collector ---"
$taskName = 'svcdash-collector'
$taskPath = '\svcdash\'
$action = New-ScheduledTaskAction -Execute 'powershell.exe' `
  -Argument "-NoProfile -NonInteractive -ExecutionPolicy Bypass -File `"$Dir\collect.ps1`" -OutDir `"$Dir\collected`""
$every = New-ScheduledTaskTrigger -Once -At (Get-Date).AddMinutes(1) -RepetitionInterval (New-TimeSpan -Minutes 2) -RepetitionDuration (New-TimeSpan -Days 3650)
$boot = New-ScheduledTaskTrigger -AtStartup
$principal = New-ScheduledTaskPrincipal -UserId 'SYSTEM' -LogonType ServiceAccount -RunLevel Highest
$settings = New-ScheduledTaskSettingsSet -ExecutionTimeLimit (New-TimeSpan -Minutes 5) -MultipleInstances IgnoreNew -StartWhenAvailable
Register-ScheduledTask -TaskName $taskName -TaskPath $taskPath -Action $action -Trigger $every, $boot -Principal $principal -Settings $settings `
  -Description 'Service Dashboard: collects listening ports, firewall rules and logon events for the Security page.' -Force | Out-Null
Start-ScheduledTask -TaskPath $taskPath -TaskName $taskName
"Scheduled task: $taskPath$taskName (every 2 minutes, as SYSTEM)"

# The service may start these tasks. It may not change them. flags must be 0;
# passing 4 raises "Value does not fall within the expected range."
function Grant-TaskStart([string]$Name, [string]$AccountSid, [string]$Fallback) {
  try {
    $scheduler = New-Object -ComObject Schedule.Service
    $scheduler.Connect()
    $task = $scheduler.GetFolder('\svcdash').GetTask($Name)
    $sddl = ([string]$task.GetSecurityDescriptor(4)).Replace([string][char]0, '').Trim()
    if ($sddl -notlike "*${AccountSid}*") {
      $task.SetSecurityDescriptor($sddl + "(A;;GRGX;;;$AccountSid)", 0)
    }
  } catch {
    Write-Warning "$Fallback $($_.Exception.Message)"
  }
}

# --- Updater scheduled task (runs as SYSTEM about once an hour) ---
if (Test-Path "$Dir\update.ps1") {
  "`n--- Updates ---"
  $updateName = 'svcdash-update'
  $updateAction = New-ScheduledTaskAction -Execute 'powershell.exe' `
    -Argument "-NoProfile -NonInteractive -ExecutionPolicy Bypass -File `"$Dir\update.ps1`" -Dir `"$Dir`""
  $updateEvery = New-ScheduledTaskTrigger -Once -At (Get-Date).AddMinutes(5) -RepetitionInterval (New-TimeSpan -Hours 1) -RepetitionDuration (New-TimeSpan -Days 3650)
  $updateBoot = New-ScheduledTaskTrigger -AtStartup
  $updateSettings = New-ScheduledTaskSettingsSet -ExecutionTimeLimit (New-TimeSpan -Minutes 15) -MultipleInstances IgnoreNew -StartWhenAvailable
  Register-ScheduledTask -TaskName $updateName -TaskPath $taskPath -Action $updateAction -Trigger $updateEvery, $updateBoot -Principal $principal -Settings $updateSettings `
    -Description 'Service Dashboard: installs a newer GitHub release. Keeps config.json, state, collected, and logs.' -Force | Out-Null
  # Let the service start this task, not change it. Check now uses that. The hourly trigger still runs if this fails.
  Grant-TaskStart $updateName $sid 'Could not let the dashboard start the updater task. It still runs about once an hour.'
  "Scheduled task: $taskPath$updateName (about once an hour, as SYSTEM)"
}

# --- Settings task (SYSTEM). The dashboard queues a file; this task is what writes config.json. ---
if (Test-Path "$Dir\lib\apply-config.ps1") {
  "`n--- Settings ---"
  $configName = 'svcdash-config'
  $configAction = New-ScheduledTaskAction -Execute 'powershell.exe' `
    -Argument "-NoProfile -NonInteractive -ExecutionPolicy Bypass -File `"$Dir\lib\apply-config.ps1`" -Dir `"$Dir`""
  $configEvery = New-ScheduledTaskTrigger -Once -At (Get-Date).AddMinutes(1) -RepetitionInterval (New-TimeSpan -Minutes 1) -RepetitionDuration (New-TimeSpan -Days 3650)
  $configBoot = New-ScheduledTaskTrigger -AtStartup
  $configSettings = New-ScheduledTaskSettingsSet -ExecutionTimeLimit (New-TimeSpan -Minutes 10) -MultipleInstances IgnoreNew -StartWhenAvailable
  Register-ScheduledTask -TaskName $configName -TaskPath $taskPath -Action $configAction -Trigger $configEvery, $configBoot -Principal $principal -Settings $configSettings `
    -Description 'Service Dashboard: applies settings saved in the dashboard. Writes config.json and restarts the service.' -Force | Out-Null
  # Let the service start this task, not change it. A failure here only means a save waits for the next minute.
  Grant-TaskStart $configName $sid 'Could not let the dashboard start the settings task. Saves still apply within a minute.'
  "Scheduled task: $taskPath$configName (when settings are saved, as SYSTEM)"
}

# --- NSSM task (SYSTEM). The dashboard queues a file; this task runs nssm. ---
if (Test-Path "$Dir\lib\nssm-manage.ps1") {
  "`n--- NSSM ---"
  $nssmName = 'svcdash-nssm'
  $nssmAction = New-ScheduledTaskAction -Execute 'powershell.exe' `
    -Argument "-NoProfile -NonInteractive -ExecutionPolicy Bypass -File `"$Dir\lib\nssm-manage.ps1`" -Dir `"$Dir`""
  $nssmEvery = New-ScheduledTaskTrigger -Once -At (Get-Date).AddMinutes(1) -RepetitionInterval (New-TimeSpan -Minutes 1) -RepetitionDuration (New-TimeSpan -Days 3650)
  $nssmBoot = New-ScheduledTaskTrigger -AtStartup
  $nssmSettings = New-ScheduledTaskSettingsSet -ExecutionTimeLimit (New-TimeSpan -Minutes 5) -MultipleInstances IgnoreNew -StartWhenAvailable
  Register-ScheduledTask -TaskName $nssmName -TaskPath $taskPath -Action $nssmAction -Trigger $nssmEvery, $nssmBoot -Principal $principal -Settings $nssmSettings `
    -Description 'Service Dashboard: lists NSSM services and applies installs, edits, and start/stop from the NSSM page.' -Force | Out-Null
  Grant-TaskStart $nssmName $sid 'Could not let the dashboard start the NSSM task. Changes still apply within a minute.'
  # A previous run can still be inside its five-minute limit. IgnoreNew would
  # then drop this start, and the page would keep the old missing list.
  Stop-ScheduledTask -TaskPath $taskPath -TaskName $nssmName -ErrorAction SilentlyContinue
  Start-ScheduledTask -TaskPath $taskPath -TaskName $nssmName
  "Scheduled task: $taskPath$nssmName (when NSSM services are changed, as SYSTEM)"
  # Write the list here. The scheduled task is asynchronous, and the dashboard
  # cannot start it when the grant above fails, so the page would stay empty.
  try {
    & "$Dir\lib\nssm-manage.ps1" -Dir $Dir -Inventory
  } catch {
    Write-Warning "Could not list NSSM services: $($_.Exception.Message)"
  }
  $nssmFile = Join-Path $Dir 'collected\nssm.json'
  if (Test-Path -LiteralPath $nssmFile) {
    icacls $nssmFile /grant "Administrators:F" | Out-Null
    icacls $nssmFile /grant "SYSTEM:F" | Out-Null
    icacls $nssmFile /grant "NT SERVICE\${svc}:R" | Out-Null
  } else {
    Write-Warning "The NSSM list was not written. See $Dir\logs\nssm.log"
  }
}

$out = "$Dir\collected\security.json"
for ($i = 0; $i -lt 30 -and -not (Test-Path $out); $i++) { Start-Sleep 2 }
if (Test-Path $out) {
  $c = Get-Content $out -Raw | ConvertFrom-Json
  "First collection: $(@($c.listeners).Count) listening ports, $(@($c.firewall.rules).Count) firewall rules, $(@($c.logons.failed).Count) failed logons in 24h"
  foreach ($e in @($c.errors)) { if ($e) { Write-Warning "Collector: $e" } }
  if ($c.logons -and $c.logons.failureAuditing -eq $false) {
    Write-Warning "Failed-logon auditing is off. Turn it on: auditpol /set /subcategory:`"Logon`" /success:enable /failure:enable"
  }
} else {
  Write-Warning "The collector hasn't produced data yet. Check Task Scheduler > svcdash > svcdash-collector."
}

# --- Start and verify ---
Start-Service $svc
Start-Sleep 3
""
Get-CimInstance Win32_Service -Filter "Name='$svc'" | Select-Object Name, State, StartMode, StartName | Format-Table -AutoSize

try {
  $port = if ($config.port) { $config.port } else { 3090 }
  $r = Invoke-WebRequest "http://127.0.0.1:$port/healthz" -UseBasicParsing
  "Health check: $($r.Content) -> open http://127.0.0.1:$port in a browser on this server"
} catch {
  Write-Warning "Health check failed. See $Dir\logs\err.log"
}
