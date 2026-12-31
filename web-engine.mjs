/**
 * web-engine.mjs — Context7 Proxy, Deep Link Spider, YouTube Transcript, Reddit, X/Twitter, GitHub Reader
 */
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export function htmlToMarkdown(rawHtml) {
  return String(rawHtml || "")
    .replace(/<script[\s\S]*?<\/script>/gi, "")
    .replace(/<style[\s\S]*?<\/style>/gi, "")
    .replace(/<noscript[\s\S]*?<\/noscript>/gi, "")
    .replace(/<nav[\s\S]*?<\/nav>/gi, "")
    .replace(/<footer[\s\S]*?<\/footer>/gi, "")
    .replace(/<h1[^>]*>([\s\S]*?)<\/h1>/gi, "\n# $1\n")
    .replace(/<h2[^>]*>([\s\S]*?)<\/h2>/gi, "\n## $1\n")
    .replace(/<h3[^>]*>([\s\S]*?)<\/h3>/gi, "\n### $1\n")
    .replace(/<pre[^>]*>([\s\S]*?)<\/pre>/gi, "\n```\n$1\n```\n")
    .replace(/<code[^>]*>([\s\S]*?)<\/code>/gi, "`$1`")
    .replace(/<li[^>]*>([\s\S]*?)<\/li>/gi, "- $1\n")
    .replace(/<a[^>]+href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/gi, "[$2]($1)")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/p>/gi, "\n\n")
    .replace(/<[^>]+>/g, "")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&nbsp;/g, " ")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

export function extractLinksFromHtml(rawHtml, baseUrl) {
  const found = new Set();
  for (const m of String(rawHtml || "").matchAll(/href=["']([^"'#]+)["']/gi)) {
    try {
      const abs = new URL(m[1], baseUrl).href;
      if (/^https?:\/\//i.test(abs)) found.add(abs);
    } catch {}
  }
  return [...found];
}

export async function deepReadUrl(args = {}) {
  const url = String(args.url || "").trim();
  if (!/^https?:\/\//i.test(url)) return { isError: true, text: "url must start with http:// or https://" };
  const maxChars = Math.min(40000, Math.max(1000, Number(args.max_chars) || 18000));
  const followLinks = Math.min(5, Math.max(0, Number(args.follow_links) || 0));
  const linkFilter = String(args.link_filter || "").trim().toLowerCase();

  try {
    const resp = await fetch(url, {
      headers: {
        "User-Agent": "Mozilla/5.0 (compatible; MCP-Forge/3.0)",
        Accept: "text/html,application/xhtml+xml,text/plain,application/json",
      },
      redirect: "follow",
    });
    const raw = await resp.text();
    if (!resp.ok) return { isError: true, text: `HTTP ${resp.status} ${resp.statusText}: ${raw.slice(0, 400)}` };

    const md = htmlToMarkdown(raw);
    const links = extractLinksFromHtml(raw, resp.url);
    const sections = [`# ${resp.url} (HTTP ${resp.status})\n\n${md.slice(0, maxChars)}`];

    if (followLinks > 0 && links.length) {
      const candidates = links
        .filter((l) => l !== resp.url && (!linkFilter || l.toLowerCase().includes(linkFilter)))
        .slice(0, followLinks);
      for (const subUrl of candidates) {
        try {
          const sr = await fetch(subUrl, {
            headers: { "User-Agent": "Mozilla/5.0 (compatible; MCP-Forge/3.0)" },
            redirect: "follow",
          });
          if (sr.ok) {
            const subMd = htmlToMarkdown(await sr.text());
            sections.push(`\n---\n## Followed Link: ${sr.url}\n${subMd.slice(0, 4500)}`);
          }
        } catch {}
      }
    }

    sections.push(`\n---\n### Extracted Links (${links.length} total, showing up to 40)\n${links.slice(0, 40).join("\n")}`);
    return { isError: false, text: sections.join("\n").slice(0, 45000) };
  } catch (e) {
    return { isError: true, text: `deep_read_url failed: ${e?.message || e}` };
  }
}

export async function context7Docs(args = {}) {
  const library = String(args.library || "").trim();
  const query = String(args.query || "").trim();
  if (!library || !query) return { isError: true, text: "library and query are required." };

  const mcpCall = async (name, toolArgs) => {
    const resp = await fetch("https://mcp.context7.com/mcp", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: Date.now(),
        method: "tools/call",
        params: { name, arguments: toolArgs },
      }),
    });
    const raw = await resp.text();
    if (!resp.ok) throw new Error(`Context7 HTTP ${resp.status}: ${raw.slice(0, 300)}`);
    const jsonLine = raw.startsWith("{")
      ? raw
      : (raw.split("\n").find((l) => l.startsWith("data:")) || "").replace(/^data:\s*/, "");
    return JSON.parse(jsonLine);
  };

  try {
    let libId = library.startsWith("/") ? library : "";
    if (!libId) {
      const resolved = await mcpCall("resolve-library-id", { libraryName: library, query });
      const txt = resolved?.result?.content?.[0]?.text || "";
      const idMatch = txt.match(/Context7-compatible library ID:\s*(\/[^\s\n]+)/i) || txt.match(/(\/[a-zA-Z0-9_.-]+\/[a-zA-Z0-9_.-]+)/);
      if (!idMatch) {
        return { isError: false, text: `Could not auto-pick library ID for '${library}'. Raw results:\n${txt.slice(0, 4000)}` };
      }
      libId = idMatch[1];
    }
    const docs = await mcpCall("query-docs", { libraryId: libId, query });
    const content = docs?.result?.content?.map((c) => c.text).join("\n") || JSON.stringify(docs);
    return { isError: false, text: `Context7 Library: ${libId}\nQuery: ${query}\n\n${content.slice(0, 28000)}` };
  } catch (e) {
    return { isError: true, text: `context7_docs proxy failed: ${e?.message || e}` };
  }
}

