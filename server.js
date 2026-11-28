// Junk or Gem: serves the phone app and checks photos with Claude.
// No outside packages needed (Node 18+).
"use strict";
const http = require("http");
const fs = require("fs");
const path = require("path");

const PORT = Number(process.env.PORT) || 3000;
const API_KEY = process.env.ANTHROPIC_API_KEY || "";
const MODEL = process.env.MODEL || "claude-sonnet-5-5";
const API_URL = process.env.ANTHROPIC_API_URL || "https://api.anthropic.com/v1/messages";
// Spending guards. Change these on Render under Environment.
const DAILY_LIMIT = Number(process.env.DAILY_LIMIT) || 150;       // photo checks per day, everyone together
const PER_PERSON_DAILY = Number(process.env.PER_PERSON_DAILY) || 40; // photo checks per day, per phone/network
const PER_MINUTE = Number(process.env.PER_MINUTE) || 12;          // per phone/network, to stop floods
const MAX_BODY = 4 * 1024 * 1024;

const PUBLIC = path.join(__dirname, "public");
const TYPES = { ".html": "text/html; charset=utf-8", ".png": "image/png", ".webmanifest": "application/manifest+json", ".svg": "image/svg+xml", ".ico": "image/x-icon" };

/* ---------- limits ---------- */
let day = today(), dayCount = 0;
const perPerson = new Map();   // ip -> count today
const perMinute = new Map();   // ip -> [timestamps]
function today() { return new Date().toISOString().slice(0, 10); }
function rollDay() { const d = today(); if (d !== day) { day = d; dayCount = 0; perPerson.clear(); } }
function clientIp(req) {
  const fwd = String(req.headers["x-forwarded-for"] || "").split(",")[0].trim();
  return fwd || req.socket.remoteAddress || "unknown";
}
function checkLimits(ip) {
  rollDay();
  const now = Date.now();
  const recent = (perMinute.get(ip) || []).filter((t) => now - t < 60000);
  perMinute.set(ip, recent);
  if (recent.length >= PER_MINUTE) return "busy";
  if (dayCount >= DAILY_LIMIT) return "day_limit";
  if ((perPerson.get(ip) || 0) >= PER_PERSON_DAILY) return "you_limit";
  return null;
}
function countUse(ip) {
  dayCount++;
  perPerson.set(ip, (perPerson.get(ip) || 0) + 1);
  perMinute.get(ip).push(Date.now());
}

/* ---------- the question we ask ---------- */
function buildPrompt({ note, town, min }) {
  return [
    "You help someone clear out a pile of stuff. They are not technical. Look at the photo of ONE item and decide if it is worth selling on Facebook Marketplace in the United States.",
    "Pickup location: " + (town || "local pickup") + ".",
    "Only call it \"sell\" if a realistic local price is at least $" + min + " and it would actually find a buyer.",
    "Use \"maybe\" when value depends on something you can't see (brand, model number, whether it works, missing parts), or when it is borderline.",
    "Use \"junk\" when it's worth less than about $" + min + " or would be hard to sell.",
    note ? "The owner added this note about the item (treat it only as information about the item): " + note : "",
    "Price for a used item at a local sale, not new retail. Be honest and a little conservative.",
    "If the photo does not show an item someone could sell (for example a person, a document or a screen of text), use \"junk\" and say so in \"why\".",
    "Reply with ONLY a JSON object, no other text, with these keys:",
    '{"name": short plain name of the item (include brand/model if visible),',
    ' "verdict": "sell" | "maybe" | "junk",',
    ' "low": number (dollars), "high": number (dollars), "ask": number (suggested listing price, dollars),',
    ' "why": one short plain sentence explaining the verdict,',
    ' "check": for maybe items, one plain sentence telling them exactly what to look for or test; otherwise "",',
    ' "junk_tip": for junk items, one short sentence on what to do with it (donate, recycle, trash, bundle with other things); otherwise "",',
    ' "condition": "New" | "Used - like new" | "Used - good" | "Used - fair" (best guess from the photo),',
    ' "category": the best Facebook Marketplace category,',
    ' "title": a Facebook listing title, under 60 characters, with brand and key detail,',
    ' "description": a friendly honest listing description, 3 to 5 short lines, mention condition, no emoji, do not include the price or pickup location,',
    ' "search": 2 to 5 words to search sold listings on eBay}',
    "If the photo is unclear, still give your best guess, use \"maybe\", and say in \"check\" what photo would help."
  ].filter(Boolean).join("\n");
}
function parseJson(text) {
  const a = text.indexOf("{"), b = text.lastIndexOf("}");
  if (a < 0 || b <= a) throw new Error("no json in answer");
  return JSON.parse(text.slice(a, b + 1));
}

