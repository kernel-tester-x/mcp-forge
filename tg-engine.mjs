/**
 * tg-engine.mjs — Full Telegram MTProto (GramJS) + Web Preview (t.me/s/) + Bot API Engine
 * Supports:
 * - Inspecting public channels/groups (even when banned, via web preview fallback)
 * - Peeking private invite links (t.me/+...) without joining via CheckChatInvite
 * - Full history pagination, keyword search, comment threads, link extraction
 * - Downloading media (photos -> native MCP image, videos -> /tmp cache for inspect_video_frames)
 * - Sending & forwarding messages (when explicitly requested)
 * - 1-click mobile web setup (/tg-setup) + chat-based auth (tg_auth_start / tg_auth_verify)
 */
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const TG_CREDS_PATH = path.join(os.tmpdir(), "mcp-forge-tg-creds.json");

let gramjsLoaded = false;
let TelegramClient = null;
let Api = null;
let StringSession = null;

function ensureGramJS() {
  if (gramjsLoaded) return true;
  try {
    const tg = require("telegram");
    const sessions = require("telegram/sessions");
    TelegramClient = tg.TelegramClient;
    Api = tg.Api;
    StringSession = sessions.StringSession;
    gramjsLoaded = true;
    return true;
  } catch {
    return false;
  }
}

function loadStoredCreds() {
  let fileCreds = {};
  try {
    if (fs.existsSync(TG_CREDS_PATH)) {
      fileCreds = JSON.parse(fs.readFileSync(TG_CREDS_PATH, "utf8"));
    }
  } catch {}
  return {
    apiId: Number(process.env.TELEGRAM_API_ID || fileCreds.apiId || 0),
    apiHash: String(process.env.TELEGRAM_API_HASH || fileCreds.apiHash || "").trim(),
    session: String(process.env.TELEGRAM_SESSION || fileCreds.session || "").trim(),
    botKey: String(process.env.TELEGRAM_BOT_TOKEN || process.env.TG_BOT_KEY || fileCreds.botKey || "").trim(),
  };
}

function saveStoredCreds(partial) {
  const cur = loadStoredCreds();
  const next = { ...cur, ...partial };
  fs.writeFileSync(TG_CREDS_PATH, JSON.stringify(next, null, 2), "utf8");
  return next;
}

let activeClient = null;
let pendingAuth = null;

async function getMtprotoClient() {
  const creds = loadStoredCreds();
  if (!creds.apiId || !creds.apiHash || !creds.session) return null;
  if (!ensureGramJS()) return null;
  if (activeClient && activeClient.connected) return activeClient;
  try {
    const client = new TelegramClient(new StringSession(creds.session), creds.apiId, creds.apiHash, {
      connectionRetries: 3,
      useWSS: false,
    });
    await client.connect();
    const ok = await client.checkAuthorization();
    if (!ok) return null;
    activeClient = client;
    return activeClient;
  } catch {
    activeClient = null;
    return null;
  }
}

export function getTelegramStatus() {
  const c = loadStoredCreds();
  return {
    gramjsInstalled: ensureGramJS(),
    hasApiKeys: Boolean(c.apiId && c.apiHash),
    hasSession: Boolean(c.session),
    mtprotoConnected: Boolean(activeClient && activeClient.connected),
    hasBotKey: Boolean(c.botKey),
  };
}

export async function startTelegramAuth({ api_id, api_hash, phone_number }) {
  if (!ensureGramJS()) {
    return { ok: false, error: "GramJS ('telegram') package not installed on server yet." };
  }
  const apiId = Number(api_id || loadStoredCreds().apiId || 0);
  const apiHash = String(api_hash || loadStoredCreds().apiHash || "").trim();
  const phone = String(phone_number || "").trim();
  if (!apiId || !apiHash) return { ok: false, error: "api_id and api_hash are required (get from https://my.telegram.org/apps)." };
  if (!phone) return { ok: false, error: "phone_number is required (with country code, e.g. +91...)." };

  try {
    const client = new TelegramClient(new StringSession(""), apiId, apiHash, { connectionRetries: 3 });
    await client.connect();
    const sent = await client.sendCode({ apiId, apiHash }, phone);
    pendingAuth = {
      client,
      apiId,
      apiHash,
      phone,
      phoneCodeHash: sent.phoneCodeHash,
      createdAt: Date.now(),
    };
    saveStoredCreds({ apiId, apiHash });
    return {
      ok: true,
      message: `OTP sent to Telegram app / SMS for ${phone}. Now call tg_auth_verify (or submit on /tg-setup) with the code.`,
    };
  } catch (e) {
    return { ok: false, error: `Failed to send code: ${e?.message || e}` };
  }
}