export async function youtubeTranscript(args = {}, ytdlpPath) {
  const url = String(args.url || "").trim();
  if (!url) return { isError: true, text: "YouTube URL is required." };
  if (!ytdlpPath || !fs.existsSync(ytdlpPath)) {
    return { isError: true, text: "yt-dlp binary is not available on server." };
  }
  const tmpPrefix = path.join(os.tmpdir(), `ytsub_${Date.now()}`);
  try {
    const { stdout } = await execFileAsync(
      ytdlpPath,
      [
        "--no-playlist",
        "--skip-download",
        "--write-auto-sub",
        "--write-sub",
        "--sub-lang", "en,en-US,hi",
        "--sub-format", "vtt/srt/best",
        "--print", "TITLE:%(title)s\nCHANNEL:%(channel)s\nDURATION:%(duration)ss\nDESCRIPTION:%(description).500s",
        "-o", `${tmpPrefix}.%(ext)s`,
        url,
      ],
      { timeout: 30000 }
    );
    const dir = os.tmpdir();
    const base = path.basename(tmpPrefix);
    const subFile = fs.readdirSync(dir).find((f) => f.startsWith(base) && (f.endsWith(".vtt") || f.endsWith(".srt")));
    let transcript = "(No subtitles/auto-captions available for this video)";
    if (subFile) {
      const rawSub = fs.readFileSync(path.join(dir, subFile), "utf8");
      try { fs.unlinkSync(path.join(dir, subFile)); } catch {}
      const lines = rawSub
        .split(/\r?\n/)
        .filter((l) => l && !l.startsWith("WEBVTT") && !l.includes("-->") && !/^\d+$/.test(l.trim()) && !l.startsWith("Kind:") && !l.startsWith("Language:"))
        .map((l) => l.replace(/<[^>]+>/g, "").trim())
        .filter(Boolean);
      const deduped = [];
      for (const l of lines) {
        if (deduped[deduped.length - 1] !== l) deduped.push(l);
      }
      transcript = deduped.join(" ").slice(0, 26000);
    }
    return { isError: false, text: `${stdout.trim()}\n\n=== TRANSCRIPT ===\n${transcript}` };
  } catch (e) {
    return { isError: true, text: `youtube_transcript failed: ${(e?.stderr || e?.message || "").slice(0, 300)}` };
  }
}

