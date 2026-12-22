<#
.SYNOPSIS
Registers a silent 11:00 PM daily Windows Scheduled Task (OpenTenderIndia_DailySync_11PM)
using headless conhost + hidden non-interactive PowerShell with StartWhenAvailable enabled.
#>

$ErrorActionPreference = "Stop"
$TaskName = "OpenTenderIndia_DailySync_11PM"
$SyncScript = (Resolve-Path (Join-Path $PSScriptRoot "sync_daily.ps1")).Path

$ArgString = "--headless powershell.exe -WindowStyle Hidden -NoProfile -NonInteractive -ExecutionPolicy Bypass -File `"$SyncScript`""

$Action = New-ScheduledTaskAction -Execute "conhost.exe" -Argument $ArgString -WorkingDirectory $PSScriptRoot
$Trigger = New-ScheduledTaskTrigger -Daily -At "23:00"
$Settings = New-ScheduledTaskSettingsSet `
    -StartWhenAvailable `
    -AllowStartIfOnBatteries `
    -DontStopIfGoingOnBatteries `
    -ExecutionTimeLimit (New-TimeSpan -Hours 2)

Register-ScheduledTask `
    -TaskName $TaskName `
    -Action $Action `
    -Trigger $Trigger `
    -Settings $Settings `
    -Description "Silent 11:00 PM daily sync for OpenTender India tender catalog & EHM PDF enrichment." `
    -Force | Out-Null

$Task = Get-ScheduledTask -TaskName $TaskName
$Info = Get-ScheduledTaskInfo -TaskName $TaskName

Write-Host "Registered Scheduled Task: $($Task.TaskName)"
Write-Host "State:              $($Task.State)"
Write-Host "StartWhenAvailable: $($Task.Settings.StartWhenAvailable)"
Write-Host "Execute:            $($Task.Actions[0].Execute) $($Task.Actions[0].Arguments)"
Write-Host "NextRunTime:        $($Info.NextRunTime)"
