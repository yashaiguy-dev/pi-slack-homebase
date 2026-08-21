$StartupFolder = Join-Path $env:APPDATA "Microsoft\Windows\Start Menu\Programs\Startup"
$VbsPath = Join-Path $StartupFolder "PiSlackHomebase.vbs"

# Resolve absolute root path
$Root = (Resolve-Path $PSScriptRoot).Path

# Generate VBScript dynamically with correct absolute path
$VbsContent = @"
Set WshShell = CreateObject("WScript.Shell")
WshShell.CurrentDirectory = "$Root"
WshShell.Run """C:\Program Files\nodejs\node.exe"" scripts/daemon.mjs", 0, false
"@

[System.IO.File]::WriteAllText($VbsPath, $VbsContent)

# Invoke using WMI to run in the background (escapes the parent shell job)
Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{CommandLine = "wscript.exe `"$VbsPath`""} | Out-Null

Start-Sleep -Seconds 1

$proc = Get-CimInstance Win32_Process -Filter "Name = 'node.exe'" | Where-Object { $_.CommandLine -like "*daemon.mjs*" }
if ($proc) {
    Write-Host "Slack Bot is running in the background (PID: $($proc.ProcessId))."
} else {
    Write-Warning "Could not confirm if the Slack Bot started successfully."
}
