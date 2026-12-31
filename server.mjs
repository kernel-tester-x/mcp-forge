#!/usr/bin/env node
/**
 * MCP Forge — Meta-MCP Server (Streamable HTTP 2025-03-26)
 * Zero external dependencies. Runs on Node 18+ (Termux, Render, Railway, Fly.io, PC).
 *
 * Lets an AI agent forge, hot-load, call, and export new MCP tools & standalone MCP servers
 * from any REST API, OpenAPI/Swagger spec, GitHub repo, or custom template.
 */
import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";

const PORT = Number(process.env.PORT || 8788);
const BEARER_TOKEN = process.env.MCP_FORGE_TOKEN || "";
const REGISTRY_PATH = process.env.MCP_FORGE_DB || path.join(process.cwd(), "forged-tools.json");
const SESSION_ID = crypto.randomUUID();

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

const BUILTIN_TOOLS = [
  {
    name: "forge_from_http",
    description:
      "Instantly creates and hot-loads a new MCP tool backed by any HTTP/REST API, webhook, or n8n workflow URL. Use {{param}} placeholders in url_template or body_template.",
    inputSchema: {
      type: "object",
      properties: {
        name: { type: "string", description: "Unique snake_case tool name (e.g. get_weather_api)" },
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
    name: "forge_from_openapi",
    description:
      "Fetches an OpenAPI 3.x / Swagger JSON spec from a URL and automatically forges live callable MCP tools for its endpoints (up to max_tools).",
    inputSchema: {
      type: "object",
      properties: {
        prefix: { type: "string", description: "Prefix for forged tool names (e.g. stripe_ or gh_)" },
        spec_url: { type: "string", description: "Direct HTTPS URL to openapi.json / swagger.json" },
        base_url: { type: "string", description: "Optional override for API base URL" },
        auth_header: { type: "string", description: "Optional Authorization header value (e.g. Bearer xxx)" },
        max_tools: { type: "integer", description: "Max endpoints to forge (default 15, max 40)" },
      },
      required: ["prefix", "spec_url"],
    },
  },
  {
    name: "forge_server_scaffold",
    description:
      "Generates a complete, deploy-ready standalone Streamable HTTP MCP server (Node.js server.mjs + Cloudflare Worker worker.js + wrangler.toml) from a source description, GitHub repo URL, or list of forged tools.",
    inputSchema: {
      type: "object",
      properties: {
        server_name: { type: "string", description: "Slug name for the new MCP server (e.g. my-api-mcp)" },
        source_url: { type: "string", description: "Optional GitHub repo or docs URL this server wraps" },
        include_forged_tools: {
          type: "array",
          items: { type: "string" },
          description: "Optional list of currently forged tool names to bake into the standalone server (empty = all)",
        },
      },
      required: ["server_name"],
    },
  },
  {
    name: "list_forged_tools",
    description: "Lists all dynamically forged MCP tools currently active in MCP Forge.",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "run_forged_tool",
    description: "Executes any forged tool by name with arguments (you can also call forged tools directly by their own tool name).",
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
  {
    name: "inspect_reel",
    description: "Inspects a public Instagram Reel or Post URL: fetches caption, author, metadata, and returns the cover/thumbnail frame as a native image block so the AI can see it.",
    inputSchema: {
      type: "object",
      properties: {
        url: { type: "string", description: "Full Instagram Reel/Post URL or shortcode" },
      },
      required: ["url"],
    },
  },
];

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

async function executeForgedTool(tool, args = {}) {
  const url = interpolate(tool.url_template, args);
  const method = (tool.method || "GET").toUpperCase();
  const headers = { "User-Agent": "MCP-Forge/1.0", ...(tool.headers || {}) };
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
      content: [
        {
          type: "text",
          text: `HTTP ${resp.status} ${resp.statusText}\n${text.slice(0, 24000)}`,
        },
      ],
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

  if (name === "forge_from_http") {
    const cleanName = sanitizeName(args.name);
    if (!cleanName) return textErr("Invalid tool name");
    const urlTemplate = String(args.url_template || args.url || "").trim();
    if (!/^https?:\/\//i.test(urlTemplate)) {
      return textErr("Missing or invalid url_template (must start with http:// or https://)");
    }
    const props = args.params_schema || {};
    reg.tools[cleanName] = {
      name: cleanName,
      description: String(args.description || `Forged HTTP tool -> ${urlTemplate}`),
      method: (args.method || "GET").toUpperCase(),
      url_template: urlTemplate,
      headers: args.headers || {},
      body_template: args.body_template || "",
      inputSchema: { type: "object", properties: props },
      createdAt: new Date().toISOString(),
    };
    saveRegistry(reg);
    return textOk(`Forged and hot-loaded tool '${cleanName}' (${reg.tools[cleanName].method} ${reg.tools[cleanName].url_template}). Total forged tools: ${Object.keys(reg.tools).length}.`);
  }

  if (name === "forge_from_openapi") {
    const resp = await fetch(args.spec_url, { headers: { "User-Agent": "MCP-Forge/1.0" } });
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
    if (!list.length) return textOk("(no forged tools yet — call forge_from_http or forge_from_openapi to create one)");
    return textOk(list.map((t) => `- ${t.name}: [${t.method}] ${t.url_template} — ${t.description}`).join("\n"));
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
    return inspectInstagramReel(String(args.url || ""));
  }

  if (reg.tools[name]) {
    return executeForgedTool(reg.tools[name], args);
  }

  return textErr(`Unknown tool: ${name}`);
}

function generateCloudflareWorker(slug, sourceUrl, tools) {
  return `// Auto-generated by MCP Forge (${slug})
// Source: ${sourceUrl || "custom"}
const TOOLS = ${JSON.stringify(tools, null, 2)};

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

async function inspectInstagramReel(rawUrl) {
  const m = rawUrl.match(/(?:reel|reels|p)\/([A-Za-z0-9_-]+)/i);
  const shortcode = m ? m[1] : rawUrl.trim().replace(/[^A-Za-z0-9_-]/g, "");
  if (!shortcode) return textErr("Could not extract Instagram Reel shortcode from URL.");

  const ua = "Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1";
  const urls = [
    `https://www.instagram.com/reel/${shortcode}/embed/captioned/`,
    `https://www.instagram.com/p/${shortcode}/embed/captioned/`,
    `https://www.instagram.com/reel/${shortcode}/`,
  ];

  let html = "";
  let usedUrl = "";
  let lastStatus = 0;

  for (const u of urls) {
    try {
      const resp = await fetch(u, {
        headers: {
          "User-Agent": ua,
          "Accept": "text/html,application/xhtml+xml",
          "Accept-Language": "en-US,en;q=0.9",
        },
        redirect: "follow",
      });
      lastStatus = resp.status;
      const body = await resp.text();
      if (resp.ok && body.length > 500 && !body.includes("accounts/login")) {
        html = body;
        usedUrl = u;
        break;
      }
      if (!html && body.length > 200) {
        html = body;
        usedUrl = u;
      }
    } catch {}
  }

  if (!html) return textErr(`Instagram did not return content (HTTP ${lastStatus}).`);

  const decode = (s) =>
    String(s || "")
      .replace(/&amp;/g, "&")
      .replace(/&quot;/g, '"')
      .replace(/&#x27;/g, "'")
      .replace(/&lt;/g, "<")
      .replace(/&gt;/g, ">")
      .replace(/\\u([0-9a-fA-F]{4})/g, (_, h) => String.fromCharCode(parseInt(h, 16)))
      .replace(/\\\//g, "/")
      .trim();

  const meta = (prop) => {
    const r = new RegExp(`<meta[^>]+(?:property|name)=["']${prop}["'][^>]+content=["']([^"']+)["']`, "i");
    const hit = html.match(r);
    return hit ? decode(hit[1]) : "";
  };

  const title = meta("og:title") || (html.match(/<title>([^<]+)<\/title>/i)?.[1] || "").trim();
  const ogDesc = meta("og:description");
  const captionBlock = html.match(/class="Caption"[^>]*>([\s\S]*?)<div class="CaptionComments"/i)?.[1] || "";
  const cleanCaption = decode(captionBlock.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim());
  const username = (html.match(/class="UsernameText"[^>]*>([^<]+)</i)?.[1] || "").trim();
  const imgUrl =
    meta("og:image") ||
    decode(html.match(/class="EmbeddedMediaImage"[^>]+src="([^"]+)"/i)?.[1] || "") ||
    decode(html.match(/"display_url":"([^"]+)"/i)?.[1] || "");
  const videoUrl = decode(html.match(/"video_url":"([^"]+)"/i)?.[1] || "");

  const loginWalled = /login/i.test(title) || (!cleanCaption && !ogDesc && !imgUrl);

  const summary = [
    `Shortcode: ${shortcode}`,
    `Fetched: ${usedUrl} (HTTP ${lastStatus})`,
    username ? `Author: @${username}` : "",
    title ? `Title: ${title}` : "",
    cleanCaption ? `Caption: ${cleanCaption}` : ogDesc ? `Description: ${ogDesc}` : "",
    videoUrl ? `Direct Video URL: ${videoUrl}` : "",
    loginWalled ? "Status: Instagram returned a login wall or blocked Render's cloud IP — use Box Bridge on your phone to view it directly on your residential IP." : "",
  ].filter(Boolean).join("\n");

  const content = [{ type: "text", text: summary }];

  if (imgUrl && /^https?:\/\//i.test(imgUrl)) {
    try {
      const imgResp = await fetch(imgUrl, { headers: { "User-Agent": ua } });
      if (imgResp.ok) {
        const buf = Buffer.from(await imgResp.arrayBuffer());
        if (buf.length > 1000 && buf.length < 4 * 1024 * 1024) {
          const mimeType = imgResp.headers.get("content-type")?.split(";")[0] || "image/jpeg";
          content.push({ type: "image", data: buf.toString("base64"), mimeType });
        }
      }
    } catch {}
  }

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

  if (req.url === "/health" || (req.url === "/" && req.method === "GET")) {
    const reg = loadRegistry();
    res.writeHead(200, { "Content-Type": "application/json" });
    return res.end(
      JSON.stringify({
        status: "ok",
        server: "mcp-forge",
        builtinTools: BUILTIN_TOOLS.length,
        forgedTools: Object.keys(reg.tools).length,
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
        serverInfo: { name: "mcp-forge", version: "1.0.0" },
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
  console.log(`MCP Forge listening on http://0.0.0.0:${PORT}/mcp`);
});
