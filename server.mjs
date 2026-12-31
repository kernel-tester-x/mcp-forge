#!/usr/bin/env node
/**
 * MCP Forge v2.0 — All-in-One Cloud Super-MCP Server (Streamable HTTP 2025-03-26)
 * Runs on Render / Node 18+ with ffmpeg-static + yt-dlp_linux.
 *
 * Capabilities:
 * - Dynamic Tool Forging: forge_from_http, forge_from_openapi, forge_from_js, forge_server_scaffold
 * - Universal Web/API Client: http_request (any method, headers, body, HTML-to-clean-text extraction)
 * - Cloud Video & Reel Inspector: inspect_reel (yt-dlp + ffmpeg 2x2/3x2 storyboard grid + captions/subtitles + hosted preview)
 * - Cloud Compute: run_js (execute async JS in cloud), run_cloud_cmd (run ffmpeg/yt-dlp/curl/node in /tmp)
 * - Cloud Scratchpad: kv_store (get/set/list/delete state across tool calls)
 */
import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import os from "node:os";
import { execFile } from "node:child_process";
import { promisify } from "node:util";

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
    if (fs.existsSync(REGISTRY_PATH)) {
      return JSON.parse(fs.readFileSync(REGISTRY_PATH, "utf8"));
    }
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
  {
    name: "http_request",
    description:
      "Universal HTTP/REST/Web client: send GET/POST/PUT/PATCH/DELETE to any public URL with custom headers/body. Set extract_text=true to strip HTML into clean readable text.",
    inputSchema: {
      type: "object",
      properties: {
        url: { type: "string", description: "Full https:// URL" },
        method: { type: "string", enum: ["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD"], default: "GET" },
        headers: { type: "object", description: "Optional HTTP headers map" },
        body: { type: "string", description: "Optional request body string" },
        extract_text: { type: "boolean", description: "If true, strips HTML tags/scripts/styles into clean readable text" },
        max_chars: { type: "integer", description: "Max response chars (default 20000, max 50000)" },
      },
      required: ["url"],
    },
  },
  {
    name: "inspect_reel",
    description:
      "Cloud Video & Instagram Reel Inspector: extracts author, caption, subtitles (YouTube), downloads video via yt-dlp/CDN, stitches a single 2x2 or 3x2 visual storyboard grid via ffmpeg, returns it as a native MCP image + preview URL.",
    inputSchema: {
      type: "object",
      properties: {
        url: { type: "string", description: "Full Instagram Reel/Post, YouTube, TikTok, or X video URL" },
        frames: { type: "integer", description: "Grid frames: 4 (2x2) or 6 (3x2), default 4" },
      },
      required: ["url"],
    },
  },
  {
    name: "run_js",
    description:
      "Executes an async JavaScript snippet in the Render cloud container (has access to fetch, fs, path, crypto, os, FFMPEG_PATH, YTDLP_PATH). Return any value or JSON. Great for scraping, parsing, math, chaining APIs, or media processing.",
    inputSchema: {
      type: "object",
      properties: {
        code: { type: "string", description: "Async JS function body (e.g. 'const r = await fetch(...); return await r.text();')" },
        args: { type: "object", description: "Optional JSON object passed as 'args'" },
      },
      required: ["code"],
    },
  },
  {
    name: "run_cloud_cmd",
    description:
      "Runs a shell command inside the Render cloud container (/tmp working dir, 25s timeout). Useful for yt-dlp, ffmpeg, curl, node, or file transforms in the cloud.",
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
    description:
      "Instantly creates and hot-loads a new MCP tool backed by any HTTP/REST API, webhook, or n8n workflow URL. Use {{param}} placeholders in url_template or body_template.",
    inputSchema: {
      type: "object",
      properties: {
        name: { type: "string", description: "Unique snake_case tool name" },
        description: { type: "string", description: "What this forged tool does" },
        method: { type: "string", enum: ["GET", "POST", "PUT", "PATCH", "DELETE"], default: "GET" },
        url_template: { type: "string", description: "URL with optional {{param}} placeholders" },
        headers: { type: "object", description: "Optional HTTP headers map" },
        body_template: { type: "string", description: "Optional JSON string body with {{param}} placeholders" },
        params_schema: { type: "object", description: "JSON Schema properties for tool parameters" },
      },
      required: ["name", "description", "url_template"],
    },
  },
  {
    name: "forge_from_js",
    description:
      "Creates and hot-loads a custom JavaScript MCP tool with full async logic (can fetch multiple APIs, parse HTML/JSON, run ffmpeg/yt-dlp, etc.).",
    inputSchema: {
      type: "object",
      properties: {
        name: { type: "string", description: "Unique snake_case tool name" },
        description: { type: "string", description: "What this custom JS tool does" },
        code: { type: "string", description: "Async JS function body receiving 'args'" },
        params_schema: { type: "object", description: "JSON Schema properties for tool parameters" },
      },
      required: ["name", "description", "code"],
    },
  },
  {
    name: "forge_from_openapi",
    description:
      "Fetches an OpenAPI 3.x / Swagger JSON spec from a URL and automatically forges live callable MCP tools for its endpoints (up to max_tools).",
    inputSchema: {
      type: "object",
      properties: {
        prefix: { type: "string", description: "Prefix for forged tool names" },
        spec_url: { type: "string", description: "Direct HTTPS URL to openapi.json / swagger.json" },
        base_url: { type: "string", description: "Optional override for API base URL" },
        auth_header: { type: "string", description: "Optional Authorization header value" },
        max_tools: { type: "integer", description: "Max endpoints to forge (default 15, max 40)" },
      },
      required: ["prefix", "spec_url"],
    },
  },
  {
    name: "forge_server_scaffold",
    description:
      "Generates a complete, deploy-ready standalone Streamable HTTP MCP server (Cloudflare Worker worker.js + wrangler.toml) from forged tools.",
    inputSchema: {
      type: "object",
      properties: {
        server_name: { type: "string", description: "Slug name for the new MCP server" },
        source_url: { type: "string", description: "Optional GitHub repo or docs URL this server wraps" },
        include_forged_tools: {
          type: "array",
          items: { type: "string" },
          description: "Optional list of forged tool names to include (empty = all)",
        },
      },
      required: ["server_name"],
    },
  },
  {
    name: "kv_store",
    description: "Simple cloud key-value scratchpad (get, set, list, delete) to store notes, state, or cached data between calls.",
    inputSchema: {
      type: "object",
      properties: {
        action: { type: "string", enum: ["get", "set", "list", "delete"] },
        key: { type: "string", description: "Key name (required for get/set/delete)" },
        value: { type: "string", description: "Value string (required for set)" },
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
        name: { type: "string", description: "Forged tool name" },
        arguments: { type: "object", description: "Arguments matching the tool's schema" },
      },
      required: ["name"],
    },
  },
  {
    name: "delete_forged_tool",
    description: "Removes a forged tool from the registry.",
    inputSchema: {
      type: "object",
      properties: {
        name: { type: "string", description: "Forged tool name to delete" },
      },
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
    if (key === "url" || key === "url_without_https") {
      return val.replace(/^https?:\/\//i, "");
    }
    if (key === "path") {
      return val.split("/").map(encodeURIComponent).join("/");
    }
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
    "args", "fetch", "fs", "path", "os", "crypto", "execFileAsync", "FFMPEG_PATH", "YTDLP_PATH", "stripHtml",
    code
  );
  const res = await fn(args, fetch, fs, path, os, crypto, execFileAsync, FFMPEG_PATH, YTDLP_PATH, stripHtml);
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
  const headers = { "User-Agent": "MCP-Forge/2.0", ...(tool.headers || {}) };
  const opts = { method, headers };
  if (method !== "GET" && method !== "HEAD" && tool.body_template) {
    opts.body = interpolateRaw(tool.body_template, args);
    if (!headers["Content-Type"] && !headers["content-type"]) {
      headers["Content-Type"] = "application/json";
    }
  }
  try {
    const resp = await fetch(url, opts);
    const text = await resp.text();
    return {
      isError: !resp.ok,
      content: [{ type: "text", text: `HTTP ${resp.status} ${resp.statusText}\n${text.slice(0, 24000)}` }],
    };
  } catch (err) {
    return textErr(`Request failed for ${method} ${url}: ${err?.message || err}`);
  }
}

function sanitizeName(raw) {
  return String(raw || "")
    .toLowerCase()
    .replace(/[^a-z0-9_]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 60);
}

async function handleToolCall(name, args = {}) {
  const reg = loadRegistry();

  if (name === "http_request") {
    const url = String(args.url || "").trim();
    if (!/^https?:\/\//i.test(url)) return textErr("url must start with http:// or https://");
    const method = (args.method || "GET").toUpperCase();
    const headers = {
      "User-Agent": "Mozilla/5.0 (compatible; MCP-Forge/2.0)",
      ...(args.headers || {}),
    };
    const opts = { method, headers, redirect: "follow" };
    if (method !== "GET" && method !== "HEAD" && args.body !== undefined) {
      opts.body = typeof args.body === "string" ? args.body : JSON.stringify(args.body);
    }
    try {
      const resp = await fetch(url, opts);
      let body = await resp.text();
      if (args.extract_text) body = stripHtml(body);
      const limit = Math.min(Math.max(Number(args.max_chars || 20000), 500), 50000);
      return {
        isError: !resp.ok,
        content: [{ type: "text", text: `HTTP ${resp.status} ${resp.statusText} (${resp.url})\n${body.slice(0, limit)}` }],
      };
    } catch (err) {
      return textErr(`HTTP request failed: ${err?.message || err}`);
    }
  }

  if (name === "run_js") {
    try {
      return await runAsyncJs(String(args.code || ""), args.args || {});
    } catch (err) {
      return textErr(`run_js error: ${err?.stack || err?.message || err}`);
    }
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
        env: {
          ...process.env,
          FFMPEG_PATH,
          YTDLP_PATH,
          PATH: `${path.join(process.cwd(), "bin")}:${path.dirname(FFMPEG_PATH || "/usr/bin")}:${process.env.PATH || ""}`,
        },
      });
      return textOk(`exit=0\n${stdout}${stderr ? `\n[stderr]\n${stderr}` : ""}`.slice(0, 24000));
    } catch (err) {
      return textErr(
        `exit=${err?.code ?? 1}\n${err?.stdout || ""}\n${err?.stderr || err?.message || ""}`.slice(0, 24000)
      );
    }
  }

  if (name === "kv_store") {
    const kv = loadKv();
    const action = args.action;
    if (action === "list") {
      const keys = Object.keys(kv);
      return textOk(keys.length ? keys.join("\n") : "(empty)");
    }
    const k = String(args.key || "").trim();
    if (!k) return textErr("key is required");
    if (action === "get") return textOk(kv[k] !== undefined ? String(kv[k]) : "(not found)");
    if (action === "set") {
      kv[k] = String(args.value ?? "");
      saveKv(kv);
      return textOk(`Saved key '${k}' (${kv[k].length} chars).`);
    }
    if (action === "delete") {
      delete kv[k];
      saveKv(kv);
      return textOk(`Deleted key '${k}'.`);
    }
    return textErr("Invalid action");
  }

  if (name === "forge_from_http") {
    const cleanName = sanitizeName(args.name);
    if (!cleanName) return textErr("Invalid tool name");
    const urlTemplate = String(args.url_template || args.url || "").trim();
    if (!/^https?:\/\//i.test(urlTemplate)) {
      return textErr("Missing or invalid url_template (must start with http:// or https://)");
    }
    reg.tools[cleanName] = {
      kind: "http",
      name: cleanName,
      description: String(args.description || `Forged HTTP tool -> ${urlTemplate}`),
      method: (args.method || "GET").toUpperCase(),
      url_template: urlTemplate,
      headers: args.headers || {},
      body_template: args.body_template || "",
      inputSchema: { type: "object", properties: args.params_schema || {} },
      createdAt: new Date().toISOString(),
    };
    saveRegistry(reg);
    return textOk(`Forged HTTP tool '${cleanName}'. Total forged tools: ${Object.keys(reg.tools).length}.`);
  }

  if (name === "forge_from_js") {
    const cleanName = sanitizeName(args.name);
    if (!cleanName) return textErr("Invalid tool name");
    const code = String(args.code || "").trim();
    if (!code) return textErr("code is required");
    reg.tools[cleanName] = {
      kind: "js",
      name: cleanName,
      description: String(args.description || `Custom JS tool '${cleanName}'`),
      code,
      inputSchema: { type: "object", properties: args.params_schema || {} },
      createdAt: new Date().toISOString(),
    };
    saveRegistry(reg);
    return textOk(`Forged JS tool '${cleanName}'. Total forged tools: ${Object.keys(reg.tools).length}.`);
  }

  if (name === "forge_from_openapi") {
    const resp = await fetch(args.spec_url, { headers: { "User-Agent": "MCP-Forge/2.0" } });
    if (!resp.ok) return textErr(`Failed to fetch OpenAPI spec: HTTP ${resp.status}`);
    const spec = await resp.json();
    const baseUrl = (args.base_url || spec.servers?.[0]?.url || "").replace(/\/+$/, "");
    if (!baseUrl) return textErr("Could not determine base_url from OpenAPI spec; pass base_url explicitly.");
    const maxTools = Math.min(Math.max(Number(args.max_tools || 15), 1), 40);
    const prefix = sanitizeName(args.prefix || "api");
    const headers = args.auth_header ? { Authorization: args.auth_header } : {};
    const forged = [];

    for (const [routePath, methods] of Object.entries(spec.paths || {})) {
      for (const [m, op] of Object.entries(methods || {})) {
        if (forged.length >= maxTools) break;
        const method = m.toUpperCase();
        if (!["GET", "POST", "PUT", "PATCH", "DELETE"].includes(method)) continue;
        const opId = op.operationId || `${method}_${routePath}`;
        const toolName = sanitizeName(`${prefix}_${opId}`);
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
          kind: "http",
          name: toolName,
          description: (op.summary || op.description || `${method} ${routePath}`).slice(0, 220),
          method,
          url_template: `${baseUrl}${templatedPath}${qs}`,
          headers,
          body_template: "",
          inputSchema: { type: "object", properties: props },
          createdAt: new Date().toISOString(),
        };
        forged.push(toolName);
      }
      if (forged.length >= maxTools) break;
    }
    saveRegistry(reg);
    return textOk(`Forged ${forged.length} tools from ${args.spec_url}:\n- ${forged.join("\n- ")}`);
  }

  if (name === "forge_server_scaffold") {
    const slug = sanitizeName(args.server_name).replace(/_/g, "-") || "custom-mcp";
    const wanted = Array.isArray(args.include_forged_tools) && args.include_forged_tools.length
      ? args.include_forged_tools.map((n) => reg.tools[n]).filter(Boolean)
      : Object.values(reg.tools);
    const workerCode = generateCloudflareWorker(slug, args.source_url || "", wanted);
    const wrangler = `name = "${slug}"\nmain = "worker.js"\ncompatibility_date = "2025-03-01"\n`;
    return textOk(
      `Scaffolded standalone Cloudflare Worker MCP server '${slug}' (${wanted.length} baked tools).\n\n=== wrangler.toml ===\n${wrangler}\n=== worker.js ===\n${workerCode}`
    );
  }

  if (name === "list_forged_tools") {
    const list = Object.values(reg.tools);
    if (!list.length) return textOk("(no forged tools yet)");
    return textOk(
      list.map((t) => `- ${t.name}: [${t.kind === "js" ? "JS" : t.method}] ${t.url_template || "custom JS"} — ${t.description}`).join("\n")
    );
  }

  if (name === "run_forged_tool") {
    const target = reg.tools[args.name];
    if (!target) return textErr(`Forged tool not found: ${args.name}`);
    return executeForgedTool(target, args.arguments || {});
  }

  if (name === "delete_forged_tool") {
    if (!reg.tools[args.name]) return textErr(`Forged tool not found: ${args.name}`);
    delete reg.tools[args.name];
    saveRegistry(reg);
    return textOk(`Deleted forged tool '${args.name}'.`);
  }

  if (name === "inspect_reel") {
    return inspectInstagramReel(String(args.url || ""), Number(args.frames || 4));
  }

  if (reg.tools[name]) {
    return executeForgedTool(reg.tools[name], args);
  }

  return textErr(`Unknown tool: ${name}`);
}

