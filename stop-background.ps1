$proc = Get-CimInstance Win32_Process -Filter "Name = 'node.exe'" | Where-Object { $_.CommandLine -like "*daemon.mjs*" }
if ($proc) {
    Stop-Process -Id $proc.ProcessId -Force
    Write-Host "Stopped Slack Bot (PID: $($proc.ProcessId))."
} else {
    Write-Host "No running background Slack Bot was found."
}
