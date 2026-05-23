# Pi Slack Homebase Setup Guide

This guide is for an end user who wants to run Pi Coding Agent from Slack with
the fewest possible steps.

## What You Need

You only need two Slack tokens:

- Bot token: starts with `xoxb-`
- App-level token: starts with `xapp-`

Do not paste these tokens into source code, GitHub, screenshots, or public docs.
They are stored locally in:

```text
~/.pi/agent/settings.json
```

## Create the Slack App

1. Go to <https://api.slack.com/apps>.
2. Choose **Create New App**.
3. Choose **From a manifest**.
4. Paste the contents of `slack-app-manifest.json`.
5. Install the app to your Slack workspace.
6. Copy the **Bot User OAuth Token** from OAuth settings. It starts with `xoxb-`.
7. Create an **App-Level Token** with `connections:write`. It starts with `xapp-`.

## Three-Step Setup

Run these commands from the `pi-slack-homebase` folder.

### 1. Install

```bash
npm install
```

### 2. Configure With Your Tokens

```bash
npm run configure -- --bot xoxb-your-token --app xapp-your-token --everyone
```

That is the only required configuration. By default, everyone in the Slack
workspace can use the bot.

To restrict access to specific Slack member IDs:

```bash
npm run configure -- --bot xoxb-your-token --app xapp-your-token --allow U123,U456
```

### 3. Start

Foreground test mode:

```bash
npm start
```

Then DM the Slack bot:

```text
say exactly: hello from pi homebase
```

If it replies, setup works.

## Background Mode

After `npm start` works, install background mode.

### Mac

```bash
npm run launchd:install
```

Uninstall:

```bash
npm run launchd:uninstall
```

Logs:

```text
logs/pi-slack-homebase.stdout.log
logs/pi-slack-homebase.stderr.log
```

### Windows

Run PowerShell from the package folder:

```powershell
powershell -ExecutionPolicy Bypass -File .\scripts\install-windows-task.ps1
```

Uninstall:

```powershell
powershell -ExecutionPolicy Bypass -File .\scripts\uninstall-windows-task.ps1
```

## Ask Any Coding Agent To Set It Up

Copy/paste this into any coding agent:

```text
Set up Pi Slack Homebase in this folder.

I have two Slack tokens:
- Bot token: xoxb-PASTE-HERE
- App token: xapp-PASTE-HERE

Follow AGENTS.md. Do not hardcode my local paths into committed files. Store the
tokens only in ~/.pi/agent/settings.json. Run npm install, configure the package,
run npm run doctor, test with npm start, and after the Slack bot replies, install
background mode for my OS.
```

## What The Bot Supports

Normal Slack messages:

- DM the bot
- Mention the bot in a channel
- Reply in an existing bot-owned thread

Commands:

```text
status
stop
share /path/to/file.ext
```

Behavior:

- Each Slack thread gets its own persistent Pi conversation.
- Slack file attachments are downloaded and passed to Pi as local file paths.
- If Pi creates a file and replies with the absolute path, the file is uploaded
  back to Slack automatically.

## Troubleshooting

Run:

```bash
npm run doctor
```

Common issues:

- Wrong Slack bot token
- Wrong Slack app token
- App-Level Token missing `connections:write`
- Slack app was not installed to the workspace
- Pi model provider/API key is invalid
- Another copy of the same Slack app is already connected through Socket Mode

If Slack receives messages but the bot does not answer, test Pi directly:

```bash
pi -p "reply with only: pi works"
```

If that fails, fix Pi model/provider auth first.