function generateCloudflareWorker(slug, sourceUrl, tools) {
  return `// Auto-generated by MCP Forge (${slug})
// Source: ${sourceUrl || "custom"}
const TOOLS = ${JSON.stringify(tools.filter((t) => t.kind !== "js"), null, 2)};

function interpolate(t, a = {}) {
  return String(t || "").replace(/\\{\\{(\\w+)\\}\\}/g, (_, k) => (a[k] != null ? encodeURIComponent(String(a[k])) : ""));
}

export default {
  async fetch(request) {
    const cors = {
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Methods": "GET, POST, DELETE, OPTIONS",
      "Access-Control-Allow-Headers": "Content-Type, Authorization, Mcp-Session-Id, MCP-Protocol-Version, Accept",
    };
    if (request.method === "OPTIONS") return new Response("", { status: 204, headers: cors });
    const url = new URL(request.url);
    if (url.pathname === "/health" || request.method === "GET") {
      return new Response(JSON.stringify({ status: "ok", server: "${slug}", tools: TOOLS.length }), {
        headers: { ...cors, "Content-Type": "application/json" },
      });
    }
    const body = await request.json();
    const { id, method, params = {} } = body;
    const reply = (result) => new Response(JSON.stringify({ jsonrpc: "2.0", id, result }), {
      headers: { ...cors, "Content-Type": "application/json" },
    });
    if (method === "initialize") {
      return reply({
        protocolVersion: params.protocolVersion || "2025-03-26",
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: "${slug}", version: "1.0.0" },
      });
    }
    if (method === "tools/list") {
      return reply({ tools: TOOLS.map((t) => ({ name: t.name, description: t.description, inputSchema: t.inputSchema })) });
    }
    if (method === "tools/call") {
      const tool = TOOLS.find((t) => t.name === params.name);
      if (!tool) return reply({ isError: true, content: [{ type: "text", text: "Unknown tool: " + params.name }] });
      const targetUrl = interpolate(tool.url_template, params.arguments || {});
      const resp = await fetch(targetUrl, { method: tool.method || "GET", headers: tool.headers || {} });
      const txt = await resp.text();
      return reply({ isError: !resp.ok, content: [{ type: "text", text: txt.slice(0, 24000) }] });
    }
    return reply({});
  },
};`;
}

