#!/usr/bin/env node
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  DefaultResourceLoader,
  SessionManager,
  SettingsManager,
  createAgentSession,
  defineTool,
  getAgentDir,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

const STATE_DIR = path.join(os.homedir(), ".pi", "agent", "slack-homebase");
const STATE_FILE = path.join(STATE_DIR, "state.json");
const MAX_SLACK_LEN = 3900;
const SHAREABLE_EXTENSIONS = new Set([
  "png", "jpg", "jpeg", "gif", "svg", "webp", "heic", "tiff", "bmp",
  "mp4", "mov", "webm", "mkv", "avi", "m4v",
  "mp3", "wav", "flac", "ogg", "m4a", "aac",
  "pdf", "csv", "xlsx", "txt", "html", "md", "json", "yaml", "yml", "log",
  "zip", "tar", "gz", "tgz",
]);
const ABS_PATH_RE = /(?:^|[\s([`"'])(\/(?:Users|tmp|var|private|opt|mnt|home)[^\s'"<>|*?\)\]`]+\.(\w{1,8}))/gim;
const MD_PATH_RE = /!?\[[^\]]*]\(([^)\s]+\.(\w{1,8}))\)/gim;
const LABELLED_PATH_RE = /(?:saved to|output|output file|file|path|wrote|created|generated|final)[\s:]+([^\s'"<>|*?`]+\.(\w{1,8}))/gim;

function log(...args) {
  console.log(new Date().toISOString(), ...args);
}

function readJson(file, fallback = {}) {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return fallback;
  }
}

function loadSettings() {
  const raw = readJson(path.join(os.homedir(), ".pi", "agent", "settings.json"));
  const cfg = raw.slackHomebase ?? raw["slack-homebase"] ?? {};
  const envUsers = (process.env.AUTHORIZED_USERS ?? "").split(",").map((v) => v.trim()).filter(Boolean);
  return {
    botToken: cfg.botToken ?? process.env.SLACK_BOT_TOKEN ?? "",
    appToken: cfg.appToken ?? process.env.SLACK_APP_TOKEN ?? "",
    authorizedUsers: cfg.authorizedUsers ?? (envUsers.length ? envUsers : undefined),
    defaultChannel: cfg.defaultChannel ?? process.env.SLACK_DEFAULT_CHANNEL,
    mirrorToolsToSlack: cfg.mirrorToolsToSlack ?? false,
    autoUploadPaths: cfg.autoUploadPaths ?? true,
    maxSlackMessageLength: cfg.maxSlackMessageLength ?? MAX_SLACK_LEN,
    cwd: cfg.cwd ?? process.env.PI_SLACK_HOMEBASE_CWD ?? process.cwd(),
    agentDir: cfg.agentDir ?? getAgentDir(),
  };
}

function loadState() {
  const state = readJson(STATE_FILE, { threads: {} });
  return state && state.threads ? state : { threads: {} };
}

async function saveState(state) {
  await fsp.mkdir(STATE_DIR, { recursive: true });
  await fsp.writeFile(STATE_FILE, `${JSON.stringify(state, null, 2)}\n`, "utf8");
}

function chunk(text, limit) {
  if (text.length <= limit) return [text];
  const out = [];
  let rest = text;
  while (rest) {
    if (rest.length <= limit) {
      out.push(rest);
      break;
    }
    let splitAt = rest.lastIndexOf("\n", limit);
    if (splitAt < Math.floor(limit * 0.5)) splitAt = rest.lastIndexOf(" ", limit);
    if (splitAt < Math.floor(limit * 0.5)) splitAt = limit;
    out.push(rest.slice(0, splitAt));
    rest = rest.slice(splitAt).replace(/^\s+/, "");
  }
  return out;
}

function safeFileName(name) {
  return String(name || "attachment").replace(/[^a-zA-Z0-9._-]/g, "_").slice(0, 160) || "attachment";
}

function resolveCandidatePath(candidate, cwd) {
  const cleaned = String(candidate || "").trim().replace(/[.,;:]+$/g, "");
  const expanded = cleaned.startsWith("~/") ? path.join(os.homedir(), cleaned.slice(2)) : cleaned;
  const candidates = path.isAbsolute(expanded) ? [expanded] : [path.resolve(cwd, expanded), path.resolve(process.cwd(), expanded)];
  for (const fp of candidates) {
    try {
      if (fs.statSync(fp).isFile()) return fp;
    } catch {}
  }
  return null;
}

function extractShareablePaths(text, cwd) {
  const seen = new Set();
  const out = [];
  const consider = (raw, ext) => {
    if (!SHAREABLE_EXTENSIONS.has(String(ext).toLowerCase())) return;
    const resolved = resolveCandidatePath(raw, cwd);
    if (!resolved || seen.has(resolved)) return;
    seen.add(resolved);
    out.push(resolved);
  };
  for (const re of [ABS_PATH_RE, MD_PATH_RE, LABELLED_PATH_RE]) {
    re.lastIndex = 0;
    for (const match of text.matchAll(re)) consider(match[1] ?? "", match[2] ?? "");
  }
  return out;
}

function extractAssistantText(message) {
  if (!message || message.role !== "assistant") return "";
  if (message.stopReason === "error" || typeof message.errorMessage === "string") {
    return `Pi model request failed: ${String(message.errorMessage || "unknown model error")}`;
  }
  if (typeof message.text === "string") return message.text;
  if (typeof message.content === "string") return message.content;
  if (Array.isArray(message.content)) {
    return message.content.map((part) => {
      if (typeof part === "string") return part;
      if (part?.type === "text" && typeof part.text === "string") return part.text;
      if (typeof part?.content === "string") return part.content;
      return "";
    }).filter(Boolean).join("");
  }
  return "";
}

class SlackHomebaseDaemon {
  constructor() {
    this.settings = loadSettings();
    this.state = loadState();
    this.threads = new Map();
    this.userNames = new Map();
    this.processed = new Map();
    this.socket = null;
    this.botUserId = null;
    this.stopping = false;
    this.reconnectTimer = null;
    for (const [threadTs, state] of Object.entries(this.state.threads)) {
      this.threads.set(threadTs, { state, queue: [], busy: false, stopped: false });
    }
  }

  authorized(userId) {
    const allowed = this.settings.authorizedUsers;
    return !allowed || allowed.length === 0 || allowed.includes(userId);
  }

  async slack(method, body = {}, token = this.settings.botToken) {
    const response = await fetch(`https://slack.com/api/${method}`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json; charset=utf-8" },
      body: JSON.stringify(body),
    });
    const data = await response.json();
    if (!response.ok || !data.ok) throw new Error(`Slack ${method} failed: ${data.error ?? response.statusText}`);
    return data;
  }

  async post(channel, threadTs, text) {
    for (const part of chunk(String(text), this.settings.maxSlackMessageLength ?? MAX_SLACK_LEN)) {
      await this.slack("chat.postMessage", { channel, text: part, ...(threadTs ? { thread_ts: threadTs } : {}) });
    }
  }

  async react(channel, timestamp, name, add = true) {
    try {
      await this.slack(add ? "reactions.add" : "reactions.remove", { channel, timestamp, name });
    } catch {}
  }

  async upload(filePath, channel, threadTs, message, title) {
    const stat = await fsp.stat(filePath);
    if (!stat.isFile()) throw new Error(`Not a file: ${filePath}`);
    const filename = title || path.basename(filePath);
    const meta = await this.slack("files.getUploadURLExternal", { filename, length: stat.size });
    const bytes = await fsp.readFile(filePath);
    const uploadRes = await fetch(meta.upload_url, { method: "POST", headers: { "Content-Type": "application/octet-stream" }, body: bytes });
    if (!uploadRes.ok) throw new Error(`Slack upload failed: ${uploadRes.statusText}`);
    await this.slack("files.completeUploadExternal", {
      files: [{ id: meta.file_id, title: filename }],
      channel_id: channel,
      ...(threadTs ? { thread_ts: threadTs } : {}),
      ...(message ? { initial_comment: message } : {}),
    });
  }

  async downloadFiles(event) {
    const files = Array.isArray(event.files) ? event.files : [];
    const out = [];
    for (const file of files) {
      const url = file.url_private_download || file.url_private;
      if (!url) continue;
      const suffix = path.extname(safeFileName(file.name)) || ".bin";
      const target = path.join(os.tmpdir(), `slack-${Date.now()}-${Math.random().toString(36).slice(2)}${suffix}`);
      const res = await fetch(url, { headers: { Authorization: `Bearer ${this.settings.botToken}` } });
      if (!res.ok) continue;
      await fsp.writeFile(target, Buffer.from(await res.arrayBuffer()));
      out.push(target);
    }
    return out;
  }

  async resolveUser(userId) {
    if (this.userNames.has(userId)) return this.userNames.get(userId);
    try {
      const data = await this.slack("users.info", { user: userId });
      const name = data.user?.profile?.real_name || data.user?.profile?.display_name || data.user?.name || userId;
      this.userNames.set(userId, name);
      return name;
    } catch {
      return userId;
    }
  }

  rememberThread(threadTs, channel, userId) {
    const existing = this.threads.get(threadTs);
    if (existing) {
      existing.state.channel = channel;
      existing.state.userId = userId;
      existing.state.lastMessageAt = Date.now();
      this.state.threads[threadTs] = existing.state;
      void saveState(this.state);
      return existing;
    }
    const state = this.state.threads[threadTs] ?? { channel, userId, createdAt: Date.now(), lastMessageAt: Date.now() };
    state.channel = channel;
    state.userId = userId;
    state.lastMessageAt = Date.now();
    this.state.threads[threadTs] = state;
    const runtime = { state, queue: [], busy: false, stopped: false };
    this.threads.set(threadTs, runtime);
    void saveState(this.state);
    return runtime;
  }

  buildPrompt(item) {
    const fileBlock = item.files.length ? `${item.files.map((fp) => `The user attached a Slack file. Read it at: ${fp}`).join("\n")}\n\n` : "";
    return [
      `[${item.userName}] says:`,
      `${fileBlock}${item.text || "Describe what you see in the attached file(s)."}`,
      "",
      "[Slack context]",
      `channel: ${item.channel}`,
      `thread_ts: ${item.threadTs}`,
      `message_ts: ${item.messageTs}`,
      `user_id: ${item.userId}`,
      "",
      "[System: If you produce a file the user should see (video, image, PDF, audio, doc), end your reply with the absolute path on its own line. The Slack homebase daemon will auto-upload it to this Slack thread.]",
    ].join("\n");
  }

  buildTools(threadTs, runtime) {
    return [
      defineTool({
        name: "slack_send",
        label: "Slack Send",
        description: "Send a message to the current Slack thread or another Slack thread.",
        parameters: Type.Object({ text: Type.String(), channel: Type.Optional(Type.String()), thread_ts: Type.Optional(Type.String()) }),
        execute: async (_id, params) => {
          await this.post(params.channel ?? runtime.state.channel, params.thread_ts ?? threadTs, params.text);
          return { content: [{ type: "text", text: "Sent Slack message." }], details: {} };
        },
      }),
      defineTool({
        name: "slack_upload",
        label: "Slack Upload",
        description: "Upload a local file or inline content to Slack.",
        parameters: Type.Object({
          path: Type.Optional(Type.String()),
          content: Type.Optional(Type.String()),
          filename: Type.Optional(Type.String()),
          message: Type.Optional(Type.String()),
          channel: Type.Optional(Type.String()),
          thread_ts: Type.Optional(Type.String()),
        }),
        execute: async (_id, params) => {
          let uploadPath = params.path ? resolveCandidatePath(params.path, this.settings.cwd) : null;
          if (!uploadPath && params.content != null) {
            const filename = safeFileName(params.filename || "slack-homebase-snippet.txt");
            uploadPath = path.join(os.tmpdir(), `slack-homebase-${Date.now()}-${filename}`);
            await fsp.writeFile(uploadPath, params.content, "utf8");
          }
          if (!uploadPath) throw new Error("Provide either an existing local path or inline content.");
          await this.upload(uploadPath, params.channel ?? runtime.state.channel, params.thread_ts ?? threadTs, params.message, params.filename);
          return { content: [{ type: "text", text: `Uploaded ${uploadPath}.` }], details: {} };
        },
      }),
      defineTool({
        name: "slack_read_thread",
        label: "Slack Read Thread",
        description: "Read recent messages from the current Slack thread.",
        parameters: Type.Object({ channel: Type.Optional(Type.String()), thread_ts: Type.Optional(Type.String()), limit: Type.Optional(Type.Number()) }),
        execute: async (_id, params) => {
          const data = await this.slack("conversations.replies", { channel: params.channel ?? runtime.state.channel, ts: params.thread_ts ?? threadTs, limit: params.limit ?? 20 });
          const lines = (data.messages ?? []).map((m) => `[${m.ts}] ${m.user || m.bot_id || "unknown"}: ${m.text || ""}`);
          return { content: [{ type: "text", text: lines.join("\n") || "(no messages)" }], details: {} };
        },
      }),
      defineTool({
        name: "slack_react",
        label: "Slack React",
        description: "Add an emoji reaction to a Slack message.",
        parameters: Type.Object({ emoji: Type.String(), timestamp: Type.Optional(Type.String()), channel: Type.Optional(Type.String()) }),
        execute: async (_id, params) => {
          await this.react(params.channel ?? runtime.state.channel, params.timestamp ?? runtime.current?.item.messageTs ?? threadTs, params.emoji.replace(/^:|:$/g, ""));
          return { content: [{ type: "text", text: "Added reaction." }], details: {} };
        },
      }),
      defineTool({
        name: "slack_post_channel",
        label: "Slack Post Channel",
        description: "Post a message to a Slack channel, optionally in a thread.",
        parameters: Type.Object({ channel: Type.Optional(Type.String()), text: Type.String(), thread_ts: Type.Optional(Type.String()) }),
        execute: async (_id, params) => {
          const channel = params.channel ?? this.settings.defaultChannel;
          if (!channel) throw new Error("No channel provided and no defaultChannel configured.");
          await this.post(channel, params.thread_ts, params.text);
          return { content: [{ type: "text", text: "Posted channel message." }], details: {} };
        },
      }),
    ];
  }

  async ensureSession(threadTs, runtime) {
    if (runtime.session) return runtime.session;
    const settingsManager = SettingsManager.create(this.settings.cwd, this.settings.agentDir);
    const loader = new DefaultResourceLoader({
      cwd: this.settings.cwd,
      agentDir: this.settings.agentDir,
      settingsManager,
      noExtensions: true,
      appendSystemPromptOverride: (base) => [
        ...base,
        [
          "You are being controlled from Slack through Pi Slack Homebase.",
          `The active Slack thread timestamp is ${threadTs}.`,
          "Answer normally. Assistant messages are mirrored to Slack automatically.",
          "Use slack_upload for files or long artifacts.",
        ].join("\n"),
      ],
    });
    await loader.reload();
    const sessionManager = runtime.state.sessionFile && fs.existsSync(runtime.state.sessionFile)
      ? SessionManager.open(runtime.state.sessionFile, undefined, this.settings.cwd)
      : SessionManager.create(this.settings.cwd);
    const { session } = await createAgentSession({
      cwd: this.settings.cwd,
      agentDir: this.settings.agentDir,
      settingsManager,
      resourceLoader: loader,
      sessionManager,
      customTools: this.buildTools(threadTs, runtime),
    });
    runtime.session = session;
    runtime.state.sessionFile = session.sessionFile;
    this.state.threads[threadTs] = runtime.state;
    await saveState(this.state);
    runtime.unsubscribe = session.subscribe((event) => void this.handleSessionEvent(threadTs, runtime, event));
    return session;
  }

  async handleSessionEvent(threadTs, runtime, event) {
    if (event.type === "tool_execution_start") {
      if (runtime.current) runtime.current.lastTool = event.toolName;
      if (this.settings.mirrorToolsToSlack && runtime.current && !runtime.stopped) {
        await this.post(runtime.state.channel, threadTs, `Tool: ${event.toolName}`);
      }
      return;
    }
    if (event.type === "message_end") {
      if (runtime.stopped || !runtime.current) return;
      const text = extractAssistantText(event.message);
      if (!text.trim()) return;
      runtime.current.lastText = text.slice(0, 400);
      await this.post(runtime.state.channel, threadTs, text);
      if (this.settings.autoUploadPaths !== false) {
        for (const fp of extractShareablePaths(text, this.settings.cwd)) {
          await this.upload(fp, runtime.state.channel, threadTs).catch((err) =>
            this.post(runtime.state.channel, threadTs, `Tried to upload ${fp} but failed: ${String(err)}`),
          );
        }
      }
    }
  }

  async drain(threadTs, runtime) {
    if (runtime.busy || runtime.queue.length === 0 || this.stopping) return;
    const item = runtime.queue.shift();
    runtime.busy = true;
    runtime.stopped = false;
    runtime.current = { item, startedAt: Date.now() };
    await this.react(item.channel, item.messageTs, "eyes", true);
    try {
      const session = await this.ensureSession(threadTs, runtime);
      await session.prompt(this.buildPrompt(item), { source: "extension" });
    } catch (err) {
      if (!runtime.stopped) await this.post(item.channel, threadTs, `Pi failed: ${String(err)}`);
    } finally {
      await this.react(item.channel, item.messageTs, "eyes", false);
      runtime.busy = false;
      runtime.current = undefined;
      runtime.stopped = false;
      void this.drain(threadTs, runtime);
    }
  }

  dedup(key) {
    const now = Date.now();
    for (const [existing, ts] of this.processed) if (now - ts > 10 * 60_000) this.processed.delete(existing);
    if (this.processed.has(key)) return true;
    this.processed.set(key, now);
    return false;
  }

  async handleCommand(item, runtime) {
    const command = item.text.trim();
    if (/^(?:\/)?(?:stop|cancel|abort|kill|quit)\s*\??$/i.test(command)) {
      if (!runtime.current || !runtime.session) await this.post(item.channel, item.threadTs, "Nothing is running in this thread right now.");
      else {
        runtime.stopped = true;
        await runtime.session.abort();
        await this.post(item.channel, item.threadTs, "Stopped the running Pi task. The thread session is preserved.");
      }
      return true;
    }
    if (/^(?:\/)?(?:status|progress|update|running|check)\s*\??$/i.test(command)) {
      if (runtime.current) {
        const elapsed = Math.floor((Date.now() - runtime.current.startedAt) / 1000);
        const lines = [`A Pi job is running for ${Math.floor(elapsed / 60)}m ${elapsed % 60}s.`, `Queued messages: ${runtime.queue.length}`];
        if (runtime.current.lastTool) lines.push(`Last tool: ${runtime.current.lastTool}`);
        if (runtime.current.lastText) lines.push(`Last text: ${runtime.current.lastText}`);
        await this.post(item.channel, item.threadTs, lines.join("\n"));
      } else {
        await this.post(item.channel, item.threadTs, `No active Pi job in this thread. Queued messages: ${runtime.queue.length}.`);
      }
      return true;
    }
    const shareMatch = command.match(/^(?:\/)?share\s+(.+)$/i);
    if (shareMatch) {
      const resolved = resolveCandidatePath(shareMatch[1].trim().replace(/^`|`$/g, ""), this.settings.cwd);
      if (!resolved) await this.post(item.channel, item.threadTs, `Could not find a file at ${shareMatch[1].trim()}.`);
      else await this.upload(resolved, item.channel, item.threadTs, `Shared ${path.basename(resolved)}`);
      return true;
    }
    return false;
  }

  async enqueue(event, forceMention = false) {
    if (event.subtype && event.subtype !== "file_share") return;
    if (event.bot_id || event.user === this.botUserId) return;
    const channel = event.channel;
    const userId = event.user;
    const messageTs = event.ts;
    if (!channel || !userId || !messageTs) return;
    const rawText = String(event.text ?? "");
    const threadTs = event.thread_ts ?? event.ts;
    const isDm = event.channel_type === "im" || event.channel_type === "mpim";
    const isMention = forceMention || (this.botUserId ? rawText.includes(`<@${this.botUserId}>`) : false);
    const isTracked = Boolean(this.state.threads[threadTs]) || this.threads.has(threadTs);
    if (!isDm && !isMention && !isTracked) return;
    if (this.dedup(event.client_msg_id || `${event.type}:${channel}:${messageTs}:${userId}:${rawText}`)) return;
    if (!this.authorized(userId)) {
      await this.post(channel, threadTs, "I only respond to authorized users.");
      return;
    }
    const text = this.botUserId ? rawText.replace(new RegExp(`<@${this.botUserId}>\\s*`, "g"), "").trim() : rawText.trim();
    const userName = await this.resolveUser(userId);
    const files = await this.downloadFiles(event);
    const item = { channel, threadTs, messageTs, userId, userName, text, files, timestamp: messageTs };
    const runtime = this.rememberThread(threadTs, channel, userId);
    if (await this.handleCommand(item, runtime)) return;
    if (!item.text && item.files.length === 0) return;
    runtime.queue.push(item);
    void this.drain(threadTs, runtime);
  }

  async handleFrame(raw) {
    let data;
    try { data = JSON.parse(raw); } catch { return; }
    if (data.envelope_id && this.socket?.readyState === WebSocket.OPEN) {
      this.socket.send(JSON.stringify({ envelope_id: data.envelope_id }));
    }
    if (data.type !== "events_api") return;
    const event = data.payload?.event;
    if (!event) return;
    if (data.payload?.event_id && this.dedup(data.payload.event_id)) return;
    if (event.type === "message") await this.enqueue(event);
    else if (event.type === "app_mention") await this.enqueue(event, true);
  }

  async connect() {
    if (this.stopping) return;
    try {
      const opened = await this.slack("apps.connections.open", {}, this.settings.appToken);
      this.socket?.close();
      this.socket = new WebSocket(opened.url);
      this.socket.addEventListener("open", () => log("Slack Socket Mode connected"));
      this.socket.addEventListener("message", (event) => void this.handleFrame(String(event.data)).catch((err) => log("frame failed", err)));
      this.socket.addEventListener("close", () => {
        log("Slack socket closed");
        this.scheduleReconnect();
      });
      this.socket.addEventListener("error", () => log("Slack socket error"));
    } catch (err) {
      log("Slack connection failed", err);
      this.scheduleReconnect();
    }
  }

  scheduleReconnect() {
    if (this.stopping) return;
    if (this.reconnectTimer) return;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      void this.connect();
    }, 5000);
  }

  async start() {
    if (!this.settings.botToken || !this.settings.appToken) throw new Error("Missing slackHomebase.botToken or slackHomebase.appToken");
    if (!fs.existsSync(this.settings.cwd)) throw new Error(`Configured cwd does not exist: ${this.settings.cwd}`);
    const auth = await this.slack("auth.test");
    this.botUserId = auth.user_id ?? null;
    log(`Starting Pi Slack Homebase as ${auth.user} in ${auth.team}`);
    log(`Agent cwd: ${this.settings.cwd}`);
    await this.connect();
  }

  async stop() {
    this.stopping = true;
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    this.reconnectTimer = null;
    this.socket?.close();
    for (const runtime of this.threads.values()) {
      runtime.unsubscribe?.();
      runtime.session?.dispose?.();
    }
  }
}

const daemon = new SlackHomebaseDaemon();
process.on("SIGTERM", () => void daemon.stop().finally(() => process.exit(0)));
process.on("SIGINT", () => void daemon.stop().finally(() => process.exit(0)));
process.on("uncaughtException", (err) => {
  console.error(err);
  process.exit(1);
});
process.on("unhandledRejection", (err) => {
  console.error(err);
});

await daemon.start();
