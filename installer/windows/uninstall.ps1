#Requires -RunAsAdministrator
# Removes the service, the collector task, the updater task, the settings task, and the NSSM task. Leaves config.json, state, collected, and logs in place.

$ErrorActionPreference = 'Continue'
Stop-Service svcdash -Force -ErrorAction SilentlyContinue
$nssm = Get-Command nssm -ErrorAction SilentlyContinue
if ($nssm) { & nssm remove svcdash confirm | Out-Null }
Unregister-ScheduledTask -TaskName 'svcdash-collector' -TaskPath '\svcdash\' -Confirm:$false -ErrorAction SilentlyContinue
Unregister-ScheduledTask -TaskName 'svcdash-update' -TaskPath '\svcdash\' -Confirm:$false -ErrorAction SilentlyContinue
Unregister-ScheduledTask -TaskName 'svcdash-config' -TaskPath '\svcdash\' -Confirm:$false -ErrorAction SilentlyContinue
Unregister-ScheduledTask -TaskName 'svcdash-nssm' -TaskPath '\svcdash\' -Confirm:$false -ErrorAction SilentlyContinue
