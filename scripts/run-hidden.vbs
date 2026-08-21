Set WshShell = CreateObject("WScript.Shell")
WshShell.CurrentDirectory = "C:\Users\alsed\OneDrive\Desktop\Master Folder\Alan Slack\pi-slack-homebase"
WshShell.Run """C:\Program Files\nodejs\node.exe"" scripts/daemon.mjs", 0, false
