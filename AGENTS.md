# Pi Slack Homebase Agent Setup Guide

Use this guide when an AI coding agent is asked to install, test, or ship this
package for a user. Do not hardcode local absolute paths into committed files.

## Goal

Configure Pi Slack Homebase so Slack messages route to persistent Pi SDK
sessions, one Pi conversation per Slack thread.

## Rules

- Put Slack tokens only in `~/.pi/agent/settings.json`.
- Never put tokens in `package.json`, `slack-app-manifest.json`, source files,
  README examples, launchd plists committed to the repo, or shell history if you
  can avoid it.
- Prefer scripts in `scripts/` over manual JSON edits.
- Do not assume the checkout path. Derive it from the current directory.
- The agent working directory should be the user's project/workspace, not
  necessarily this package directory.

## Setup

1. Install dependencies:

   ```bash
   npm install
   ```

2. Configure local Pi settings:

   ```bash
   npm run configure -- --bot xoxb-... --app xapp-... --everyone
   ```

   Use `--allow U123,U456` instead of `--everyone` to restrict access.

3. Verify:

   ```bash
   npm run doctor
   npm start
   ```

## Mac Background Mode

After foreground Slack testing succeeds:

```bash
npm run launchd:install
```

Logs are written to `logs/pi-slack-homebase.stdout.log` and
`logs/pi-slack-homebase.stderr.log`.

Uninstall:

```bash
npm run launchd:uninstall
```

## Windows Background Mode

After foreground Slack testing succeeds:

```powershell
powershell -ExecutionPolicy Bypass -File .\scripts\install-windows-task.ps1
```

Uninstall:

```powershell
powershell -ExecutionPolicy Bypass -File .\scripts\uninstall-windows-task.ps1
```
