#!/usr/bin/env node
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";

function mask(value) {
  if (typeof value !== "string" || value.length < 8) return "missing";
  return `${value.slice(0, 5)}...len=${value.length}`;
}

function fail(message) {
  console.error(`FAIL ${message}`);
  process.exitCode = 1;
}

function pass(message) {
  console.log(`OK   ${message}`);
}

const settingsPath = path.join(os.homedir(), ".pi", "agent", "settings.json");
let settings;
try {
  settings = JSON.parse(fs.readFileSync(settingsPath, "utf8"));
  pass(`settings JSON parsed: ${settingsPath}`);
} catch (err) {
  fail(`settings JSON invalid or missing: ${settingsPath} (${err.message})`);
  process.exit();
}

const cfg = settings.slackHomebase ?? settings["slack-homebase"];
if (!cfg) {
  fail("slackHomebase block missing");
  process.exit();
}

pass(`botToken ${mask(cfg.botToken)}`);
pass(`appToken ${mask(cfg.appToken)}`);
pass(cfg.authorizedUsers ? `authorizedUsers configured: ${cfg.authorizedUsers.length}` : "authorizedUsers omitted: everyone in workspace can use it");

const cwd = cfg.cwd ? path.resolve(cfg.cwd) : process.cwd();
if (fs.existsSync(cwd)) pass(`agent cwd exists: ${cwd}`);
else fail(`agent cwd does not exist: ${cwd}`);

let pi = spawnSync("pi", ["--version"], { encoding: "utf8" });
if (pi.status !== 0) {
  let localPiPath = path.resolve(os.platform() === "win32" ? "node_modules/.bin/pi.cmd" : "node_modules/.bin/pi");
  if (os.platform() === "win32") {
    localPiPath = `"${localPiPath}"`;
  }
  pi = spawnSync(localPiPath, ["--version"], { encoding: "utf8", shell: true });
}
if (pi.status === 0) pass(`pi found: ${pi.stdout.trim() || pi.stderr.trim()}`);
else fail("pi command not found or failed");

async function slack(method, token, body = {}) {
  const res = await fetch(`https://slack.com/api/${method}`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(body),
  });
  return await res.json();
}

if (cfg.botToken) {
  const auth = await slack("auth.test", cfg.botToken);
  if (auth.ok) pass(`Slack bot auth OK: ${auth.team} / ${auth.user}`);
  else fail(`Slack bot auth failed: ${auth.error}`);
}

if (cfg.appToken) {
  const socket = await slack("apps.connections.open", cfg.appToken);
  if (socket.ok && socket.url) pass("Slack app token / Socket Mode OK");
  else fail(`Slack app token failed: ${socket.error}`);
}

if (!process.exitCode) {
  console.log("Doctor passed. Run `npm start` to test foreground mode.");
}
