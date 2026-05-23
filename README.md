# Pi Slack Homebase

Pi Slack Homebase turns Pi Coding Agent into a Slack bot. Slack threads map to
separate persistent Pi SDK sessions, so each Slack thread keeps its own context.

It mirrors the Codex Home Base workflow: queued Slack messages, `stop`,
`status`, `share`, Slack attachment downloads, and auto-upload of generated file
paths.

## Three-Step Quick Start

1. Create a Slack app from `slack-app-manifest.json`, install it, then copy:
   - Bot token: `xoxb-...`
   - App-level token with `connections:write`: `xapp-...`

2. Configure local Pi settings:

   ```bash
   npm install
   npm run configure -- --bot xoxb-your-token --app xapp-your-token --everyone
   npm run doctor
   ```

   Use `--allow U123,U456` instead of `--everyone` to restrict access.

3. Start foreground mode:

   ```bash
   npm start
   ```

Then DM the Slack bot.

## Configuration Location

Tokens are stored only in:

```text
~/.pi/agent/settings.json
```

Example:

```json
{
  "slackHomebase": {
    "botToken": "xoxb-...",
    "appToken": "xapp-...",
    "cwd": "/path/to/workspace",
    "mirrorToolsToSlack": false,
    "autoUploadPaths": true
  }
}
```

If `authorizedUsers` is omitted, everyone in the Slack workspace can use the
bot.

## Mac Background Mode

After foreground testing works:

```bash
npm run launchd:install
```

Logs:

```text
logs/pi-slack-homebase.stdout.log
logs/pi-slack-homebase.stderr.log
```

Stop and remove:

```bash
npm run launchd:uninstall
```

## Windows Background Mode

After foreground testing works, run PowerShell from this package directory:

```powershell
powershell -ExecutionPolicy Bypass -File .\scripts\install-windows-task.ps1
```

Remove:

```powershell
powershell -ExecutionPolicy Bypass -File .\scripts\uninstall-windows-task.ps1
```

## Slack Commands

Send these in a DM or tracked thread:

- `stop`, `cancel`, `abort`, `kill`, `quit`
- `status`, `progress`, `running`, `check`
- `share /absolute/or/project/file.ext`

## Agent Tools

The extension registers:

- `slack_send`
- `slack_upload`
- `slack_read_thread`
- `slack_react`
- `slack_post_channel`

Normal assistant replies are mirrored to Slack automatically.

For a shareable end-user guide, see `USER_SETUP_GUIDE.md`.
