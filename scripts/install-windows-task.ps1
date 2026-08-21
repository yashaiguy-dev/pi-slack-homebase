param(
  [string]$Cwd = "",
  [string]$TaskName = "PiSlackHomebase"
)

$Root = Resolve-Path (Join-Path $PSScriptRoot "..")
$Extension = Join-Path $Root "extensions\slack-homebase.ts"

if (-not $Cwd) {
  $Settings = Join-Path $HOME ".pi\agent\settings.json"
  if (Test-Path $Settings) {
    $Json = Get-Content $Settings -Raw | ConvertFrom-Json
    if ($Json.slackHomebase.cwd) { $Cwd = $Json.slackHomebase.cwd }
  }
}
if (-not $Cwd) { $Cwd = (Get-Location).Path }

try {
  $Pi = (Get-Command pi -ErrorAction Stop).Source
} catch {
  $LocalPi = Join-Path $Root "node_modules\.bin\pi.cmd"
  if (Test-Path $LocalPi) {
    $Pi = $LocalPi
  } else {
    Write-Error "Could not find global 'pi' command or local 'pi.cmd' in node_modules\.bin"
    throw $_
  }
}
$Arg = "-NoProfile -ExecutionPolicy Bypass -Command `"Set-Location '$Cwd'; & '$Pi' --no-extensions -e '$Extension'`""
$Action = New-ScheduledTaskAction -Execute "powershell.exe" -Argument $Arg
$Trigger = New-ScheduledTaskTrigger -AtLogOn
$Settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -RestartCount 3 -RestartInterval (New-TimeSpan -Minutes 1)

Register-ScheduledTask -TaskName $TaskName -Action $Action -Trigger $Trigger -Settings $Settings -Force | Out-Null
Start-ScheduledTask -TaskName $TaskName

Write-Host "Installed and started Windows task: $TaskName"
Write-Host "Agent cwd: $Cwd"
