import type { ExtensionAPI, ExtensionContext, ToolDefinition } from "@earendil-works/pi-coding-agent";
import {
  DefaultResourceLoader,
  SessionManager,
  SettingsManager,
  createAgentSession,
  defineTool,
  getAgentDir,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import * as fs from "node:fs";
import * as fsp from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";

type JsonObject = Record<string, any>;

type SlackHomebaseSettings = {
  botToken?: string;
  appToken?: string;
  authorizedUsers?: string[];
  defaultChannel?: string;
  mirrorToolsToSlack?: boolean;
  autoUploadPaths?: boolean;
  maxSlackMessageLength?: number;
  cwd?: string;
  agentDir?: string;
};

type SlackThreadState = {
  channel: string;
  userId: string;
  sessionFile?: string;
  createdAt: number;
  lastMessageAt: number;
};

type PersistedState = {
  threads: Record<string, SlackThreadState>;
};

type SlackInboxItem = {
  channel: string;
  threadTs: string;
  messageTs: string;
  userId: string;
  userName: string;
  text: string;
  files: string[];
  timestamp: string;
};

type RuntimeThread = {
  state: SlackThreadState;
  queue: SlackInboxItem[];
  session?: any;
  unsubscribe?: () => void;
  busy: boolean;
  stopped: boolean;
  current?: {
    item: SlackInboxItem;
    startedAt: number;
    lastTool?: string;
    lastText?: string;
  };
};

const CUSTOM_STATE_DIR = path.join(os.homedir(), ".pi", "agent", "slack-homebase");
const CUSTOM_STATE_FILE = path.join(CUSTOM_STATE_DIR, "state.json");
const DEFAULT_MAX_SLACK_MSG_LEN = 3900;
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

function boolEnv(value: string | undefined, fallback: boolean): boolean {
  if (value == null || value.trim() === "") return fallback;
  return ["1", "true", "yes", "on"].includes(value.toLowerCase());
}

function readJsonFile(filePath: string): any {
  try {
    return JSON.parse(fs.readFileSync(filePath, "utf8"));
  } catch {
    return undefined;
  }
}

function loadPiSettings(): SlackHomebaseSettings {
  const settings = readJsonFile(path.join(os.homedir(), ".pi", "agent", "settings.json"));
  const raw = settings?.slackHomebase ?? settings?.["slack-homebase"] ?? {};
  const envUsers = (process.env.AUTHORIZED_USERS ?? "")
    .split(",")
    .map((v) => v.trim())
    .filter(Boolean);
  return {
    botToken: raw.botToken ?? process.env.SLACK_BOT_TOKEN,
    appToken: raw.appToken ?? process.env.SLACK_APP_TOKEN,
    authorizedUsers: raw.authorizedUsers ?? (envUsers.length > 0 ? envUsers : undefined),
    defaultChannel: raw.defaultChannel ?? process.env.SLACK_DEFAULT_CHANNEL,
    mirrorToolsToSlack: raw.mirrorToolsToSlack ?? boolEnv(process.env.MIRROR_TOOLS_TO_SLACK, false),
    autoUploadPaths: raw.autoUploadPaths ?? true,
    maxSlackMessageLength: raw.maxSlackMessageLength ?? DEFAULT_MAX_SLACK_MSG_LEN,
    cwd: raw.cwd,
    agentDir: raw.agentDir,
  };
}

function loadPersistedState(): PersistedState {
  const parsed = readJsonFile(CUSTOM_STATE_FILE);
  if (parsed && typeof parsed === "object" && parsed.threads && typeof parsed.threads === "object") {
    return { threads: parsed.threads };
  }
  return { threads: {} };
}

async function savePersistedState(state: PersistedState): Promise<void> {
  await fsp.mkdir(CUSTOM_STATE_DIR, { recursive: true });
  await fsp.writeFile(CUSTOM_STATE_FILE, `${JSON.stringify(state, null, 2)}\n`, "utf8");
}

function chunkSlackMessage(text: string, limit: number): string[] {
  if (text.length <= limit) return [text];
  const chunks: string[] = [];
  let rest = text;
  while (rest.length > 0) {
    if (rest.length <= limit) {
      chunks.push(rest);
      break;
    }
    let splitAt = rest.lastIndexOf("\n", limit);
    if (splitAt < Math.floor(limit * 0.5)) splitAt = rest.lastIndexOf(" ", limit);
    if (splitAt < Math.floor(limit * 0.5)) splitAt = limit;
    chunks.push(rest.slice(0, splitAt));
    rest = rest.slice(splitAt).replace(/^\s+/, "");
  }
  return chunks;
}

function stripSlackMention(text: string, botUserId: string | null): string {
  if (!botUserId) return text.trim();
  return text.replace(new RegExp(`<@${botUserId}>\\s*`, "g"), "").trim();
}

function safeFileName(name: string): string {
  return name.replace(/[^a-zA-Z0-9._-]/g, "_").slice(0, 160) || "attachment";
}

function resolveCandidatePath(candidate: string, cwd: string): string | null {
  const cleaned = candidate.trim().replace(/[.,;:]+$/g, "");
  const expanded = cleaned.startsWith("~/") ? path.join(os.homedir(), cleaned.slice(2)) : cleaned;
  const candidates = path.isAbsolute(expanded)
    ? [expanded]
    : [path.resolve(cwd, expanded), path.resolve(process.cwd(), expanded)];
  for (const fp of candidates) {
    try {
      const stat = fs.statSync(fp);
      if (stat.isFile()) return fp;
    } catch {
      // keep looking
    }
  }
  return null;
}

function extractShareablePaths(text: string, cwd: string): string[] {
  const seen = new Set<string>();
  const results: string[] = [];
  const consider = (raw: string, ext: string) => {
    if (!SHAREABLE_EXTENSIONS.has(ext.toLowerCase())) return;
    const resolved = resolveCandidatePath(raw, cwd);
    if (!resolved || seen.has(resolved)) return;
    seen.add(resolved);
    results.push(resolved);
  };
  for (const re of [ABS_PATH_RE, MD_PATH_RE, LABELLED_PATH_RE]) {
    re.lastIndex = 0;
    for (const match of text.matchAll(re)) {
      consider(match[1] ?? "", match[2] ?? "");
    }
  }
  return results;
}

function extractMessageText(message: any): string {
  if (!message || message.role !== "assistant") return "";
  if (message.stopReason === "error" || typeof message.errorMessage === "string") {
    const rawError = String(message.errorMessage || "unknown model error");
    return `Pi model request failed: ${rawError}`;
  }
  if (typeof message.text === "string") return message.text;
  if (typeof message.content === "string") return message.content;
  if (Array.isArray(message.content)) {
    return message.content
      .map((part: any) => {
        if (typeof part === "string") return part;
        if (part?.type === "text" && typeof part.text === "string") return part.text;
        if (typeof part?.content === "string") return part.content;
        return "";
      })
      .filter(Boolean)
      .join("");
  }
  return "";
}

export default function slackHomebase(pi: ExtensionAPI) {
  let settings = loadPiSettings();
  let botToken = settings.botToken ?? "";
  let appToken = settings.appToken ?? "";
  let botUserId: string | null = null;
  let socket: WebSocket | null = null;
  let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  let shuttingDown = false;
  let extensionCtx: ExtensionContext | null = null;
  let persisted = loadPersistedState();
  const threads = new Map<string, RuntimeThread>();
  const userNames = new Map<string, string>();
  const processedEvents = new Map<string, number>();

  function runtimeCwd(): string {
    return settings.cwd || extensionCtx?.cwd || process.cwd();
  }

  function runtimeAgentDir(): string {
    return settings.agentDir || getAgentDir();
  }

  function maxSlackLen(): number {
    return settings.maxSlackMessageLength ?? DEFAULT_MAX_SLACK_MSG_LEN;
  }

  function authorized(userId: string): boolean {
    const allowed = settings.authorizedUsers;
    return !allowed || allowed.length === 0 || allowed.includes(userId);
  }

  function rememberThread(threadTs: string, channel: string, userId: string): RuntimeThread {
    const existing = threads.get(threadTs);
    if (existing) {
      existing.state.channel = channel;
      existing.state.userId = userId;
      existing.state.lastMessageAt = Date.now();
      persisted.threads[threadTs] = existing.state;
      void savePersistedState(persisted);
      return existing;
    }
    const state: SlackThreadState = persisted.threads[threadTs] ?? {
      channel,
      userId,
      createdAt: Date.now(),
      lastMessageAt: Date.now(),
    };
    state.channel = channel;
    state.userId = userId;
    state.lastMessageAt = Date.now();
    persisted.threads[threadTs] = state;
    const runtime: RuntimeThread = { state, queue: [], busy: false, stopped: false };
    threads.set(threadTs, runtime);
    void savePersistedState(persisted);
    return runtime;
  }

  async function slackApi(method: string, body: JsonObject = {}, token = botToken): Promise<any> {
    const response = await fetch(`https://slack.com/api/${method}`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json; charset=utf-8",
      },
      body: JSON.stringify(body),
    });
    const data = await response.json() as any;
    if (!response.ok || !data.ok) {
      throw new Error(`Slack ${method} failed: ${data.error ?? response.statusText}`);
    }
    return data;
  }

  async function postSlackMessage(channel: string, threadTs: string | undefined, text: string): Promise<void> {
    for (const chunk of chunkSlackMessage(text, maxSlackLen())) {
      await slackApi("chat.postMessage", {
        channel,
        text: chunk,
        ...(threadTs ? { thread_ts: threadTs } : {}),
      });
    }
  }

  async function addReaction(channel: string, timestamp: string, name: string): Promise<void> {
    try {
      await slackApi("reactions.add", { channel, timestamp, name });
    } catch {
      // Reaction errors are non-critical and often mean the reaction already exists.
    }
  }

  async function removeReaction(channel: string, timestamp: string, name: string): Promise<void> {
    try {
      await slackApi("reactions.remove", { channel, timestamp, name });
    } catch {
      // Best effort.
    }
  }

  async function uploadFileToSlack(filePath: string, channel: string, threadTs?: string, message?: string, title?: string): Promise<void> {
    const stat = await fsp.stat(filePath);
    if (!stat.isFile()) throw new Error(`Not a file: ${filePath}`);
    const filename = title || path.basename(filePath);
    const uploadMeta = await slackApi("files.getUploadURLExternal", {
      filename,
      length: stat.size,
    });
    const bytes = await fsp.readFile(filePath);
    const uploadResponse = await fetch(uploadMeta.upload_url, {
      method: "POST",
      headers: { "Content-Type": "application/octet-stream" },
      body: bytes as any,
    });
    if (!uploadResponse.ok) {
      throw new Error(`Slack upload URL failed: ${uploadResponse.statusText}`);
    }
    await slackApi("files.completeUploadExternal", {
      files: [{ id: uploadMeta.file_id, title: filename }],
      channel_id: channel,
      ...(threadTs ? { thread_ts: threadTs } : {}),
      ...(message ? { initial_comment: message } : {}),
    });
  }

  async function downloadSlackFiles(event: any): Promise<string[]> {
    const files = Array.isArray(event.files) ? event.files : [];
    const downloaded: string[] = [];
    for (const file of files) {
      const url = file.url_private_download || file.url_private;
      if (!url) continue;
      const name = safeFileName(file.name || "attachment");
      const suffix = path.extname(name) || ".bin";
      const target = path.join(os.tmpdir(), `slack-${Date.now()}-${Math.random().toString(36).slice(2)}${suffix}`);
      const response = await fetch(url, { headers: { Authorization: `Bearer ${botToken}` } });
      if (!response.ok) continue;
      await fsp.writeFile(target, Buffer.from(await response.arrayBuffer()));
      downloaded.push(target);
    }
    return downloaded;
  }

  async function resolveUser(userId: string): Promise<string> {
    if (userNames.has(userId)) return userNames.get(userId)!;
    try {
      const data = await slackApi("users.info", { user: userId });
      const name = data.user?.profile?.real_name || data.user?.profile?.display_name || data.user?.name || userId;
      userNames.set(userId, name);
      return name;
    } catch {
      return userId;
    }
  }

  function buildSlackPrompt(item: SlackInboxItem): string {
    const fileLines = item.files.map((fp) => `The user attached a Slack file. Read it at: ${fp}`);
    const fileBlock = fileLines.length > 0 ? `${fileLines.join("\n")}\n\n` : "";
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
      "[System: If you produce a file the user should see (video, image, PDF, audio, doc), end your reply with the absolute path on its own line. The Slack homebase extension will auto-upload it to this Slack thread.]",
    ].join("\n");
  }

  function buildSlackSystemPrompt(threadTs: string): string {
    return [
      "You are being controlled from Slack through Pi Slack Homebase.",
      `The active Slack thread timestamp is ${threadTs}.`,
      "Answer the user normally. Your final assistant messages are mirrored to Slack automatically.",
      "Use slack_upload for generated files or long artifacts when explicit upload is better than inline text.",
      "Use slack_read_thread only when you need Slack thread history beyond the prompt.",
      "Do not mention internal session routing unless the user asks.",
    ].join("\n");
  }

  function buildSlackTools(threadTs: string, runtime: RuntimeThread): ToolDefinition[] {
    return [
      defineTool({
        name: "slack_send",
        label: "Slack Send",
        description: "Send a message to the current Slack thread or another Slack thread.",
        promptSnippet: "Send a Slack message when a proactive or separate Slack reply is needed.",
        parameters: Type.Object({
          text: Type.String({ description: "Message text" }),
          channel: Type.Optional(Type.String({ description: "Slack channel ID. Defaults to current thread channel." })),
          thread_ts: Type.Optional(Type.String({ description: "Slack thread timestamp. Defaults to current thread." })),
        }),
        execute: async (_id, params) => {
          await postSlackMessage(params.channel ?? runtime.state.channel, params.thread_ts ?? threadTs, params.text);
          return { content: [{ type: "text", text: "Sent Slack message." }], details: {} };
        },
      }),
      defineTool({
        name: "slack_upload",
        label: "Slack Upload",
        description: "Upload a local file or inline content to Slack.",
        promptSnippet: "Upload files, logs, screenshots, videos, audio, PDFs, or long snippets to Slack.",
        parameters: Type.Object({
          path: Type.Optional(Type.String({ description: "Local file path to upload" })),
          content: Type.Optional(Type.String({ description: "Inline content to upload as a file" })),
          filename: Type.Optional(Type.String({ description: "Filename for inline content or uploaded title" })),
          message: Type.Optional(Type.String({ description: "Optional initial comment" })),
          channel: Type.Optional(Type.String({ description: "Slack channel ID. Defaults to current thread channel." })),
          thread_ts: Type.Optional(Type.String({ description: "Slack thread timestamp. Defaults to current thread." })),
        }),
        execute: async (_id, params) => {
          let uploadPath = params.path ? resolveCandidatePath(params.path, runtimeCwd()) : null;
          if (!uploadPath && params.content != null) {
            const filename = safeFileName(params.filename || "slack-homebase-snippet.txt");
            uploadPath = path.join(os.tmpdir(), `slack-homebase-${Date.now()}-${filename}`);
            await fsp.writeFile(uploadPath, params.content, "utf8");
          }
          if (!uploadPath) throw new Error("Provide either an existing local path or inline content.");
          await uploadFileToSlack(uploadPath, params.channel ?? runtime.state.channel, params.thread_ts ?? threadTs, params.message, params.filename);
          return { content: [{ type: "text", text: `Uploaded ${uploadPath}.` }], details: {} };
        },
      }),
      defineTool({
        name: "slack_read_thread",
        label: "Slack Read Thread",
        description: "Read recent messages from the current Slack thread.",
        promptSnippet: "Read Slack thread history when the prompt does not include enough Slack context.",
        parameters: Type.Object({
          channel: Type.Optional(Type.String({ description: "Slack channel ID. Defaults to current thread channel." })),
          thread_ts: Type.Optional(Type.String({ description: "Slack thread timestamp. Defaults to current thread." })),
          limit: Type.Optional(Type.Number({ description: "Maximum messages to read. Defaults to 20." })),
        }),
        execute: async (_id, params) => {
          const data = await slackApi("conversations.replies", {
            channel: params.channel ?? runtime.state.channel,
            ts: params.thread_ts ?? threadTs,
            limit: params.limit ?? 20,
          });
          const lines = (data.messages ?? []).map((m: any) => {
            const who = m.user || m.bot_id || "unknown";
            return `[${m.ts}] ${who}: ${m.text || ""}`;
          });
          return { content: [{ type: "text", text: lines.join("\n") || "(no messages)" }], details: {} };
        },
      }),
      defineTool({
        name: "slack_react",
        label: "Slack React",
        description: "Add an emoji reaction to a Slack message.",
        parameters: Type.Object({
          emoji: Type.String({ description: "Emoji name without colons, e.g. eyes" }),
          timestamp: Type.Optional(Type.String({ description: "Message timestamp. Defaults to current user message." })),
          channel: Type.Optional(Type.String({ description: "Slack channel ID. Defaults to current thread channel." })),
        }),
        execute: async (_id, params) => {
          const targetTs = params.timestamp ?? runtime.current?.item.messageTs ?? threadTs;
          await addReaction(params.channel ?? runtime.state.channel, targetTs, params.emoji.replace(/^:|:$/g, ""));
          return { content: [{ type: "text", text: "Added reaction." }], details: {} };
        },
      }),
      defineTool({
        name: "slack_post_channel",
        label: "Slack Post Channel",
        description: "Post a message to a Slack channel, optionally in a thread.",
        parameters: Type.Object({
          channel: Type.Optional(Type.String({ description: "Slack channel ID. Defaults to configured defaultChannel." })),
          text: Type.String({ description: "Message text" }),
          thread_ts: Type.Optional(Type.String({ description: "Optional thread timestamp" })),
        }),
        execute: async (_id, params) => {
          const channel = params.channel ?? settings.defaultChannel;
          if (!channel) throw new Error("No channel provided and no defaultChannel configured.");
          await postSlackMessage(channel, params.thread_ts, params.text);
          return { content: [{ type: "text", text: "Posted channel message." }], details: {} };
        },
      }),
    ];
  }

  async function ensureSession(threadTs: string, runtime: RuntimeThread): Promise<any> {
    if (runtime.session) return runtime.session;
    const cwd = runtimeCwd();
    const agentDir = runtimeAgentDir();
    const settingsManager = SettingsManager.create(cwd, agentDir);
    const loader = new DefaultResourceLoader({
      cwd,
      agentDir,
      settingsManager,
      noExtensions: true,
      appendSystemPromptOverride: (base) => [...base, buildSlackSystemPrompt(threadTs)],
    });
    await loader.reload();
    const sessionManager = runtime.state.sessionFile && fs.existsSync(runtime.state.sessionFile)
      ? SessionManager.open(runtime.state.sessionFile, undefined, cwd)
      : SessionManager.create(cwd);
    const { session } = await createAgentSession({
      cwd,
      agentDir,
      settingsManager,
      resourceLoader: loader,
      sessionManager,
      customTools: buildSlackTools(threadTs, runtime),
    });
    runtime.session = session;
    runtime.state.sessionFile = session.sessionFile;
    persisted.threads[threadTs] = runtime.state;
    await savePersistedState(persisted);
    runtime.unsubscribe = session.subscribe((event: any) => {
      void handleSessionEvent(threadTs, runtime, event);
    });
    return session;
  }

  async function handleSessionEvent(threadTs: string, runtime: RuntimeThread, event: any): Promise<void> {
    if (event.type === "tool_execution_start") {
      if (runtime.current) runtime.current.lastTool = event.toolName;
      if (settings.mirrorToolsToSlack && runtime.current && !runtime.stopped) {
        await postSlackMessage(runtime.state.channel, threadTs, `Tool: ${event.toolName}`);
      }
      return;
    }
    if (event.type === "message_end") {
      if (runtime.stopped || !runtime.current) return;
      const text = extractMessageText(event.message);
      if (!text.trim()) return;
      runtime.current.lastText = text.slice(0, 400);
      await postSlackMessage(runtime.state.channel, threadTs, text);
      if (settings.autoUploadPaths !== false) {
        for (const fp of extractShareablePaths(text, runtimeCwd())) {
          await uploadFileToSlack(fp, runtime.state.channel, threadTs).catch((err) =>
            postSlackMessage(runtime.state.channel, threadTs, `Tried to upload ${fp} but failed: ${String(err)}`),
          );
        }
      }
    }
  }

  async function drainThread(threadTs: string, runtime: RuntimeThread): Promise<void> {
    if (runtime.busy || runtime.queue.length === 0 || shuttingDown) return;
    const item = runtime.queue.shift()!;
    runtime.busy = true;
    runtime.stopped = false;
    runtime.current = { item, startedAt: Date.now() };
    await addReaction(item.channel, item.messageTs, "eyes");
    try {
      const session = await ensureSession(threadTs, runtime);
      await session.prompt(buildSlackPrompt(item), { source: "extension" });
    } catch (err) {
      if (!runtime.stopped) {
        await postSlackMessage(item.channel, threadTs, `Pi failed: ${String(err)}`);
      }
    } finally {
      await removeReaction(item.channel, item.messageTs, "eyes");
      runtime.busy = false;
      runtime.current = undefined;
      runtime.stopped = false;
      void drainThread(threadTs, runtime);
    }
  }

  function dedup(key: string): boolean {
    const now = Date.now();
    for (const [existing, ts] of processedEvents) {
      if (now - ts > 10 * 60_000) processedEvents.delete(existing);
    }
    if (processedEvents.has(key)) return true;
    processedEvents.set(key, now);
    return false;
  }

  async function handleStatus(item: SlackInboxItem, runtime: RuntimeThread): Promise<void> {
    if (runtime.current) {
      const elapsed = Math.floor((Date.now() - runtime.current.startedAt) / 1000);
      const lines = [
        `A Pi job is running in this thread for ${Math.floor(elapsed / 60)}m ${elapsed % 60}s.`,
        `Queued messages in this thread: ${runtime.queue.length}`,
      ];
      if (runtime.current.lastTool) lines.push(`Last tool: ${runtime.current.lastTool}`);
      if (runtime.current.lastText) lines.push(`Last text: ${runtime.current.lastText}`);
      await postSlackMessage(item.channel, item.threadTs, lines.join("\n"));
    } else {
      await postSlackMessage(item.channel, item.threadTs, `No active Pi job in this thread. Queued messages: ${runtime.queue.length}.`);
    }
  }

  async function handleStop(item: SlackInboxItem, runtime: RuntimeThread): Promise<void> {
    if (!runtime.current || !runtime.session) {
      await postSlackMessage(item.channel, item.threadTs, "Nothing is running in this thread right now.");
      return;
    }
    runtime.stopped = true;
    await runtime.session.abort();
    await postSlackMessage(item.channel, item.threadTs, "Stopped the running Pi task. The thread session is preserved.");
  }

  async function handleShare(item: SlackInboxItem, rawPath: string): Promise<void> {
    const resolved = resolveCandidatePath(rawPath, runtimeCwd());
    if (!resolved) {
      await postSlackMessage(item.channel, item.threadTs, `Could not find a file at ${rawPath}.`);
      return;
    }
    await uploadFileToSlack(resolved, item.channel, item.threadTs, `Shared ${path.basename(resolved)}`);
  }

  async function enqueueSlackEvent(event: any, forceMention = false): Promise<void> {
    const subtype = event.subtype;
    if (subtype && subtype !== "file_share") return;
    if (event.bot_id || event.user === botUserId) return;
    const channel = event.channel;
    const userId = event.user;
    const messageTs = event.ts;
    if (!channel || !userId || !messageTs) return;
    const rawText = String(event.text ?? "");
    const threadTs = event.thread_ts ?? event.ts;
    const isDm = event.channel_type === "im" || event.channel_type === "mpim";
    const isMention = forceMention || (botUserId ? rawText.includes(`<@${botUserId}>`) : false);
    const isTracked = Boolean(persisted.threads[threadTs]) || threads.has(threadTs);
    if (!isDm && !isMention && !isTracked) return;
    const key = event.client_msg_id || `${event.type}:${channel}:${messageTs}:${userId}:${rawText}`;
    if (dedup(key)) return;
    if (!authorized(userId)) {
      await postSlackMessage(channel, threadTs, "I only respond to authorized users.");
      return;
    }

    const text = stripSlackMention(rawText, botUserId);
    const userName = await resolveUser(userId);
    const files = await downloadSlackFiles(event);
    const item: SlackInboxItem = {
      channel,
      threadTs,
      messageTs,
      userId,
      userName,
      text,
      files,
      timestamp: messageTs,
    };
    const runtime = rememberThread(threadTs, channel, userId);
    const command = text.trim();
    if (/^(?:\/)?(?:stop|cancel|abort|kill|quit)\s*\??$/i.test(command)) {
      await handleStop(item, runtime);
      return;
    }
    if (/^(?:\/)?(?:status|progress|update|running|check)\s*\??$/i.test(command)) {
      await handleStatus(item, runtime);
      return;
    }
    const shareMatch = command.match(/^(?:\/)?share\s+(.+)$/i);
    if (shareMatch) {
      await handleShare(item, shareMatch[1].trim().replace(/^`|`$/g, ""));
      return;
    }
    if (!item.text && item.files.length === 0) return;
    runtime.queue.push(item);
    void drainThread(threadTs, runtime);
  }

  async function handleSocketFrame(raw: string): Promise<void> {
    let data: any;
    try {
      data = JSON.parse(raw);
    } catch {
      return;
    }
    if (data.envelope_id && socket?.readyState === WebSocket.OPEN) {
      socket.send(JSON.stringify({ envelope_id: data.envelope_id }));
    }
    if (data.type !== "events_api") return;
    const event = data.payload?.event;
    if (!event) return;
    if (data.payload?.event_id && dedup(data.payload.event_id)) return;
    if (event.type === "message") {
      await enqueueSlackEvent(event);
    } else if (event.type === "app_mention") {
      await enqueueSlackEvent(event, true);
    }
  }

  async function connectSlackSocket(): Promise<void> {
    if (shuttingDown || !botToken || !appToken) return;
    try {
      const opened = await slackApi("apps.connections.open", {}, appToken);
      socket?.close();
      socket = new WebSocket(opened.url);
      socket.addEventListener("open", () => {
        extensionCtx?.ui.setStatus("slack-homebase", "Slack connected");
      });
      socket.addEventListener("message", (event) => {
        void handleSocketFrame(String(event.data)).catch((err) => {
          console.error(`[slack-homebase] frame failed: ${String(err)}`);
        });
      });
      socket.addEventListener("close", () => {
        extensionCtx?.ui.setStatus("slack-homebase", "Slack reconnecting");
        scheduleReconnect();
      });
      socket.addEventListener("error", () => {
        extensionCtx?.ui.setStatus("slack-homebase", "Slack error");
      });
    } catch (err) {
      extensionCtx?.ui.setStatus("slack-homebase", "Slack error");
      console.error(`[slack-homebase] connection failed: ${String(err)}`);
      scheduleReconnect();
    }
  }

  function scheduleReconnect() {
    if (shuttingDown) return;
    if (reconnectTimer) return;
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null;
      void connectSlackSocket().catch((err) => console.error(`[slack-homebase] reconnect failed: ${String(err)}`));
    }, 5000);
  }

  pi.on("session_start", async (_event, ctx) => {
    extensionCtx = ctx;
    settings = loadPiSettings();
    botToken = settings.botToken ?? "";
    appToken = settings.appToken ?? "";
    persisted = loadPersistedState();
    for (const [threadTs, state] of Object.entries(persisted.threads)) {
      threads.set(threadTs, { state, queue: [], busy: false, stopped: false });
    }
    if (!botToken || !appToken) {
      ctx.ui.setStatus("slack-homebase", "Slack not configured");
      return;
    }
    try {
      const auth = await slackApi("auth.test");
      botUserId = auth.user_id ?? null;
      shuttingDown = false;
      await connectSlackSocket();
      ctx.ui.notify("Slack homebase connected", "info");
    } catch (err) {
      ctx.ui.setStatus("slack-homebase", "Slack failed");
      console.error(`[slack-homebase] startup failed: ${String(err)}`);
    }
  });

  pi.on("session_shutdown", async () => {
    shuttingDown = true;
    if (reconnectTimer) clearTimeout(reconnectTimer);
    reconnectTimer = null;
    socket?.close();
    socket = null;
    for (const runtime of threads.values()) {
      runtime.unsubscribe?.();
      runtime.session?.dispose?.();
    }
  });
}