export async function verifyTelegramAuth({ code, password }) {
  if (!pendingAuth) {
    return { ok: false, error: "No pending Telegram login found. Start auth first." };
  }
  const { client, apiId, apiHash, phone, phoneCodeHash } = pendingAuth;
  const cleanCode = String(code || "").trim();
  const pwd = String(password || "").trim();

  try {
    try {
      await client.invoke(
        new Api.auth.SignIn({
          phoneNumber: phone,
          phoneCodeHash,
          phoneCode: cleanCode,
        })
      );
    } catch (err) {
      if (String(err?.errorMessage || err?.message || "").includes("SESSION_PASSWORD_NEEDED")) {
        if (!pwd) {
          return {
            ok: false,
            needs_password: true,
            error: "2FA password is enabled on your Telegram account. Re-submit with your 2FA password.",
          };
        }
        await client.signInWithPassword(
          { apiId, apiHash },
          {
            password: async () => pwd,
            onError: (e) => {
              throw e;
            },
          }
        );
      } else {
        throw err;
      }
    }

    const sessionStr = client.session.save();
    saveStoredCreds({ apiId, apiHash, session: sessionStr });
    activeClient = client;
    pendingAuth = null;
    return {
      ok: true,
      session: sessionStr,
      message:
        "Telegram MTProto connected! Save TELEGRAM_API_ID, TELEGRAM_API_HASH, and TELEGRAM_SESSION in Render Environment Variables so it stays logged in after restarts.",
    };
  } catch (e) {
    return { ok: false, error: `Verification failed: ${e?.message || e}` };
  }
}

function extractUrlsFromText(text) {
  const matches = String(text || "").match(/https?:\/\/[^\s<>)\]"']+|(?:t\.me|telegram\.me)\/[A-Za-z0-9_+/=-]+/gi) || [];
  return [...new Set(matches.map((u) => (u.startsWith("http") ? u : `https://${u}`)))];
}

export async function scrapePublicTelegramWeb(slug, limit = 25, before = null) {
  const beforeParam = before ? `?before=${encodeURIComponent(before)}` : "";
  const url = `https://t.me/s/${slug}${beforeParam}`;
  const resp = await fetch(url, {
    headers: {
      "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36",
      "Accept-Language": "en-US,en;q=0.9",
    },
    redirect: "follow",
  });
  if (!resp.ok) throw new Error(`Telegram web preview returned HTTP ${resp.status} for ${url}`);
  const html = await resp.text();
  const blocks = html.split('<div class="tgme_widget_message_wrap');
  const messages = [];
  const allLinks = new Set();

  for (let i = 1; i < blocks.length; i++) {
    const b = blocks[i];
    const postMatch = b.match(/data-post="([^"]+)"/);
    const timeMatch = b.match(/datetime="([^"]+)"/);
    const authorMatch = b.match(/class="tgme_widget_message_owner_name"[^>]*>([\s\S]*?)<\/a>/i);
    const textMatch = b.match(/class="tgme_widget_message_text[^"]*"[^>]*>([\s\S]*?)<\/div>/i);
    const viewsMatch = b.match(/class="tgme_widget_message_views"[^>]*>([^<]+)</i);
    const hrefMatches = [...b.matchAll(/href="(https?:\/\/[^"]+)"/gi)].map((m) => m[1]);
    const text = textMatch
      ? textMatch[1]
          .replace(/<br\s*\/?>/gi, "\n")
          .replace(/<[^>]+>/g, "")
          .replace(/&amp;/g, "&")
          .replace(/&lt;/g, "<")
          .replace(/&gt;/g, ">")
          .replace(/&quot;/g, '"')
          .replace(/&#39;/g, "'")
          .trim()
      : "";
    const msgLinks = [...new Set([...extractUrlsFromText(text), ...hrefMatches.filter((h) => !h.includes("t.me/s/"))])];
    msgLinks.forEach((l) => allLinks.add(l));
    const author = authorMatch ? authorMatch[1].replace(/<[^>]+>/g, "").trim() : slug;
    if (text || postMatch) {
      const idNum = postMatch ? Number(postMatch[1].split("/")[1]) || null : null;
      messages.push({
        id: idNum,
        post: postMatch ? postMatch[1] : "",
        author,
        date: timeMatch ? timeMatch[1] : "",
        views: viewsMatch ? viewsMatch[1].trim() : "",
        text: text || "[media/non-text post]",
        links: msgLinks,
      });
    }
  }
  const sliced = messages.slice(-limit);
  return {
    mode: "public_web_preview",
    channel: slug,
    url,
    returned: sliced.length,
    messages: sliced,
    all_links: [...allLinks],
  };
}