async function buildStoryboardGrid(videoPath, gridFrames = 4) {
  if (!FFMPEG_PATH || !fs.existsSync(FFMPEG_PATH)) return null;
  const tile = gridFrames >= 6 ? "3x2" : "2x2";
  const outId = `grid_${Date.now()}_${Math.random().toString(36).slice(2, 7)}.jpg`;
  const outPath = path.join(PREVIEW_DIR, outId);
  try {
    await execFileAsync(
      FFMPEG_PATH,
      [
        "-y",
        "-i", videoPath,
        "-vf", `fps=1/2,scale=360:-2,tile=${tile}`,
        "-frames:v", "1",
        "-q:v", "5",
        outPath,
      ],
      { timeout: 25000 }
    );
    if (!fs.existsSync(outPath) || fs.statSync(outPath).size < 1000) {
      await execFileAsync(
        FFMPEG_PATH,
        [
          "-y",
          "-i", videoPath,
          "-vf", `fps=1,scale=360:-2,tile=${tile}`,
          "-frames:v", "1",
          "-q:v", "5",
          outPath,
        ],
        { timeout: 25000 }
      );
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
  let usedUrl = rawUrl;
  let lastStatus = 0;

  if (isInstagram && shortcode) {
    const urls = [
      `https://www.instagram.com/reel/${shortcode}/embed/captioned/`,
      `https://www.instagram.com/p/${shortcode}/embed/captioned/`,
    ];
    for (const u of urls) {
      try {
        const resp = await fetch(u, {
          headers: { "User-Agent": ua, "Accept": "text/html,application/xhtml+xml", "Accept-Language": "en-US,en;q=0.9" },
          redirect: "follow",
        });
        lastStatus = resp.status;
        const body = await resp.text();
        if (resp.ok && body.length > 500) {
          html = body;
          usedUrl = u;
          break;
        }
      } catch {}
    }
  }

  const decode = (s) =>
    String(s || "")
      .replace(/\\u([0-9a-fA-F]{4})/g, (_, h) => String.fromCharCode(parseInt(h, 16)))
      .replace(/\\\//g, "/")
      .replace(/&amp;/g, "&")
      .replace(/&quot;/g, '"')
      .replace(/&#x27;/g, "'")
      .replace(/&lt;/g, "<")
      .replace(/&gt;/g, ">")
      .trim();

  const captionBlock = html.match(/class="Caption"[^>]*>([\s\S]*?)<div class="CaptionComments"/i)?.[1] || "";
  const cleanCaption = decode(captionBlock.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim());
  const username = (html.match(/class="UsernameText"[^>]*>([^<]+)</i)?.[1] || "").trim();

  const notes = [];
  let tmpVideo = "";
  let ytdlpTitle = "";

  if (fs.existsSync(YTDLP_PATH)) {
    const outPath = path.join(os.tmpdir(), `ytdlp_${Date.now()}.mp4`);
    try {
      const { stdout } = await execFileAsync(
        YTDLP_PATH,
        [
          "--no-playlist",
          "--print", "after_move:%(title)s | %(duration)ss",
          "-f", "mp4[filesize<25M]/best[filesize<25M]/worst",
          "-o", outPath,
          rawUrl,
        ],
        { timeout: 30000 }
      );
      ytdlpTitle = String(stdout || "").trim();
      if (fs.existsSync(outPath) && fs.statSync(outPath).size > 5000) {
        tmpVideo = outPath;
        notes.push(`Downloaded via yt-dlp (${(fs.statSync(outPath).size / 1024 / 1024).toFixed(2)} MB)`);
      }
    } catch (e) {
      notes.push(`yt-dlp note: ${(e?.stderr || e?.message || "").slice(0, 180)}`);
    }
  }

  let grid = null;
  if (tmpVideo) {
    grid = await buildStoryboardGrid(tmpVideo, numFrames);
    try { fs.unlinkSync(tmpVideo); } catch {}
  }

  const summary = [
    shortcode ? `Shortcode: ${shortcode}` : `URL: ${rawUrl}`,
    lastStatus ? `Embed Fetch: ${usedUrl} (HTTP ${lastStatus})` : "",
    username ? `Author: @${username}` : "",
    ytdlpTitle ? `Video Info: ${ytdlpTitle}` : "",
    cleanCaption ? `Caption: ${cleanCaption}` : "",
    grid ? `Storyboard Preview URL: ${grid.previewUrl}` : "Storyboard: unavailable",
    `Cloud Engines: ffmpeg=${FFMPEG_PATH ? "ready" : "missing"}, yt-dlp=${fs.existsSync(YTDLP_PATH) ? "ready" : "missing"}`,
    ...notes,
  ].filter(Boolean).join("\n");

  const content = [{ type: "text", text: summary }];
  if (grid?.imageBlock) content.push(grid.imageBlock);
  return { isError: false, content };
}

function textOk(text) {
  return { isError: false, content: [{ type: "text", text }] };
}
function textErr(text) {
  return { isError: true, content: [{ type: "text", text }] };
}

const server = http.createServer(async (req, res) => {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, DELETE, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type, Authorization, Mcp-Session-Id, MCP-Protocol-Version, Accept");
  res.setHeader("Access-Control-Expose-Headers", "Mcp-Session-Id");

  if (req.method === "OPTIONS") {
    res.writeHead(204);
    return res.end();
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

  if (req.url === "/health" || (req.url === "/" && req.method === "GET")) {
    const reg = loadRegistry();
    res.writeHead(200, { "Content-Type": "application/json" });
    return res.end(
      JSON.stringify({
        status: "ok",
        server: "mcp-forge",
        version: "2.0.0",
        builtinTools: BUILTIN_TOOLS.length,
        forgedTools: Object.keys(reg.tools).length,
        engines: { ffmpeg: Boolean(FFMPEG_PATH), ytdlp: fs.existsSync(YTDLP_PATH) },
      })
    );
  }

  if (req.url === "/mcp" && req.method === "POST") {
    if (BEARER_TOKEN && req.headers.authorization !== `Bearer ${BEARER_TOKEN}`) {
      res.writeHead(401, { "Content-Type": "application/json" });
      return res.end(JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32001, message: "Unauthorized" } }));
    }

    let raw = "";
    for await (const chunk of req) raw += chunk;
    let body;
    try {
      body = JSON.parse(raw);
    } catch {
      res.writeHead(400, { "Content-Type": "application/json" });
      return res.end(JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Invalid JSON" } }));
    }

    const { id, method = "", params = {} } = body;
    res.setHeader("Mcp-Session-Id", SESSION_ID);

    if (method.startsWith("notifications/")) {
      res.writeHead(202, { "Content-Type": "application/json" });
      return res.end("");
    }

    let result;
    if (method === "initialize") {
      result = {
        protocolVersion: params.protocolVersion || "2025-03-26",
        capabilities: { tools: { listChanged: true } },
        serverInfo: { name: "mcp-forge", version: "2.0.0" },
      };
    } else if (method === "ping") {
      result = {};
    } else if (method === "tools/list") {
      const reg = loadRegistry();
      const dynamicTools = Object.values(reg.tools).map((t) => ({
        name: t.name,
        description: `[Forged] ${t.description}`,
        inputSchema: t.inputSchema,
      }));
      result = { tools: [...BUILTIN_TOOLS, ...dynamicTools] };
    } else if (method === "tools/call") {
      try {
        result = await handleToolCall(params.name, params.arguments || {});
      } catch (err) {
        result = textErr(`Tool error: ${err?.message || err}`);
      }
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
  console.log(`MCP Forge v2.0 listening on http://0.0.0.0:${PORT}/mcp`);
});