export async function redditRead(args = {}) {
  const url = String(args.url || "").trim();
  const query = String(args.query || "").trim();
  const subreddit = String(args.subreddit || "").replace(/^r\//i, "").trim();
  const limit = Math.min(25, Math.max(1, Number(args.limit) || 10));

  try {
    let target = "";
    if (url) {
      target = url.replace(/\/?(\?.*)?$/, ".json");
    } else if (query) {
      const base = subreddit ? `https://www.reddit.com/r/${subreddit}/search.json` : `https://www.reddit.com/search.json`;
      target = `${base}?q=${encodeURIComponent(query)}&restrict_sr=${subreddit ? "1" : "0"}&limit=${limit}&sort=relevance`;
    } else if (subreddit) {
      target = `https://www.reddit.com/r/${subreddit}/hot.json?limit=${limit}`;
    } else {
      return { isError: true, text: "Provide url, query, or subreddit." };
    }

    const resp = await fetch(target, {
      headers: { "User-Agent": "MCP-Forge/3.0 (by /u/mcp_forge_bot)" },
    });
    if (!resp.ok) return { isError: true, text: `Reddit HTTP ${resp.status}` };
    const data = await resp.json();

    if (Array.isArray(data)) {
      const post = data[0]?.data?.children?.[0]?.data || {};
      const comments = (data[1]?.data?.children || [])
        .filter((c) => c.kind === "t1")
        .slice(0, 20)
        .map((c) => ({ author: c.data.author, score: c.data.score, body: (c.data.body || "").slice(0, 800) }));
      return {
        isError: false,
        text: JSON.stringify(
          {
            title: post.title,
            subreddit: post.subreddit_name_prefixed,
            author: post.author,
            score: post.score,
            selftext: (post.selftext || "").slice(0, 6000),
            url: post.url,
            comments,
          },
          null,
          2
        ),
      };
    }

    const posts = (data?.data?.children || []).map((c) => ({
      title: c.data.title,
      subreddit: c.data.subreddit_name_prefixed,
      score: c.data.score,
      comments: c.data.num_comments,
      permalink: `https://www.reddit.com${c.data.permalink}`,
      snippet: (c.data.selftext || "").slice(0, 300),
    }));
    return { isError: false, text: JSON.stringify({ count: posts.length, posts }, null, 2) };
  } catch (e) {
    return { isError: true, text: `reddit_read failed: ${e?.message || e}` };
  }
}

export async function xReadPost(args = {}) {
  const raw = String(args.url || "").trim();
  const m = raw.match(/(?:x\.com|twitter\.com)\/([A-Za-z0-9_]+)\/status\/(\d+)/i);
  if (!m) return { isError: true, text: "Provide a valid X/Twitter status URL (https://x.com/user/status/12345)." };
  const [, user, id] = m;
  try {
    const resp = await fetch(`https://api.fxtwitter.com/${user}/status/${id}`, {
      headers: { "User-Agent": "MCP-Forge/3.0" },
    });
    if (!resp.ok) return { isError: true, text: `FxTwitter API HTTP ${resp.status}` };
    const data = await resp.json();
    const t = data.tweet || {};
    return {
      isError: false,
      text: JSON.stringify(
        {
          author: `@${t.author?.screen_name || user} (${t.author?.name || ""})`,
          created_at: t.created_at,
          text: t.text,
          likes: t.likes,
          retweets: t.retweets,
          replies: t.replies,
          media: (t.media?.all || []).map((x) => ({ type: x.type, url: x.url })),
          quote: t.quote ? { author: t.quote.author?.screen_name, text: t.quote.text } : null,
        },
        null,
        2
      ),
    };
  } catch (e) {
    return { isError: true, text: `x_read_post failed: ${e?.message || e}` };
  }
}

export async function githubRead(args = {}) {
  const owner = String(args.owner || "").trim();
  const repo = String(args.repo || "").trim();
  const filePath = String(args.path || "README.md").replace(/^\/+/, "");
  const branch = String(args.branch || "main").trim();
  if (!owner || !repo) return { isError: true, text: "owner and repo are required." };

  const headers = { "User-Agent": "MCP-Forge/3.0" };
  if (process.env.GITHUB_TOKEN) headers.Authorization = `Bearer ${process.env.GITHUB_TOKEN}`;

  try {
    const rawUrl = `https://raw.githubusercontent.com/${owner}/${repo}/${branch}/${filePath}`;
    const r = await fetch(rawUrl, { headers });
    if (r.ok) {
      const txt = await r.text();
      return { isError: false, text: `File: ${owner}/${repo}/${filePath} (${branch})\n\n${txt.slice(0, 28000)}` };
    }
    const apiUrl = `https://api.github.com/repos/${owner}/${repo}/contents/${filePath}`;
    const ar = await fetch(apiUrl, { headers });
    const data = await ar.json();
    if (!ar.ok) return { isError: true, text: `GitHub API HTTP ${ar.status}: ${JSON.stringify(data).slice(0, 300)}` };
    if (Array.isArray(data)) {
      const list = data.map((i) => `${i.type === "dir" ? "[DIR]" : "[FILE]"} ${i.path} (${i.size || 0}B)`).join("\n");
      return { isError: false, text: `Directory ${owner}/${repo}/${filePath}:\n${list}` };
    }
    if (data.content && data.encoding === "base64") {
      const decoded = Buffer.from(data.content, "base64").toString("utf8");
      return { isError: false, text: `File: ${owner}/${repo}/${filePath}\n\n${decoded.slice(0, 28000)}` };
    }
    return { isError: false, text: JSON.stringify(data, null, 2).slice(0, 20000) };
  } catch (e) {
    return { isError: true, text: `github_read failed: ${e?.message || e}` };
  }
}