function parseTelegramTarget(raw) {
  const s = String(raw || "").trim();
  const inviteMatch = s.match(/(?:t\.me|telegram\.me)\/(?:\+|joinchat\/)([A-Za-z0-9_-]+)/i);
  if (inviteMatch) return { kind: "invite", hash: inviteMatch[1], raw: s };

  const postMatch = s.match(/(?:t\.me|telegram\.me)\/(?:s\/)?([A-Za-z0-9_]{3,})\/(\d+)/i);
  if (postMatch) return { kind: "post", slug: postMatch[1], msgId: Number(postMatch[2]), raw: s };

  const pubMatch = s.match(/(?:(?:t\.me|telegram\.me)\/(?:s\/)?|@)([A-Za-z0-9_]{3,})/i);
  if (pubMatch) return { kind: "public", slug: pubMatch[1], raw: s };

  if (/^-?\d+$/.test(s)) return { kind: "id", id: s, raw: s };
  return { kind: "public", slug: s.replace(/[^A-Za-z0-9_]/g, ""), raw: s };
}

function formatMtprotoMsg(m) {
  const text = m.message || "";
  const entityUrls = [];
  for (const ent of m.entities || []) {
    if (ent.url) entityUrls.push(ent.url);
  }
  const links = [...new Set([...extractUrlsFromText(text), ...entityUrls])];
  return {
    id: m.id,
    date: m.date ? new Date(m.date * 1000).toISOString() : "",
    sender_id: m.fromId?.userId ? String(m.fromId.userId) : m.peerId?.channelId ? String(m.peerId.channelId) : "",
    views: m.views || 0,
    replies: m.replies?.replies || 0,
    has_media: Boolean(m.media),
    media_type: m.media?.className || "",
    text: text || (m.media ? `[${m.media.className}]` : ""),
    links,
  };
}

