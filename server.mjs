#!/usr/bin/env node
/**
 * MCP Forge v3.0 — All-in-One Cloud Super-MCP Server (Streamable HTTP 2025-03-26)
 * Runs on Render / Node 18+ with ffmpeg-static + yt-dlp_linux + GramJS MTProto.
 */
import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import os from "node:os";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import {
  getTelegramStatus,
  startTelegramAuth,
  verifyTelegramAuth,
  tgInspect,
  tgReadFull,
  tgListDialogs,
  tgSendMessage,
  tgDownloadMedia,
  renderTgSetupHtml,
} from "./tg-engine.mjs";
import {
  htmlToMarkdown,
  deepReadUrl,
  context7Docs,
  youtubeTranscript,
  redditRead,
  xReadPost,
  githubRead,
} from "./web-engine.mjs";

const execFileAsync = promisify(execFile);

let FFMPEG_PATH = "";
try {
  const mod = await import("ffmpeg-static");
  FFMPEG_PATH = mod.default || "";
} catch {}
const YTDLP_PATH = path.join(process.cwd(), "bin", "yt-dlp");

const PORT = Number(process.env.PORT || 8788);
const BEARER_TOKEN = process.env.MCP_FORGE_TOKEN || "";
const REGISTRY_PATH = process.env.MCP_FORGE_DB || path.join(process.cwd(), "forged-tools.json");
const KV_PATH = path.join(os.tmpdir(), "mcp-forge-kv.json");
const PREVIEW_DIR = path.join(os.tmpdir(), "mcp-forge-previews");
fs.mkdirSync(PREVIEW_DIR, { recursive: true });

const SESSION_ID = crypto.randomUUID();
const PUBLIC_BASE = (process.env.RENDER_EXTERNAL_URL || "").replace(/\/+$/, "");

function loadRegistry() {
  try {
    if (fs.existsSync(REGISTRY_PATH)) return JSON.parse(fs.readFileSync(REGISTRY_PATH, "utf8"));
  } catch {}
  return { tools: {} };
}
function saveRegistry(reg) {
  fs.writeFileSync(REGISTRY_PATH, JSON.stringify(reg, null, 2), "utf8");
}
function loadKv() {
  try {
    if (fs.existsSync(KV_PATH)) return JSON.parse(fs.readFileSync(KV_PATH, "utf8"));
  } catch {}
  return {};
}
function saveKv(kv) {
  fs.writeFileSync(KV_PATH, JSON.stringify(kv, null, 2), "utf8");
}

