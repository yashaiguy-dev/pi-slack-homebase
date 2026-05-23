param(
  [string]$TaskName = "PiSlackHomebase"
)

Unregister-ScheduledTask -TaskName $TaskName -Confirm:$false
Write-Host "Uninstalled Windows task: $TaskName"