export async function tgInspect(args = {}) {
  const target = parseTelegramTarget(args.target || args.channel || args.url || "");
  const limit = Math.min(100, Math.max(1, Number(args.limit) || 25));
  const client = await getMtprotoClient();

  if (target.kind === "invite") {
    if (!client) {
      return {
        isError: true,
        text: "Private invite link detected. Connect Telegram MTProto once at /tg-setup (or tg_auth_start) so I can peek private invite chats without joining.",
      };
    }
    try {
      const res = await client.invoke(new Api.messages.CheckChatInvite({ hash: target.hash }));
      const cls = res.className;
      if (cls === "ChatInvitePeek" || cls === "ChatInviteAlready") {
        const chat = res.chat;
        const msgs = await client.getMessages(chat, { limit });
        const formatted = msgs.map(formatMtprotoMsg);
        const allLinks = [...new Set(formatted.flatMap((m) => m.links))];
        return {
          isError: false,
          data: {
            mode: cls === "ChatInvitePeek" ? "mtproto_invite_peek_no_join" : "mtproto_already_joined",
            title: chat.title || chat.username || "",
            id: String(chat.id || ""),
            peek_expires: res.expires ? new Date(res.expires * 1000).toISOString() : null,
            returned: formatted.length,
            messages: formatted,
            all_links: allLinks,
          },
        };
      }
      return {
        isError: false,
        data: {
          mode: "mtproto_invite_metadata_only",
          note: "Telegram did not return a ChatInvitePeek preview for this private link (group disables non-member preview or requires approval).",
          title: res.title || "",
          about: res.about || "",
          participants_count: res.participantsCount || 0,
          channel: Boolean(res.channel),
          megagroup: Boolean(res.megagroup),
          request_needed: Boolean(res.requestNeeded),
        },
      };
    } catch (e) {
      return { isError: true, text: `MTProto CheckChatInvite failed: ${e?.message || e}` };
    }
  }

  if (client && (target.slug || target.id)) {
    try {
      const entity = await client.getEntity(target.slug || Number(target.id));
      let msgs;
      if (target.kind === "post" && target.msgId) {
        msgs = await client.getMessages(entity, { ids: [target.msgId] });
      } else {
        msgs = await client.getMessages(entity, { limit });
      }
      const formatted = msgs.filter(Boolean).map(formatMtprotoMsg);
      const allLinks = [...new Set(formatted.flatMap((m) => m.links))];
      return {
        isError: false,
        data: {
          mode: "mtproto_direct",
          title: entity.title || entity.username || target.slug,
          username: entity.username || "",
          id: String(entity.id || ""),
          returned: formatted.length,
          messages: formatted,
          all_links: allLinks,
        },
      };
    } catch (mtErr) {
      if (target.slug) {
        try {
          const web = await scrapePublicTelegramWeb(target.slug, limit, args.before || null);
          web.fallback_reason = `MTProto access blocked (${mtErr?.errorMessage || mtErr?.message || "restricted"}) -> used public web preview (works even when banned).`;
          return { isError: false, data: web };
        } catch (webErr) {
          return { isError: true, text: `MTProto failed (${mtErr?.message}) and web preview failed (${webErr?.message}).` };
        }
      }
      return { isError: true, text: `MTProto inspect failed: ${mtErr?.message || mtErr}` };
    }
  }

  if (target.slug) {
    try {
      const web = await scrapePublicTelegramWeb(target.slug, limit, args.before || null);
      return { isError: false, data: web };
    } catch (e) {
      return { isError: true, text: `Public Telegram preview failed: ${e?.message || e}` };
    }
  }

  return { isError: true, text: "Provide a valid Telegram link, @username, or invite link." };
}

export async function tgReadFull(args = {}) {
  const target = parseTelegramTarget(args.target || args.channel || "");
  const limit = Math.min(200, Math.max(1, Number(args.limit) || 60));
  const search = String(args.search || "").trim();
  const offsetId = Number(args.offset_id || 0);
  const replyTo = Number(args.replies_to_msg_id || 0);
  const client = await getMtprotoClient();

  if (client && (target.slug || target.id)) {
    try {
      const entity = await client.getEntity(target.slug || Number(target.id));
      const opts = { limit };
      if (search) opts.search = search;
      if (offsetId > 0) opts.offsetId = offsetId;
      if (replyTo > 0) opts.replyTo = replyTo;
      const msgs = await client.getMessages(entity, opts);
      const formatted = msgs.filter(Boolean).map(formatMtprotoMsg);
      const allLinks = [...new Set(formatted.flatMap((m) => m.links))];
      const oldestId = formatted.length ? formatted[formatted.length - 1].id : null;
      return {
        isError: false,
        data: {
          mode: "mtproto_full",
          title: entity.title || entity.username || target.slug,
          returned: formatted.length,
          next_offset_id: oldestId,
          search: search || null,
          messages: formatted,
          all_links: allLinks,
        },
      };
    } catch (e) {
      if (!target.slug) return { isError: true, text: `MTProto read failed: ${e?.message || e}` };
    }
  }

  if (target.slug) {
    const collected = [];
    let before = offsetId || null;
    for (let page = 0; page < 3 && collected.length < limit; page++) {
      try {
        const res = await scrapePublicTelegramWeb(target.slug, 50, before);
        if (!res.messages.length) break;
        collected.push(...res.messages);
        const minId = res.messages.map((m) => m.id).filter(Boolean).sort((a, b) => a - b)[0];
        if (!minId || minId === before) break;
        before = minId;
      } catch {
        break;
      }
    }
    const filtered = search
      ? collected.filter((m) => m.text.toLowerCase().includes(search.toLowerCase()))
      : collected;
    const sliced = filtered.slice(0, limit);
    return {
      isError: false,
      data: {
        mode: "public_web_paginated",
        channel: target.slug,
        returned: sliced.length,
        next_offset_id: before,
        messages: sliced,
        all_links: [...new Set(sliced.flatMap((m) => m.links || []))],
      },
    };
  }
  return { isError: true, text: "Connect Telegram MTProto at /tg-setup or pass a public channel username." };
}