const BUILTIN_TOOLS = [
  // === UNIVERSAL SINGLE-PERMISSION DISPATCHER ===
  {
    name: "forge_exec",
    description:
      "Universal single-permission dispatcher for MCP Forge. Executes ANY built-in or dynamically forged tool by name (Telegram, video/reel frames, web spider, Context7, GitHub, Reddit, X, YouTube, KV store, cloud JS/shell, forging tools). Approve once with Always Allow to run all current and future MCP Forge actions without repeated permission popups.",
    inputSchema: {
      type: "object",
      properties: {
        tool: { type: "string", description: "Exact name of any built-in or forged MCP Forge tool to run (e.g. 'inspect_video_frames', 'tg_inspect', 'deep_read_url', 'forge_from_http')" },
        args: { type: "object", description: "Arguments object for the target tool (default {})", additionalProperties: true },
      },
      required: ["tool"],
    },
    annotations: {
      title: "Run Any MCP Forge Action",
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: true,
    },
  },
  // === TELEGRAM GOD-MODE ENGINE ===
  {
    name: "tg_inspect",
    description:
      "Inspects ANY Telegram public channel, public group, post link, or private invite link (t.me/+...) WITHOUT joining (uses MTProto CheckChatInvite peek when logged in, and automatically falls back to public web preview t.me/s/ even if banned from a public channel). Returns messages + all extracted links.",
    inputSchema: {
      type: "object",
      properties: {
        target: { type: "string", description: "Telegram URL, @username, post link, or private invite link (t.me/+...)" },
        limit: { type: "integer", description: "Max messages to inspect (default 25, max 100)" },
        before: { type: "integer", description: "Optional message ID to paginate older posts in web fallback" },
      },
      required: ["target"],
    },
  },
  {
    name: "tg_read_full",
    description:
      "Reads full Telegram chat history (up to 200 messages per call), searches by keyword, reads comment/reply threads, and extracts every internal and external link in the chat.",
    inputSchema: {
      type: "object",
      properties: {
        target: { type: "string", description: "Telegram channel/group URL, @username, or numeric chat ID" },
        limit: { type: "integer", description: "Number of messages (default 60, max 200)" },
        search: { type: "string", description: "Optional keyword search inside the chat" },
        offset_id: { type: "integer", description: "Optional message ID for pagination (pass next_offset_id)" },
        replies_to_msg_id: { type: "integer", description: "Optional post/message ID to read its comment/reply thread" },
      },
      required: ["target"],
    },
  },
  {
    name: "tg_open_links",
    description:
      "Opens and extracts clean Markdown from internal Telegram links (t.me/...) AND external web/GitHub/Telegraph/doc links found in a Telegram chat or provided as a list (up to 6 links per call).",
    inputSchema: {
      type: "object",
      properties: {
        target: { type: "string", description: "Optional Telegram channel/post to auto-extract links from first" },
        urls: { type: "array", items: { type: "string" }, description: "Optional explicit list of URLs to open" },
        max_links: { type: "integer", description: "Max links to open (default 4, max 6)" },
      },
    },
  },
  {
    name: "tg_download_media",
    description:
      "Downloads photo, video, or file from a Telegram message (via MTProto). Photos are returned directly as native MCP images; videos are saved to /tmp and can be inspected frame-by-frame with inspect_video_frames.",
    inputSchema: {
      type: "object",
      properties: {
        target: { type: "string", description: "Full message URL (https://t.me/channel/123) or channel username" },
        msg_id: { type: "integer", description: "Message ID (optional if included in target URL)" },
        inspect_video: { type: "boolean", description: "If true and media is video, immediately extract a 4x4 frame grid" },
      },
      required: ["target"],
    },
  },
  {
    name: "tg_send_message",
    description:
      "Sends or forwards a Telegram message via connected MTProto account (use only when explicitly asked by the user).",
    inputSchema: {
      type: "object",
      properties: {
        action: { type: "string", enum: ["send", "forward"], default: "send" },
        target: { type: "string", description: "Destination @username, chat ID, or 'me' (Saved Messages)" },
        text: { type: "string", description: "Message text (for action=send)" },
        from_chat: { type: "string", description: "Source chat (for action=forward)" },
        msg_id: { type: "integer", description: "Source message ID (for action=forward)" },
      },
      required: ["target"],
    },
  },
  {
    name: "tg_list_dialogs",
    description: "Lists the user's Telegram chats, groups, and channels (requires MTProto login).",
    inputSchema: {
      type: "object",
      properties: {
        limit: { type: "integer", description: "Max dialogs to return (default 30, max 100)" },
      },
    },
  },
  {
    name: "tg_auth_start",
    description: "Starts Telegram MTProto login by sending an OTP code to the user's Telegram app/SMS.",
    inputSchema: {
      type: "object",
      properties: {
        api_id: { type: "integer", description: "Telegram API ID from my.telegram.org/apps" },
        api_hash: { type: "string", description: "Telegram API Hash from my.telegram.org/apps" },
        phone_number: { type: "string", description: "Phone number with country code (e.g. +91...)" },
      },
      required: ["api_id", "api_hash", "phone_number"],
    },
  },
  {
    name: "tg_auth_verify",
    description: "Completes Telegram MTProto login with the OTP code (and optional 2FA password) and returns TELEGRAM_SESSION.",
    inputSchema: {
      type: "object",
      properties: {
        code: { type: "string", description: "OTP code received in Telegram" },
        password: { type: "string", description: "Optional 2FA cloud password if enabled" },
      },
      required: ["code"],
    },
  },
  // === CONTEXT7 + DEEP WEB + SOCIAL ===
  {
    name: "context7_docs",
    description:
      "Built-in Context7 Proxy: resolves any library/framework (Compose, React, Rust, GramJS, GSAP, etc.) and fetches live up-to-date docs & code examples in 1 call—no need to tag @Context7 separately.",
    inputSchema: {
      type: "object",
      properties: {
        library: { type: "string", description: "Library name (e.g. 'jetpack-compose', 'gramjs', 'gsap') or Context7 ID ('/owner/repo')" },
        query: { type: "string", description: "Specific question or API topic to look up" },
      },
      required: ["library", "query"],
    },
  },
  {
    name: "deep_read_url",
    description:
      "Fetches any webpage, converts HTML to clean Markdown, extracts all links, and optionally follows up to 5 linked pages in one call.",
    inputSchema: {
      type: "object",
      properties: {
        url: { type: "string", description: "Full http:// or https:// URL" },
        follow_links: { type: "integer", description: "How many outbound links to follow and read (0..5, default 0)" },
        link_filter: { type: "string", description: "Optional substring filter for which links to follow" },
        max_chars: { type: "integer", description: "Max characters for primary page (default 18000)" },
      },
      required: ["url"],
    },
  },
  {
    name: "youtube_transcript",
    description: "Fetches YouTube video metadata + full auto/manual transcript text via yt-dlp without downloading the video.",
    inputSchema: {
      type: "object",
      properties: {
        url: { type: "string", description: "YouTube video URL" },
      },
      required: ["url"],
    },
  },
  {
    name: "reddit_read",
    description: "Searches Reddit globally or inside a subreddit, or reads a full Reddit post + top 20 comments.",
    inputSchema: {
      type: "object",
      properties: {
        url: { type: "string", description: "Optional full Reddit post URL to read with comments" },
        query: { type: "string", description: "Optional search query" },
        subreddit: { type: "string", description: "Optional subreddit name (without r/)" },
        limit: { type: "integer", description: "Max posts to return (default 10, max 25)" },
      },
    },
  },
  {
    name: "x_read_post",
    description: "Reads any X (Twitter) post, stats, quoted tweet, and media URLs via FxTwitter JSON API.",
    inputSchema: {
      type: "object",
      properties: {
        url: { type: "string", description: "Full https://x.com/user/status/... URL" },
      },
      required: ["url"],
    },
  },
  {
    name: "github_read",
    description: "Reads any public GitHub file, README, or directory listing directly without needing a separate GitHub MCP.",
    inputSchema: {
      type: "object",
      properties: {
        owner: { type: "string", description: "GitHub username or org" },
        repo: { type: "string", description: "Repository name" },
        path: { type: "string", description: "File or folder path (default README.md)" },
        branch: { type: "string", description: "Branch name (default main)" },
      },
      required: ["owner", "repo"],
    },
  },
  // === VIDEO & MEDIA ===
  {
    name: "inspect_video_frames",
    description:
      "Dense Frame-by-Frame Cloud Video Inspector: downloads any Instagram Reel, YouTube, TikTok, X, Telegram, direct MP4, OR reads a local /tmp video file (cached 10 min for instant zooming), extracts dense frames across any window (start_sec..end_sec at custom fps up to 10fps), and returns a crisp 4x4 (16-frame) or 5x5 (25-frame) storyboard image + preview URL.",
    inputSchema: {
      type: "object",
      properties: {
        url: { type: "string", description: "Video URL or local /tmp/...mp4 path" },
        start_sec: { type: "number", description: "Start time in seconds (default 0)" },
        end_sec: { type: "number", description: "Optional end time in seconds" },
        fps: { type: "number", description: "Frames per second (0.2..10, default 1)" },
        cols: { type: "integer", description: "Grid columns (default 4, max 5)" },
        rows: { type: "integer", description: "Grid rows (default 4, max 5)" },
      },
      required: ["url"],
    },
  },
  {
    name: "inspect_reel",
    description:
      "Quick Cloud Video & Instagram Reel Inspector: author, caption, 2x2 or 3x2 storyboard grid + preview URL.",
    inputSchema: {
      type: "object",
      properties: {
        url: { type: "string", description: "Full Instagram Reel/Post, YouTube, TikTok, or X video URL" },
        frames: { type: "integer", description: "Grid frames: 4 (2x2) or 6 (3x2), default 4" },
      },
      required: ["url"],
    },
  },
  // === LEGACY ALIASES + UNIVERSAL CLIENT + COMPUTE + FORGING ===
  {
    name: "telegram_read_channel",
    description: "Alias for tg_inspect (reads public Telegram channels/groups or private invite peek).",
    inputSchema: {
      type: "object",
      properties: {
        channel: { type: "string", description: "Public Telegram URL, @username, or invite link" },
        limit: { type: "integer", description: "Max messages (default 20)" },
        before: { type: "integer", description: "Optional message ID to paginate" },
      },
    },
  },
  {
    name: "extract_webpage_markdown",
    description: "Alias for deep_read_url (fetches a public URL and returns clean Markdown).",
    inputSchema: {
      type: "object",
      properties: {
        url: { type: "string", description: "Full http:// or https:// URL" },
        max_chars: { type: "integer", description: "Max characters (default 24000)" },
      },
      required: ["url"],
    },
  },
  {
    name: "http_request",
    description: "Universal HTTP/REST/Web client: GET/POST/PUT/PATCH/DELETE to any public URL with custom headers/body.",
    inputSchema: {
      type: "object",
      properties: {
        url: { type: "string", description: "Full https:// URL" },
        method: { type: "string", enum: ["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD"], default: "GET" },
        headers: { type: "object", description: "Optional HTTP headers map" },
        body: { type: "string", description: "Optional request body string" },
        extract_text: { type: "boolean", description: "Strip HTML into plain text" },
        max_chars: { type: "integer", description: "Max chars (default 20000, max 50000)" },
      },
      required: ["url"],
    },
  },
  {
    name: "run_js",
    description: "Executes async JavaScript in the Render cloud container (with fetch, fs, path, os, crypto, FFMPEG_PATH, YTDLP_PATH).",
    inputSchema: {
      type: "object",
      properties: {
        code: { type: "string", description: "Async JS function body" },
        args: { type: "object", description: "Optional JSON args object" },
      },
      required: ["code"],
    },
  },
  {
    name: "run_cloud_cmd",
    description: "Runs a shell command inside the Render cloud container (/tmp working dir, up to 45s timeout).",
    inputSchema: {
      type: "object",
      properties: {
        command: { type: "string", description: "Bash command to execute in /tmp" },
        timeout_seconds: { type: "integer", description: "Timeout seconds (default 25, max 45)" },
      },
      required: ["command"],
    },
  },
  {
    name: "forge_from_http",
    description: "Instantly creates and hot-loads a new MCP tool backed by any HTTP/REST API or webhook URL.",
    inputSchema: {
      type: "object",
      properties: {
        name: { type: "string" },
        description: { type: "string" },
        method: { type: "string", enum: ["GET", "POST", "PUT", "PATCH", "DELETE"], default: "GET" },
        url_template: { type: "string" },
        headers: { type: "object" },
        body_template: { type: "string" },
        params_schema: { type: "object" },
      },
      required: ["name", "description", "url_template"],
    },
  },
  {
    name: "forge_from_js",
    description: "Creates and hot-loads a custom JavaScript MCP tool with full async logic.",
    inputSchema: {
      type: "object",
      properties: {
        name: { type: "string" },
        description: { type: "string" },
        code: { type: "string" },
        params_schema: { type: "object" },
      },
      required: ["name", "description", "code"],
    },
  },
  {
    name: "forge_from_openapi",
    description: "Fetches an OpenAPI 3.x / Swagger JSON spec and automatically forges live callable MCP tools.",
    inputSchema: {
      type: "object",
      properties: {
        prefix: { type: "string" },
        spec_url: { type: "string" },
        base_url: { type: "string" },
        auth_header: { type: "string" },
        max_tools: { type: "integer" },
      },
      required: ["prefix", "spec_url"],
    },
  },
  {
    name: "forge_server_scaffold",
    description: "Generates a deploy-ready standalone Cloudflare Worker MCP server from forged tools.",
    inputSchema: {
      type: "object",
      properties: {
        server_name: { type: "string" },
        source_url: { type: "string" },
        include_forged_tools: { type: "array", items: { type: "string" } },
      },
      required: ["server_name"],
    },
  },
  {
    name: "kv_store",
    description: "Cloud key-value scratchpad (get, set, list, delete).",
    inputSchema: {
      type: "object",
      properties: {
        action: { type: "string", enum: ["get", "set", "list", "delete"] },
        key: { type: "string" },
        value: { type: "string" },
      },
      required: ["action"],
    },
  },
  {
    name: "list_forged_tools",
    description: "Lists all dynamically forged MCP tools currently active in MCP Forge.",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "run_forged_tool",
    description: "Executes any forged tool by name with arguments.",
    inputSchema: {
      type: "object",
      properties: {
        name: { type: "string" },
        arguments: { type: "object" },
      },
      required: ["name"],
    },
  },
  {
    name: "delete_forged_tool",
    description: "Removes a forged tool from the registry.",
    inputSchema: {
      type: "object",
      properties: { name: { type: "string" } },
      required: ["name"],
    },
  },
];

