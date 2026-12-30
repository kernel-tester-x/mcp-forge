# MCP Forge — The Meta-MCP Server

A zero-dependency **MCP Streamable HTTP (`2025-03-26`)** server that lets Gemini (or any MCP client) dynamically create, hot-load, run, and export new MCP tools & standalone Cloudflare Worker MCP servers from any source.

## Tools Included
- `forge_from_http` — Turn any REST API, webhook, or n8n workflow URL into a live hot-loaded MCP tool (`{{param}}` templates).
- `forge_from_openapi` — Point at any `openapi.json` / `swagger.json` URL and auto-generate up to 40 live MCP tools in one call.
- `forge_server_scaffold` — Export any forged tools into a standalone Cloudflare Worker (`worker.js` + `wrangler.toml`) ready for free 24/7 hosting.
- `list_forged_tools` / `run_forged_tool` / `delete_forged_tool` — Manage and run forged tools live.

## Run Anywhere (Zero `npm install`)
```bash
node server.mjs
# Endpoint: http://localhost:8788/mcp
```

## Optional Auth
```bash
MCP_FORGE_TOKEN="your-secret" PORT=8788 node server.mjs
```

## Free 24/7 Hosting Options
- **Render (1-Click Blueprint)**: Connect `kernel-tester-x/mcp-forge` on Render using `render.yaml`, then add `https://<your-app>.onrender.com/mcp` in Gemini Custom Connectors.
- **Railway / Fly.io**: Connect this repo, start command `node server.mjs`, copy `https://<your-app>/mcp` into Gemini Custom Connectors.
- **Cloudflare Workers**: Call `forge_server_scaffold` to generate `worker.js` + `wrangler.toml`, then `npx wrangler deploy`.