export async function tgListDialogs(args = {}) {
  const client = await getMtprotoClient();
  if (!client) return { isError: true, text: "Telegram MTProto is not connected. Complete /tg-setup first." };
  const limit = Math.min(100, Math.max(1, Number(args.limit) || 30));
  try {
    const dialogs = await client.getDialogs({ limit });
    const items = dialogs.map((d) => ({
      id: String(d.id || ""),
      title: d.title || d.name || "",
      username: d.entity?.username || "",
      is_channel: Boolean(d.isChannel),
      is_group: Boolean(d.isGroup),
      unread_count: d.unreadCount || 0,
    }));
    return { isError: false, data: { count: items.length, dialogs: items } };
  } catch (e) {
    return { isError: true, text: `tg_list_dialogs failed: ${e?.message || e}` };
  }
}

export async function tgSendMessage(args = {}) {
  const client = await getMtprotoClient();
  if (!client) return { isError: true, text: "Telegram MTProto is not connected. Complete /tg-setup first." };
  const target = String(args.target || "").trim();
  if (!target) return { isError: true, text: "target chat/username/me is required." };

  try {
    if (args.action === "forward") {
      const fromChat = String(args.from_chat || "").trim();
      const msgIds = Array.isArray(args.msg_ids) ? args.msg_ids.map(Number) : [Number(args.msg_id)];
      if (!fromChat || !msgIds.length || !msgIds[0]) {
        return { isError: true, text: "from_chat and msg_id are required for forwarding." };
      }
      await client.forwardMessages(target, { messages: msgIds, fromPeer: fromChat });
      return { isError: false, data: { status: "forwarded", target, from_chat: fromChat, msg_ids: msgIds } };
    }
    const text = String(args.text || "").trim();
    if (!text) return { isError: true, text: "text is required to send a message." };
    const sent = await client.sendMessage(target, { message: text });
    return { isError: false, data: { status: "sent", target, message_id: sent.id } };
  } catch (e) {
    return { isError: true, text: `tg_send_message failed: ${e?.message || e}` };
  }
}

export async function tgDownloadMedia(args = {}) {
  const client = await getMtprotoClient();
  if (!client) return { isError: true, text: "Telegram MTProto is not connected. Complete /tg-setup first." };
  const target = parseTelegramTarget(args.target || "");
  const msgId = Number(args.msg_id || target.msgId || 0);
  if (!msgId) return { isError: true, text: "Provide a message link (t.me/channel/123) or target + msg_id." };

  try {
    const entity = await client.getEntity(target.slug || Number(target.id));
    const msgs = await client.getMessages(entity, { ids: [msgId] });
    const msg = msgs?.[0];
    if (!msg || !msg.media) return { isError: true, text: "No media found on that message." };

    const buf = await client.downloadMedia(msg, {});
    if (!buf || !buf.length) return { isError: true, text: "Downloaded empty media buffer." };
    const mediaClass = msg.media.className || "";
    const isPhoto = mediaClass.toLowerCase().includes("photo");
    const ext = isPhoto ? "jpg" : mediaClass.toLowerCase().includes("document") ? "bin" : "mp4";
    const filePath = path.join(os.tmpdir(), `tg_media_${Date.now()}.${ext}`);
    fs.writeFileSync(filePath, buf);

    return {
      isError: false,
      isPhoto,
      filePath,
      sizeBytes: buf.length,
      mediaClass,
      caption: msg.message || "",
      base64: isPhoto ? buf.toString("base64") : null,
    };
  } catch (e) {
    return { isError: true, text: `tg_download_media failed: ${e?.message || e}` };
  }
}