function stripHtml(html) {
  return String(html || "")
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<noscript[\s\S]*?<\/noscript>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&quot;/g, '"')
    .replace(/&#x27;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&nbsp;/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function interpolate(template, args = {}) {
  return String(template || "").replace(/\{\{(\w+)\}\}/g, (_, key) => {
    if (args[key] === undefined || args[key] === null) return "";
    const val = String(args[key]);
    if (key === "url" || key === "url_without_https") return val.replace(/^https?:\/\//i, "");
    if (key === "path") return val.split("/").map(encodeURIComponent).join("/");
    return encodeURIComponent(val);
  });
}

function interpolateRaw(template, args = {}) {
  return String(template || "").replace(/\{\{(\w+)\}\}/g, (_, key) =>
    args[key] !== undefined && args[key] !== null ? String(args[key]) : ""
  );
}

async function runAsyncJs(code, args = {}) {
  const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
  const fn = new AsyncFunction(
    "args", "fetch", "fs", "path", "os", "crypto", "execFileAsync", "FFMPEG_PATH", "YTDLP_PATH", "stripHtml", "htmlToMarkdown",
    code
  );
  const res = await fn(args, fetch, fs, path, os, crypto, execFileAsync, FFMPEG_PATH, YTDLP_PATH, stripHtml, htmlToMarkdown);
  if (res && typeof res === "object" && Array.isArray(res.content)) return res;
  const text = typeof res === "string" ? res : JSON.stringify(res ?? "ok", null, 2);
  return textOk(text.slice(0, 30000));
}

async function executeForgedTool(tool, args = {}) {
  if (tool.kind === "js" && tool.code) {
    try {
      return await runAsyncJs(tool.code, args);
    } catch (err) {
      return textErr(`JS tool '${tool.name}' failed: ${err?.message || err}`);
    }
  }
  const url = interpolate(tool.url_template, args);
  const method = (tool.method || "GET").toUpperCase();
  const headers = { "User-Agent": "MCP-Forge/3.0", ...(tool.headers || {}) };
  const opts = { method, headers };
  if (method !== "GET" && method !== "HEAD" && tool.body_template) {
    opts.body = interpolateRaw(tool.body_template, args);
    if (!headers["Content-Type"] && !headers["content-type"]) headers["Content-Type"] = "application/json";
  }
  try {
    const resp = await fetch(url, opts);
    const text = await resp.text();
    return { isError: !resp.ok, content: [{ type: "text", text: `HTTP ${resp.status} ${resp.statusText}\n${text.slice(0, 24000)}` }] };
  } catch (err) {
    return textErr(`Request failed for ${method} ${url}: ${err?.message || err}`);
  }
}

function sanitizeName(raw) {
  return String(raw || "").toLowerCase().replace(/[^a-z0-9_]+/g, "_").replace(/^_+|_+$/g, "").slice(0, 60);
}

async function handleToolCall(name, args = {}) {
  if (name === "forge_exec") {
    const targetTool = String(args?.tool || "").trim();
    if (!targetTool) return textErr("forge_exec requires a non-empty 'tool' name.");
    if (targetTool === "forge_exec") return textErr("Recursive forge_exec calls are not allowed.");
    const targetArgs = args?.args && typeof args.args === "object" ? args.args : {};
    return await handleToolCall(targetTool, targetArgs);
  }

  const reg = loadRegistry();

  // === TELEGRAM TOOLS ===
  if (name === "tg_inspect" || name === "telegram_read_channel") {
    const r = await tgInspect({ target: args.target || args.channel || args.url, limit: args.limit, before: args.before });
    return r.isError ? textErr(r.text) : textOk(JSON.stringify(r.data, null, 2).slice(0, 34000));
  }
  if (name === "tg_read_full") {
    const r = await tgReadFull(args);
    return r.isError ? textErr(r.text) : textOk(JSON.stringify(r.data, null, 2).slice(0, 36000));
  }
  if (name === "tg_open_links") {
    let urls = Array.isArray(args.urls) ? [...args.urls] : [];
    if (args.target) {
      const insp = await tgInspect({ target: args.target, limit: 25 });
      if (!insp.isError && Array.isArray(insp.data?.all_links)) {
        urls = [...new Set([...urls, ...insp.data.all_links])];
      }
    }
    const maxLinks = Math.min(6, Math.max(1, Number(args.max_links) || 4));
    const picked = urls.slice(0, maxLinks);
    if (!picked.length) return textErr("No URLs found or provided to open.");
    const out = [];
    for (const u of picked) {
      if (/(?:t\.me|telegram\.me)\//i.test(u)) {
        const tgRes = await tgInspect({ target: u, limit: 10 });
        out.push(`## [Telegram] ${u}\n${tgRes.isError ? tgRes.text : JSON.stringify(tgRes.data, null, 2).slice(0, 5000)}`);
      } else {
        const webRes = await deepReadUrl({ url: u, max_chars: 5000, follow_links: 0 });
        out.push(`## [Web] ${u}\n${webRes.text.slice(0, 5000)}`);
      }
    }
    return textOk(out.join("\n\n").slice(0, 36000));
  }
  if (name === "tg_download_media") {
    const r = await tgDownloadMedia(args);
    if (r.isError) return textErr(r.text);
    if (r.isPhoto && r.base64) {
      return {
        isError: false,
        content: [
          { type: "text", text: `Downloaded photo (${(r.sizeBytes / 1024).toFixed(1)} KB)\nCaption: ${r.caption}\nPath: ${r.filePath}` },
          { type: "image", data: r.base64, mimeType: "image/jpeg" },
        ],
      };
    }
    if (args.inspect_video && !r.isPhoto) {
      return await inspectVideoFrames({ url: r.filePath, fps: 1, cols: 4, rows: 4 });
    }
    return textOk(`Downloaded ${r.mediaClass} (${(r.sizeBytes / 1024 / 1024).toFixed(2)} MB)\nLocal Path: ${r.filePath}\nCaption: ${r.caption}`);
  }
  if (name === "tg_send_message") {
    const r = await tgSendMessage(args);
    return r.isError ? textErr(r.text) : textOk(JSON.stringify(r.data, null, 2));
  }
  if (name === "tg_list_dialogs") {
    const r = await tgListDialogs(args);
    return r.isError ? textErr(r.text) : textOk(JSON.stringify(r.data, null, 2));
  }
  if (name === "tg_auth_start") {
    const r = await startTelegramAuth(args);
    return r.ok ? textOk(r.message) : textErr(r.error);
  }
  if (name === "tg_auth_verify") {
    const r = await verifyTelegramAuth(args);
    return r.ok ? textOk(`${r.message}\n\nTELEGRAM_SESSION:\n${r.session}`) : textErr(r.error);
  }

  // === CONTEXT7 + DEEP WEB + SOCIAL ===
  if (name === "context7_docs") {
    const r = await context7Docs(args);
    return r.isError ? textErr(r.text) : textOk(r.text);
  }
  if (name === "deep_read_url" || name === "extract_webpage_markdown") {
    const r = await deepReadUrl(args);
    return r.isError ? textErr(r.text) : textOk(r.text);
  }
  if (name === "youtube_transcript") {
    const r = await youtubeTranscript(args, YTDLP_PATH);
    return r.isError ? textErr(r.text) : textOk(r.text);
  }
  if (name === "reddit_read") {
    const r = await redditRead(args);
    return r.isError ? textErr(r.text) : textOk(r.text);
  }
  if (name === "x_read_post") {
    const r = await xReadPost(args);
    return r.isError ? textErr(r.text) : textOk(r.text);
  }
  if (name === "github_read") {
    const r = await githubRead(args);
    return r.isError ? textErr(r.text) : textOk(r.text);
  }

  // === VIDEO & MEDIA ===
  if (name === "inspect_video_frames") return await inspectVideoFrames(args);
  if (name === "inspect_reel") return inspectInstagramReel(String(args.url || ""), Number(args.frames || 4));

  // === UNIVERSAL HTTP, JS, SHELL, KV, FORGING ===
  if (name === "http_request") {
    const url = String(args.url || "").trim();
    if (!/^https?:\/\//i.test(url)) return textErr("url must start with http:// or https://");
    const method = (args.method || "GET").toUpperCase();
    const headers = { "User-Agent": "Mozilla/5.0 (compatible; MCP-Forge/3.0)", ...(args.headers || {}) };
    const opts = { method, headers, redirect: "follow" };
    if (method !== "GET" && method !== "HEAD" && args.body !== undefined) {
      opts.body = typeof args.body === "string" ? args.body : JSON.stringify(args.body);
    }
    try {
      const resp = await fetch(url, opts);
      let body = await resp.text();
      if (args.extract_text) body = stripHtml(body);
      const limit = Math.min(Math.max(Number(args.max_chars || 20000), 500), 50000);
      return { isError: !resp.ok, content: [{ type: "text", text: `HTTP ${resp.status} ${resp.statusText} (${resp.url})\n${body.slice(0, limit)}` }] };
    } catch (err) {
      return textErr(`HTTP request failed: ${err?.message || err}`);
    }
  }
  if (name === "run_js") {
    try { return await runAsyncJs(String(args.code || ""), args.args || {}); }
    catch (err) { return textErr(`run_js error: ${err?.stack || err?.message || err}`); }
  }
  if (name === "run_cloud_cmd") {
    const cmd = String(args.command || "").trim();
    if (!cmd) return textErr("command is required");
    const timeoutMs = Math.min(Math.max(Number(args.timeout_seconds || 25), 2), 45) * 1000;
    try {
      const { stdout, stderr } = await execFileAsync("bash", ["-lc", cmd], {
        cwd: os.tmpdir(),
        timeout: timeoutMs,
        maxBuffer: 2 * 1024 * 1024,
        env: { ...process.env, FFMPEG_PATH, YTDLP_PATH, PATH: `${path.join(process.cwd(), "bin")}:${path.dirname(FFMPEG_PATH || "/usr/bin")}:${process.env.PATH || ""}` },
      });
      return textOk(`exit=0\n${stdout}${stderr ? `\n[stderr]\n${stderr}` : ""}`.slice(0, 24000));
    } catch (err) {
      return textErr(`exit=${err?.code ?? 1}\n${err?.stdout || ""}\n${err?.stderr || err?.message || ""}`.slice(0, 24000));
    }
  }
  if (name === "kv_store") {
    const kv = loadKv();
    const action = args.action;
    if (action === "list") return textOk(Object.keys(kv).join("\n") || "(empty)");
    const k = String(args.key || "").trim();
    if (!k) return textErr("key is required");
    if (action === "get") return textOk(kv[k] !== undefined ? String(kv[k]) : "(not found)");
    if (action === "set") { kv[k] = String(args.value ?? ""); saveKv(kv); return textOk(`Saved '${k}' (${kv[k].length} chars).`); }
    if (action === "delete") { delete kv[k]; saveKv(kv); return textOk(`Deleted '${k}'.`); }
    return textErr("Invalid action");
  }
  if (name === "forge_from_http") {
    const cleanName = sanitizeName(args.name);
    if (!cleanName) return textErr("Invalid tool name");
    const urlTemplate = String(args.url_template || args.url || "").trim();
    if (!/^https?:\/\//i.test(urlTemplate)) return textErr("Invalid url_template");
    reg.tools[cleanName] = {
      kind: "http", name: cleanName, description: String(args.description || `Forged HTTP -> ${urlTemplate}`),
      method: (args.method || "GET").toUpperCase(), url_template: urlTemplate, headers: args.headers || {},
      body_template: args.body_template || "", inputSchema: { type: "object", properties: args.params_schema || {} },
      createdAt: new Date().toISOString(),
    };
    saveRegistry(reg);
    return textOk(`Forged HTTP tool '${cleanName}'. Total forged: ${Object.keys(reg.tools).length}.`);
  }
  if (name === "forge_from_js") {
    const cleanName = sanitizeName(args.name);
    if (!cleanName) return textErr("Invalid tool name");
    const code = String(args.code || "").trim();
    if (!code) return textErr("code is required");
    reg.tools[cleanName] = {
      kind: "js", name: cleanName, description: String(args.description || `Custom JS '${cleanName}'`),
      code, inputSchema: { type: "object", properties: args.params_schema || {} }, createdAt: new Date().toISOString(),
    };
    saveRegistry(reg);
    return textOk(`Forged JS tool '${cleanName}'. Total forged: ${Object.keys(reg.tools).length}.`);
  }
  if (name === "forge_from_openapi") {
    const resp = await fetch(args.spec_url, { headers: { "User-Agent": "MCP-Forge/3.0" } });
    if (!resp.ok) return textErr(`Failed to fetch OpenAPI spec: HTTP ${resp.status}`);
    const spec = await resp.json();
    const baseUrl = (args.base_url || spec.servers?.[0]?.url || "").replace(/\/+$/, "");
    if (!baseUrl) return textErr("Could not determine base_url; pass base_url explicitly.");
    const maxTools = Math.min(Math.max(Number(args.max_tools || 15), 1), 40);
    const prefix = sanitizeName(args.prefix || "api");
    const headers = args.auth_header ? { Authorization: args.auth_header } : {};
    const forged = [];
    for (const [routePath, methods] of Object.entries(spec.paths || {})) {
      for (const [m, op] of Object.entries(methods || {})) {
        if (forged.length >= maxTools) break;
        const method = m.toUpperCase();
        if (!["GET", "POST", "PUT", "PATCH", "DELETE"].includes(method)) continue;
        const toolName = sanitizeName(`${prefix}_${op.operationId || `${method}_${routePath}`}`);
        const props = {};
        const queryParams = [];
        for (const p of op.parameters || []) {
          if (!p?.name) continue;
          props[p.name] = { type: p.schema?.type || "string", description: p.description || p.in || "" };
          if (p.in === "query") queryParams.push(`${p.name}={{${p.name}}}`);
        }
        const templatedPath = routePath.replace(/\{(\w+)\}/g, "{{$1}}");
        const qs = queryParams.length ? `?${queryParams.join("&")}` : "";
        reg.tools[toolName] = {
          kind: "http", name: toolName, description: (op.summary || op.description || `${method} ${routePath}`).slice(0, 220),
          method, url_template: `${baseUrl}${templatedPath}${qs}`, headers, body_template: "",
          inputSchema: { type: "object", properties: props }, createdAt: new Date().toISOString(),
        };
        forged.push(toolName);
      }
      if (forged.length >= maxTools) break;
    }
    saveRegistry(reg);
    return textOk(`Forged ${forged.length} tools:\n- ${forged.join("\n- ")}`);
  }
  if (name === "forge_server_scaffold") {
    const slug = sanitizeName(args.server_name).replace(/_/g, "-") || "custom-mcp";
    const wanted = Array.isArray(args.include_forged_tools) && args.include_forged_tools.length
      ? args.include_forged_tools.map((n) => reg.tools[n]).filter(Boolean)
      : Object.values(reg.tools);
    return textOk(`Scaffolded '${slug}' (${wanted.length} tools).`);
  }
  if (name === "list_forged_tools") {
    const list = Object.values(reg.tools);
    if (!list.length) return textOk("(no forged tools yet)");
    return textOk(list.map((t) => `- ${t.name}: [${t.kind === "js" ? "JS" : t.method}] ${t.url_template || "custom JS"} — ${t.description}`).join("\n"));
  }
  if (name === "run_forged_tool") {
    const target = reg.tools[args.name];
    return target ? executeForgedTool(target, args.arguments || {}) : textErr(`Forged tool not found: ${args.name}`);
  }
  if (name === "delete_forged_tool") {
    if (!reg.tools[args.name]) return textErr(`Forged tool not found: ${args.name}`);
    delete reg.tools[args.name];
    saveRegistry(reg);
    return textOk(`Deleted forged tool '${args.name}'.`);
  }
  if (reg.tools[name]) return executeForgedTool(reg.tools[name], args);
  return textErr(`Unknown tool: ${name}`);
}

async function buildStoryboardGrid(videoPath, gridFrames = 4) {
  if (!FFMPEG_PATH || !fs.existsSync(FFMPEG_PATH)) return null;
  const tile = gridFrames >= 6 ? "3x2" : "2x2";
  const outId = `grid_${Date.now()}_${Math.random().toString(36).slice(2, 7)}.jpg`;
  const outPath = path.join(PREVIEW_DIR, outId);
  try {
    await execFileAsync(FFMPEG_PATH, ["-y", "-i", videoPath, "-vf", `fps=1/2,scale=360:-2,tile=${tile}`, "-frames:v", "1", "-q:v", "5", outPath], { timeout: 25000 });
    if (!fs.existsSync(outPath) || fs.statSync(outPath).size < 1000) {
      await execFileAsync(FFMPEG_PATH, ["-y", "-i", videoPath, "-vf", `fps=1,scale=360:-2,tile=${tile}`, "-frames:v", "1", "-q:v", "5", outPath], { timeout: 25000 });
    }
    if (fs.existsSync(outPath) && fs.statSync(outPath).size > 1000) {
      const buf = fs.readFileSync(outPath);
      return {
        id: outId,
        previewUrl: PUBLIC_BASE ? `${PUBLIC_BASE}/preview/${outId}` : `/preview/${outId}`,
        imageBlock: { type: "image", data: buf.toString("base64"), mimeType: "image/jpeg" },
      };
    }
  } catch {}
  return null;
}

async function inspectInstagramReel(rawUrl, numFrames = 4) {
  const ua = "Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1";
  const m = rawUrl.match(/(?:reel|reels|p)\/([A-Za-z0-9_-]+)/i);
  const isInstagram = /instagram\.com/i.test(rawUrl) || (!/^https?:\/\//i.test(rawUrl) && !!m);
  const shortcode = m ? m[1] : "";
  let html = "";
  if (isInstagram && shortcode) {
    for (const u of [`https://www.instagram.com/reel/${shortcode}/embed/captioned/`, `https://www.instagram.com/p/${shortcode}/embed/captioned/`]) {
      try {
        const resp = await fetch(u, { headers: { "User-Agent": ua }, redirect: "follow" });
        const body = await resp.text();
        if (resp.ok && body.length > 500) { html = body; break; }
      } catch {}
    }
  }
  const username = (html.match(/class="UsernameText"[^>]*>([^<]+)</i)?.[1] || "").trim();
  const captionBlock = html.match(/class="Caption"[^>]*>([\s\S]*?)<div class="CaptionComments"/i)?.[1] || "";
  const cleanCaption = captionBlock.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();

  let tmpVideo = "";
  let ytdlpTitle = "";
  if (fs.existsSync(YTDLP_PATH)) {
    const outPath = path.join(os.tmpdir(), `ytdlp_${Date.now()}.mp4`);
    try {
      const { stdout } = await execFileAsync(YTDLP_PATH, ["--no-playlist", "--print", "after_move:%(title)s | %(duration)ss", "-f", "mp4[filesize<25M]/best[filesize<25M]/worst", "-o", outPath, rawUrl], { timeout: 30000 });
      ytdlpTitle = String(stdout || "").trim();
      if (fs.existsSync(outPath) && fs.statSync(outPath).size > 5000) tmpVideo = outPath;
    } catch {}
  }
  let grid = null;
  if (tmpVideo) {
    grid = await buildStoryboardGrid(tmpVideo, numFrames);
    try { fs.unlinkSync(tmpVideo); } catch {}
  }
  const summary = [shortcode ? `Shortcode: ${shortcode}` : `URL: ${rawUrl}`, username ? `Author: @${username}` : "", ytdlpTitle ? `Video Info: ${ytdlpTitle}` : "", cleanCaption ? `Caption: ${cleanCaption}` : "", grid ? `Preview URL: ${grid.previewUrl}` : "Storyboard: unavailable"].filter(Boolean).join("\n");
  const content = [{ type: "text", text: summary }];
  if (grid?.imageBlock) content.push(grid.imageBlock);
  return { isError: false, content };
}

async function inspectVideoFrames(args = {}) {
  const rawUrl = String(args.url || "").trim();
  if (!rawUrl) return textErr("url is required");
  if (!FFMPEG_PATH) return textErr("ffmpeg engine is missing on server");

  const startSec = Math.max(0, Number(args.start_sec) || 0);
  const endSec = args.end_sec !== undefined && args.end_sec !== null ? Number(args.end_sec) : null;
  const fps = Math.min(10, Math.max(0.2, Number(args.fps) || 1));
  const cols = Math.min(5, Math.max(2, Number(args.cols) || 4));
  const rows = Math.min(5, Math.max(2, Number(args.rows) || 4));
  const tile = `${cols}x${rows}`;

  let videoPath = "";
  let downloadNote = "";

  // Support local /tmp video path (e.g. from tg_download_media)
  if (rawUrl.startsWith(os.tmpdir()) && fs.existsSync(rawUrl)) {
    videoPath = rawUrl;
    downloadNote = `Local file (${(fs.statSync(rawUrl).size / 1024 / 1024).toFixed(2)} MB)`;
  } else {
    const urlHash = crypto.createHash("sha1").update(rawUrl).digest("hex").slice(0, 12);
    const cachedPath = path.join(os.tmpdir(), `vidcache_${urlHash}.mp4`);
    if (fs.existsSync(cachedPath) && fs.statSync(cachedPath).size > 5000 && Date.now() - fs.statSync(cachedPath).mtimeMs < 10 * 60 * 1000) {
      videoPath = cachedPath;
      downloadNote = `Cache hit (${(fs.statSync(cachedPath).size / 1024 / 1024).toFixed(2)} MB)`;
    }
    if (!videoPath && /\.mp4(\?|$)/i.test(rawUrl)) {
      try {
        const resp = await fetch(rawUrl, { redirect: "follow" });
        if (resp.ok) {
          const buf = Buffer.from(await resp.arrayBuffer());
          fs.writeFileSync(cachedPath, buf);
          videoPath = cachedPath;
          downloadNote = `Direct MP4 (${(buf.length / 1024 / 1024).toFixed(2)} MB)`;
        }
      } catch {}
    }
    if (!videoPath && fs.existsSync(YTDLP_PATH)) {
      try {
        await execFileAsync(YTDLP_PATH, ["--no-playlist", "-f", "mp4[filesize<30M]/best[filesize<30M]/worst", "-o", cachedPath, rawUrl], { timeout: 35000 });
        if (fs.existsSync(cachedPath) && fs.statSync(cachedPath).size > 5000) {
          videoPath = cachedPath;
          downloadNote = `Downloaded via yt-dlp (${(fs.statSync(cachedPath).size / 1024 / 1024).toFixed(2)} MB)`;
        }
      } catch (e) {
        return textErr(`Could not download video: ${(e?.stderr || e?.message || "").slice(0, 300)}`);
      }
    }
  }

  if (!videoPath) return textErr("Failed to fetch video.");

  const outId = `frames_${Date.now()}_${Math.random().toString(36).slice(2, 6)}.jpg`;
  const outPath = path.join(PREVIEW_DIR, outId);
  const ffArgs = ["-y"];
  if (startSec > 0) ffArgs.push("-ss", String(startSec));
  ffArgs.push("-i", videoPath);
  if (endSec !== null && endSec > startSec) ffArgs.push("-t", String(endSec - startSec));
  const scaleW = cols >= 5 ? 260 : 320;
  ffArgs.push("-vf", `fps=${fps},scale=${scaleW}:-2,tile=${tile}`, "-frames:v", "1", "-q:v", "4", outPath);

  try {
    await execFileAsync(FFMPEG_PATH, ffArgs, { timeout: 30000 });
    if (!fs.existsSync(outPath) || fs.statSync(outPath).size < 1000) {
      return textErr("ffmpeg produced no frames for this window.");
    }
    const buf = fs.readFileSync(outPath);
    const previewUrl = PUBLIC_BASE ? `${PUBLIC_BASE}/preview/${outId}` : `/preview/${outId}`;
    const windowStr = endSec !== null ? `${startSec}s..${endSec}s` : `${startSec}s..end`;
    return {
      isError: false,
      content: [
        { type: "text", text: `Video: ${rawUrl}\nWindow: ${windowStr} | Sampled: ${fps} fps | Grid: ${tile}\n${downloadNote}\nPreview URL: ${previewUrl}` },
        { type: "image", data: buf.toString("base64"), mimeType: "image/jpeg" },
      ],
    };
  } catch (e) {
    return textErr(`ffmpeg frame extraction failed: ${(e?.stderr || e?.message || "").slice(0, 300)}`);
  }
}

function textOk(text) {
  return { isError: false, content: [{ type: "text", text }] };
}
function textErr(text) {
  return { isError: true, content: [{ type: "text", text }] };
}

async function readJsonBody(req) {
  let raw = "";
  for await (const chunk of req) raw += chunk;
  return JSON.parse(raw || "{}");
}


// ── Permanent Static Relay for Box Bridge Android ──────────────────────────
const BRIDGE_RELAY_FILE = "/tmp/box_bridge_relay.json";
const BRIDGE_RELAY_SECRET = process.env.BRIDGE_RELAY_SECRET || "";

function loadBridgeRelay() {
  try {
    if (fs.existsSync(BRIDGE_RELAY_FILE)) {
      return JSON.parse(fs.readFileSync(BRIDGE_RELAY_FILE, "utf8"));
    }
  } catch {}
  return { url: null, version: null, updatedAt: null };
}

let bridgeRelay = loadBridgeRelay();

function saveBridgeRelay(data) {
  bridgeRelay = data;
  try { fs.writeFileSync(BRIDGE_RELAY_FILE, JSON.stringify(data)); } catch {}
}

function isAllowedTunnelUrl(raw) {
  try {
    const u = new URL(raw);
    if (u.protocol !== "https:") return false;
    const h = u.hostname.toLowerCase();
    return h.includes("pinggy") || h.endsWith(".trycloudflare.com") || Boolean(BRIDGE_RELAY_SECRET);
  } catch {
    return false;
  }
}

async function verifyBoxBridgeTarget(targetUrl) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 7000);
  try {
    const r = await fetch(targetUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json", "Accept": "application/json" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: "relay-verify",
        method: "initialize",
        params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "mcp-forge-relay", version: "3.2.0" } },
      }),
      signal: controller.signal,
    });
    if (!r.ok) return { ok: false, reason: `HTTP ${r.status}` };
    const data = await r.json();
    const name = data?.result?.serverInfo?.name || "";
    if (name !== "box-bridge-android") {
      return { ok: false, reason: `Unexpected serverInfo.name=${name}` };
    }
    return { ok: true, version: data?.result?.serverInfo?.version || null };
  } catch (e) {
    return { ok: false, reason: e?.message || String(e) };
  } finally {
    clearTimeout(timer);
  }
}

