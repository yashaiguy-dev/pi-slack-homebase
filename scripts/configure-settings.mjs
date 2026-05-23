#!/usr/bin/env node
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline/promises";
import { stdin as input, stdout as output } from "node:process";

function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (!arg.startsWith("--")) continue;
    const key = arg.slice(2);
    const next = argv[i + 1];
    if (!next || next.startsWith("--")) {
      out[key] = true;
    } else {
      out[key] = next;
      i += 1;
    }
  }
  return out;
}

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return {};
  }
}

async function promptIfMissing(args, key, label, { secret = false, defaultValue = "" } = {}) {
  if (typeof args[key] === "string" && args[key].trim()) return args[key].trim();
  if (!process.stdin.isTTY) {
    if (defaultValue) return defaultValue;
    throw new Error(`Missing --${key}`);
  }
  const rl = readline.createInterface({ input, output });
  try {
    const suffix = defaultValue ? ` (${defaultValue})` : "";
    const answer = await rl.question(`${label}${suffix}: `);
    const value = answer.trim() || defaultValue;
    if (!value && secret) throw new Error(`Missing ${label}`);
    return value;
  } finally {
    rl.close();
  }
}

const args = parseArgs(process.argv.slice(2));
const settingsPath = path.join(os.homedir(), ".pi", "agent", "settings.json");
const settingsDir = path.dirname(settingsPath);
const packageRoot = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");

const botToken = await promptIfMissing(args, "bot", "Slack bot token (xoxb)");
const appToken = await promptIfMissing(args, "app", "Slack app token (xapp)");
const defaultCwd = process.cwd() === packageRoot ? path.dirname(packageRoot) : process.cwd();
const cwd = typeof args.cwd === "string" && args.cwd.trim() ? args.cwd.trim() : defaultCwd;
const allow = typeof args.allow === "string"
  ? args.allow.split(",").map((v) => v.trim()).filter(Boolean)
  : undefined;

fs.mkdirSync(settingsDir, { recursive: true });
const settings = readJson(settingsPath);
settings.slackHomebase = {
  ...(settings.slackHomebase ?? {}),
  botToken,
  appToken,
  cwd: path.resolve(cwd),
  mirrorToolsToSlack: args["mirror-tools"] === true ? true : (settings.slackHomebase?.mirrorToolsToSlack ?? false),
  autoUploadPaths: args["no-auto-upload"] === true ? false : (settings.slackHomebase?.autoUploadPaths ?? true),
};

if (allow) {
  settings.slackHomebase.authorizedUsers = allow;
} else if (args.everyone === true) {
  delete settings.slackHomebase.authorizedUsers;
}

fs.writeFileSync(settingsPath, `${JSON.stringify(settings, null, 2)}\n`, { mode: 0o600 });

console.log(`Updated ${settingsPath}`);
console.log(`Agent cwd: ${settings.slackHomebase.cwd}`);
console.log(settings.slackHomebase.authorizedUsers ? `Authorized users: ${settings.slackHomebase.authorizedUsers.length}` : "Authorized users: everyone in workspace");