export function renderTgSetupHtml() {
  const st = getTelegramStatus();
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8"/>
<meta name="viewport" content="width=device-width,initial-scale=1"/>
<title>MCP Forge — Telegram MTProto Setup</title>
<style>
  body{margin:0;min-height:100vh;background:radial-gradient(circle at top,#1c2b4a,#0b0f19 70%);color:#eef2ff;font-family:-apple-system,BlinkMacSystemFont,Segoe UI,Roboto,sans-serif;display:flex;align-items:center;justify-content:center;padding:20px}
  .card{width:100%;max-width:440px;background:rgba(255,255,255,.07);backdrop-filter:blur(22px);border:1px solid rgba(255,255,255,.15);border-radius:24px;padding:24px;box-shadow:0 20px 60px rgba(0,0,0,.45)}
  h1{margin:0 0 6px;font-size:22px}
  p{margin:0 0 16px;color:#b8c4e0;font-size:13px;line-height:1.45}
  .badge{display:inline-block;padding:4px 10px;border-radius:99px;font-size:12px;font-weight:600;margin-bottom:14px;background:${st.mtprotoConnected ? "rgba(34,197,94,.2)" : "rgba(250,204,21,.18)"};color:${st.mtprotoConnected ? "#86efac" : "#fde047"}}
  label{display:block;font-size:12px;color:#cbd5f5;margin:10px 0 4px}
  input{width:100%;box-sizing:border-box;padding:12px;border-radius:12px;border:1px solid rgba(255,255,255,.18);background:rgba(0,0,0,.3);color:#fff;font-size:14px}
  button{width:100%;margin-top:14px;padding:13px;border:0;border-radius:14px;background:#60a5fa;color:#081226;font-weight:700;font-size:15px;cursor:pointer}
  button.sec{background:#34d399}
  pre{white-space:pre-wrap;word-break:break-all;background:rgba(0,0,0,.45);padding:12px;border-radius:12px;font-size:12px;color:#a7f3d0;margin-top:14px;display:none}
  .err{color:#fca5a5;font-size:13px;margin-top:10px}
</style>
</head>
<body>
<div class="card">
  <h1>Telegram MTProto Setup</h1>
  <div class="badge">${st.mtprotoConnected ? "Connected" : st.hasSession ? "Session Saved" : "Not Logged In Yet"}</div>
  <p>1. Get API ID &amp; Hash from <a href="https://my.telegram.org/apps" target="_blank" style="color:#93c5fd">my.telegram.org/apps</a><br/>2. Enter below &amp; verify OTP once. Copy the generated <b>TELEGRAM_SESSION</b> into Render Env Vars to make it permanent.</p>
  <label>API ID</label><input id="apiId" placeholder="12345678"/>
  <label>API Hash</label><input id="apiHash" placeholder="abcdef0123456789..."/>
  <label>Phone Number (with country code)</label><input id="phone" placeholder="+919876543210"/>
  <button onclick="sendOtp()">1. Send Telegram OTP</button>

  <div id="step2" style="display:none;margin-top:16px;border-top:1px solid rgba(255,255,255,.12);padding-top:12px">
    <label>OTP Code from Telegram</label><input id="code" placeholder="12345"/>
    <label>2FA Password (only if enabled)</label><input id="pwd" type="password" placeholder="Optional"/>
    <button class="sec" onclick="verifyOtp()">2. Connect &amp; Generate Session</button>
  </div>
  <div id="msg" class="err"></div>
  <pre id="out"></pre>
</div>
<script>
async function sendOtp(){
  const msg=document.getElementById('msg'); msg.textContent='Sending OTP...';
  const r=await fetch('/tg-setup/start',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({api_id:apiId.value,api_hash:apiHash.value,phone_number:phone.value})});
  const d=await r.json();
  if(d.ok){msg.style.color='#86efac';msg.textContent=d.message;document.getElementById('step2').style.display='block';}
  else{msg.style.color='#fca5a5';msg.textContent=d.error||'Failed';}
}
async function verifyOtp(){
  const msg=document.getElementById('msg'); msg.textContent='Verifying...';
  const r=await fetch('/tg-setup/verify',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({code:code.value,password:pwd.value})});
  const d=await r.json();
  if(d.ok){
    msg.style.color='#86efac'; msg.textContent='Connected! Copy TELEGRAM_SESSION below into Render Environment Variables:';
    const out=document.getElementById('out'); out.style.display='block'; out.textContent=d.session;
  } else {msg.style.color='#fca5a5';msg.textContent=d.error||'Failed';}
}
</script>
</body>
</html>`;
}