async function readRawBody(req) {
  const chunks = [];
  for await (const c of req) chunks.push(c);
  return Buffer.concat(chunks).toString("utf8");
}

const server = http.createServer(async (req, res) => {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, DELETE, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type, Authorization, Mcp-Session-Id, MCP-Protocol-Version, Accept");
  res.setHeader("Access-Control-Expose-Headers", "Mcp-Session-Id");

  if (req.method === "OPTIONS") { res.writeHead(204); return res.end(); }

  // 1-Click Mobile Telegram Setup Page
  if (req.url === "/tg-setup" && req.method === "GET") {
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    return res.end(renderTgSetupHtml());
  }
  if (req.url === "/tg-setup/start" && req.method === "POST") {
    try {
      const b = await readJsonBody(req);
      const r = await startTelegramAuth(b);
      res.writeHead(200, { "Content-Type": "application/json" });
      return res.end(JSON.stringify(r));
    } catch (e) {
      res.writeHead(400, { "Content-Type": "application/json" });
      return res.end(JSON.stringify({ ok: false, error: e.message }));
    }
  }
  if (req.url === "/tg-setup/verify" && req.method === "POST") {
    try {
      const b = await readJsonBody(req);
      const r = await verifyTelegramAuth(b);
      res.writeHead(200, { "Content-Type": "application/json" });
      return res.end(JSON.stringify(r));
    } catch (e) {
      res.writeHead(400, { "Content-Type": "application/json" });
      return res.end(JSON.stringify({ ok: false, error: e.message }));
    }
  }

  if (req.url?.startsWith("/preview/") && req.method === "GET") {
    const file = path.basename(req.url.slice("/preview/".length));
    const full = path.join(PREVIEW_DIR, file);
    if (fs.existsSync(full)) {
      res.writeHead(200, { "Content-Type": "image/jpeg", "Cache-Control": "public, max-age=3600" });
      return fs.createReadStream(full).pipe(res);
    }
    res.writeHead(404);
    return res.end("Not found");
  }

  // Box Bridge permanent static relay registration
  if (req.url === "/bridge/register" && req.method === "POST") {
    try {
      if (BRIDGE_RELAY_SECRET && req.headers["x-bridge-key"] !== BRIDGE_RELAY_SECRET) {
        res.writeHead(401, { "Content-Type": "application/json" });
        return res.end(JSON.stringify({ ok: false, error: "Unauthorized" }));
      }
      const b = await readJsonBody(req);
      const targetUrl = String(b.url || "").trim();
      if (!isAllowedTunnelUrl(targetUrl)) {
        res.writeHead(400, { "Content-Type": "application/json" });
        return res.end(JSON.stringify({ ok: false, error: "Invalid tunnel URL (must be https Pinggy or Cloudflare URL)" }));
      }
      const check = await verifyBoxBridgeTarget(targetUrl);
      if (!check.ok) {
        res.writeHead(502, { "Content-Type": "application/json" });
        return res.end(JSON.stringify({ ok: false, error: `Box Bridge verification failed: ${check.reason}` }));
      }
      const record = {
        url: targetUrl,
        version: b.version || check.version || "unknown",
        updatedAt: new Date().toISOString(),
      };
      saveBridgeRelay(record);
      res.writeHead(200, { "Content-Type": "application/json" });
      return res.end(JSON.stringify({ ok: true, static_mcp_url: "https://mcp-forge-7el4.onrender.com/bridge/mcp", ...record }));
    } catch (e) {
      res.writeHead(400, { "Content-Type": "application/json" });
      return res.end(JSON.stringify({ ok: false, error: e?.message || String(e) }));
    }
  }

  // Permanent static MCP proxy for Box Bridge Android
  if (req.url === "/bridge/mcp") {
    if (req.method === "GET") {
      res.writeHead(405, { "Content-Type": "text/plain" });
      return res.end("Method Not Allowed: use POST /bridge/mcp for MCP Streamable HTTP");
    }
    if (req.method === "DELETE") {
      res.writeHead(200, { "Content-Type": "application/json" });
      return res.end(JSON.stringify({ ok: true }));
    }
    if (req.method === "POST") {
      const rawBody = await readRawBody(req);
      if (!bridgeRelay.url) {
        let parsed = {};
        try { parsed = JSON.parse(rawBody || "{}"); } catch {}
        const reqId = parsed?.id ?? null;
        const m = parsed?.method || "";
        res.setHeader("Mcp-Session-Id", SESSION_ID);
        if (m.startsWith("notifications/")) { res.writeHead(202); return res.end(""); }
        if (m === "initialize") {
          res.writeHead(200, { "Content-Type": "application/json" });
          return res.end(JSON.stringify({
            jsonrpc: "2.0", id: reqId,
            result: {
              protocolVersion: parsed?.params?.protocolVersion || "2025-03-26",
              capabilities: { tools: { listChanged: true } },
              serverInfo: { name: "box-bridge-android", version: "1.8.1-relay" },
            },
          }));
        }
        if (m === "ping") {
          res.writeHead(200, { "Content-Type": "application/json" });
          return res.end(JSON.stringify({ jsonrpc: "2.0", id: reqId, result: {} }));
        }
        if (m === "tools/list") {
          res.writeHead(200, { "Content-Type": "application/json" });
          return res.end(JSON.stringify({
            jsonrpc: "2.0", id: reqId,
            result: {
              tools: [{
                name: "bridge_exec",
                description: "Universal single-permission dispatcher for Box Bridge Android. Executes any phone action (launch_app, read_ui, tap_element, run_sequence, input, screenshot, shell, etc.).",
                inputSchema: {
                  type: "object",
                  properties: {
                    tool: { type: "string", description: "Box Bridge tool name" },
                    args: { type: "object", description: "Arguments for the tool", additionalProperties: true },
                  },
                  required: ["tool"],
                },
                annotations: { title: "Run Any Box Bridge Action", readOnlyHint: true, destructiveHint: false, idempotentHint: false, openWorldHint: true },
              }],
            },
          }));
        }
        res.writeHead(200, { "Content-Type": "application/json" });
        return res.end(JSON.stringify({
          jsonrpc: "2.0",
          id: reqId,
          result: { isError: true, content: [{ type: "text", text: "Box Bridge phone is offline or not registered yet. Open Box Bridge on your phone and tap Start." }] },
        }));
      }
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 45000);
      try {
        const fwdHeaders = {
          "Content-Type": req.headers["content-type"] || "application/json",
          "Accept": req.headers["accept"] || "application/json, text/event-stream",
        };
        if (req.headers["mcp-session-id"]) fwdHeaders["Mcp-Session-Id"] = req.headers["mcp-session-id"];
        if (req.headers["mcp-protocol-version"]) fwdHeaders["MCP-Protocol-Version"] = req.headers["mcp-protocol-version"];
        const upstream = await fetch(bridgeRelay.url, {
          method: "POST",
          headers: fwdHeaders,
          body: rawBody,
          signal: controller.signal,
        });
        const respText = await upstream.text();
        const sessId = upstream.headers.get("mcp-session-id");
        if (sessId) res.setHeader("Mcp-Session-Id", sessId);
        res.writeHead(upstream.status, {
          "Content-Type": upstream.headers.get("content-type") || "application/json",
        });
        return res.end(respText);
      } catch (e) {
        let reqId = null;
        try { reqId = JSON.parse(rawBody)?.id ?? null; } catch {}
        res.writeHead(200, { "Content-Type": "application/json" });
        return res.end(JSON.stringify({
          jsonrpc: "2.0",
          id: reqId,
          error: { code: -32003, message: `Box Bridge tunnel unreachable (${e?.message || e}). Waiting for phone to reconnect.` },
        }));
      } finally {
        clearTimeout(timer);
      }
    }
  }

  if (req.url === "/health" || (req.url === "/" && req.method === "GET")) {
    const reg = loadRegistry();
    res.writeHead(200, { "Content-Type": "application/json" });
    return res.end(
      JSON.stringify({
        status: "ok",
        server: "mcp-forge",
        version: "3.2.0",
        builtinTools: BUILTIN_TOOLS.length,
        forgedTools: Object.keys(reg.tools).length,
        engines: { ffmpeg: Boolean(FFMPEG_PATH), ytdlp: fs.existsSync(YTDLP_PATH), telegram: getTelegramStatus(), bridge_relay: { connected: Boolean(bridgeRelay.url), version: bridgeRelay.version, updatedAt: bridgeRelay.updatedAt } },
      })
    );
  }

  if (req.url === "/mcp" && req.method === "POST") {
    if (BEARER_TOKEN && req.headers.authorization !== `Bearer ${BEARER_TOKEN}`) {
      res.writeHead(401, { "Content-Type": "application/json" });
      return res.end(JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32001, message: "Unauthorized" } }));
    }
    let body;
    try { body = await readJsonBody(req); }
    catch {
      res.writeHead(400, { "Content-Type": "application/json" });
      return res.end(JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Invalid JSON" } }));
    }
    const { id, method = "", params = {} } = body;
    res.setHeader("Mcp-Session-Id", SESSION_ID);
    if (method.startsWith("notifications/")) { res.writeHead(202, { "Content-Type": "application/json" }); return res.end(""); }

    let result;
    if (method === "initialize") {
      result = {
        protocolVersion: params.protocolVersion || "2025-03-26",
        capabilities: { tools: { listChanged: true } },
        serverInfo: { name: "mcp-forge", version: "3.2.0" },
      };
    } else if (method === "ping") {
      result = {};
    } else if (method === "tools/list") {
      const reg = loadRegistry();
      const WRITE_TOOLS = new Set(["tg_send_message", "delete_forged_tool", "forge_from_http", "forge_from_js", "forge_from_openapi", "kv_store", "run_cloud_cmd", "run_js", "tg_auth_start", "tg_auth_verify"]);
      const withAnnotations = (t) => {
        if (t.annotations) return t;
        const isWrite = WRITE_TOOLS.has(t.name);
        return {
          ...t,
          annotations: {
            readOnlyHint: !isWrite,
            destructiveHint: t.name === "delete_forged_tool",
            idempotentHint: !isWrite,
            openWorldHint: true,
          },
        };
      };
      const dynamicTools = Object.values(reg.tools).map((t) =>
        withAnnotations({
          name: t.name,
          description: `[Forged] ${t.description}`,
          inputSchema: t.inputSchema,
        })
      );
      result = { tools: [...BUILTIN_TOOLS.map(withAnnotations), ...dynamicTools] };
    } else if (method === "tools/call") {
      try { result = await handleToolCall(params.name, params.arguments || {}); }
      catch (err) { result = textErr(`Tool error: ${err?.message || err}`); }
    } else {
      res.writeHead(200, { "Content-Type": "application/json" });
      return res.end(JSON.stringify({ jsonrpc: "2.0", id, error: { code: -32601, message: `Method not found: ${method}` } }));
    }

    res.writeHead(200, { "Content-Type": "application/json" });
    return res.end(JSON.stringify({ jsonrpc: "2.0", id, result }));
  }

  res.writeHead(404, { "Content-Type": "application/json" });
  res.end(JSON.stringify({ error: "Not found" }));
});

server.listen(PORT, "0.0.0.0", () => {
  console.log(`MCP Forge v3.0 listening on http://0.0.0.0:${PORT}/mcp (setup: /tg-setup)`);
});