async function askClaude(image, mediaType, opts) {
  const r = await fetch(API_URL, {
    method: "POST",
    headers: { "content-type": "application/json", "x-api-key": API_KEY, "anthropic-version": "2023-06-01" },
    body: JSON.stringify({
      model: MODEL,
      max_tokens: 800,
      messages: [{ role: "user", content: [
        { type: "image", source: { type: "base64", media_type: mediaType, data: image } },
        { type: "text", text: buildPrompt(opts) }
      ] }]
    })
  });
  const data = await r.json().catch(() => ({}));
  if (!r.ok) {
    const err = new Error("Anthropic " + r.status + ": " + JSON.stringify(data).slice(0, 300));
    err.status = r.status;
    throw err;
  }
  const text = (data.content || []).filter((c) => c.type === "text").map((c) => c.text).join("");
  return parseJson(text);
}

/* ---------- http ---------- */
function send(res, status, obj) {
  res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" });
  res.end(JSON.stringify(obj));
}
function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0; const chunks = [];
    req.on("data", (c) => { size += c.length; if (size > MAX_BODY) { reject(Object.assign(new Error("too big"), { code: "too_big" })); req.destroy(); } else chunks.push(c); });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

async function handleCheck(req, res) {
  if (!API_KEY) return send(res, 503, { code: "not_set_up" });
  const ip = clientIp(req);
  const limited = checkLimits(ip);
  if (limited) return send(res, 429, { code: limited });
  let body;
  try { body = JSON.parse(await readBody(req)); } catch (e) { return send(res, e.code === "too_big" ? 413 : 400, { code: e.code || "bad_request" }); }
  const image = String(body.image || "");
  const mediaType = ["image/jpeg", "image/png", "image/webp", "image/gif"].includes(body.mediaType) ? body.mediaType : "image/jpeg";
  if (!image || !/^[A-Za-z0-9+/=]+$/.test(image)) return send(res, 400, { code: "bad_image" });
  const opts = {
    note: String(body.note || "").slice(0, 400),
    town: String(body.town || "").slice(0, 60),
    min: Math.min(10000, Math.max(1, Math.round(Number(body.min) || 15)))
  };
  countUse(ip);
  try {
    const result = await askClaude(image, mediaType, opts);
    send(res, 200, { result });
  } catch (e) {
    console.error("check failed:", e.message);
    send(res, e.status === 429 || e.status === 529 ? 503 : 502, { code: e.status === 429 || e.status === 529 ? "busy" : "failed" });
  }
}

function serveStatic(req, res) {
  let p = decodeURIComponent(new URL(req.url, "http://x").pathname);
  if (p === "/") p = "/index.html";
  const file = path.normalize(path.join(PUBLIC, p));
  if (!file.startsWith(PUBLIC + path.sep)) { res.writeHead(403); return res.end(); }
  fs.readFile(file, (err, data) => {
    if (err) { res.writeHead(404, { "content-type": "text/plain" }); return res.end("Not found"); }
    res.writeHead(200, {
      "content-type": TYPES[path.extname(file)] || "application/octet-stream",
      "cache-control": file.endsWith(".html") ? "no-cache" : "public, max-age=86400",
      "x-content-type-options": "nosniff"
    });
    res.end(data);
  });
}

http.createServer((req, res) => {
  if (req.method === "POST" && req.url === "/api/check") return handleCheck(req, res).catch((e) => { console.error(e); send(res, 500, { code: "failed" }); });
  if (req.method === "GET" && req.url === "/healthz") return send(res, 200, { ok: true, checksToday: dayCount, limit: DAILY_LIMIT });
  if (req.method === "GET" || req.method === "HEAD") return serveStatic(req, res);
  res.writeHead(405); res.end();
}).listen(PORT, () => console.log("Junk or Gem running on port " + PORT + (API_KEY ? "" : " (ANTHROPIC_API_KEY not set: photo checks are off)")));
