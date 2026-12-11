"use strict";
/* Megamp warranty claims backend.
   Node.js + built-in SQLite (node:sqlite). Tables: users, batteries, claims, claim_history (see proposal.pdf).
   Run:  node server.js        Reset data:  node server.js --reset */
const http = require("http");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
let DatabaseSync;
try { ({ DatabaseSync } = require("node:sqlite")); }          // built into Node 22.13+ (no npm install needed)
catch { console.error("This app needs Node.js 22.13 or newer (it uses the built-in SQLite). Your version: " + process.version + "\nDownload the LTS version from https://nodejs.org"); process.exit(1); }

// ---------- config (.env is optional) ----------
try {
  for (const line of fs.readFileSync(path.join(__dirname, ".env"), "utf8").split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Z_]+)\s*=\s*(.*?)\s*$/);
    if (m && m[2] && !process.env[m[1]]) process.env[m[1]] = m[2];
  }
} catch {}
const PORT = process.env.PORT || 3000;
const KEY = process.env.ANTHROPIC_API_KEY || "";
const MODEL = process.env.ANTHROPIC_MODEL || "claude-sonnet-4-6";
const GKEY = process.env.GEMINI_API_KEY || "";                       // free key from https://aistudio.google.com
const GMODEL = process.env.GEMINI_MODEL || "gemini-flash-latest";    // change if Google renames models
const GBASE = process.env.GEMINI_BASE || "https://generativelanguage.googleapis.com/v1beta";
// Provider: Claude if its key is set, else Gemini if its key is set, else offline rules (AI_PROVIDER can force one)
const PROVIDER = (process.env.AI_PROVIDER === "gemini" && GKEY) ? "gemini" : KEY ? "claude" : GKEY ? "gemini" : "";
const DB_FILE = path.join(__dirname, "data", "megamp.db");
const STATUSES = ["New", "Inspection", "Approved", "Rejected"];
const NEXT = { New: ["Inspection"], Inspection: ["Approved", "Rejected"], Approved: [], Rejected: [] };
const WARRANTY_MONTHS = 36;
const STALE_DAYS = 7;
const todayISO = () => new Date().toISOString().slice(0, 10);

// ---------- database ----------
if (process.argv.includes("--reset")) { for (const f of [DB_FILE, DB_FILE + "-wal", DB_FILE + "-shm"]) try { fs.unlinkSync(f); } catch {} }
const db = new DatabaseSync(DB_FILE);
db.exec("PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;");
const tx = (fn) => {                                   // simple transaction helper
  db.exec("BEGIN");
  try { const r = fn(); db.exec("COMMIT"); return r; } catch (e) { db.exec("ROLLBACK"); throw e; }
};
db.exec(`
CREATE TABLE IF NOT EXISTS users (
  id INTEGER PRIMARY KEY, username TEXT UNIQUE NOT NULL, name TEXT NOT NULL, email TEXT,
  role TEXT NOT NULL CHECK (role IN ('viewer','staff','approver','admin')),
  password_hash TEXT NOT NULL, active INTEGER NOT NULL DEFAULT 1, last_login TEXT);
CREATE TABLE IF NOT EXISTS batteries (
  id INTEGER PRIMARY KEY, serial TEXT UNIQUE NOT NULL, model TEXT NOT NULL,
  manufactured_on TEXT, warranty_ends_on TEXT);
CREATE TABLE IF NOT EXISTS claims (
  id INTEGER PRIMARY KEY, claim_no TEXT UNIQUE NOT NULL,
  battery_id INTEGER NOT NULL REFERENCES batteries(id),
  city TEXT NOT NULL, claim_date TEXT NOT NULL, description TEXT DEFAULT '',
  status TEXT NOT NULL DEFAULT 'New' CHECK (status IN ('New','Inspection','Approved','Rejected')),
  created_by INTEGER REFERENCES users(id), created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS claim_history (
  id INTEGER PRIMARY KEY, claim_id INTEGER NOT NULL REFERENCES claims(id),
  from_status TEXT, to_status TEXT NOT NULL, changed_by INTEGER REFERENCES users(id),
  note TEXT DEFAULT '', changed_at TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS idx_claims_status ON claims(status);
CREATE INDEX IF NOT EXISTS idx_claims_city ON claims(city);
CREATE INDEX IF NOT EXISTS idx_claims_date ON claims(claim_date);
`);

const hash = (pw) => { const salt = crypto.randomBytes(16).toString("hex"); return salt + ":" + crypto.scryptSync(pw, salt, 32).toString("hex"); };
const verify = (pw, stored) => {
  const [salt, h] = stored.split(":");
  const a = Buffer.from(h, "hex"), b = crypto.scryptSync(pw, salt, 32);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
};
function parseSerial(serial) {                       // MB12-YYMMDD-NNNN -> manufacture date + warranty end
  const m = /^MB\d{2}-(\d{2})(\d{2})(\d{2})-\d{4}$/.exec(serial);
  if (!m) return null;
  const made = new Date(Date.UTC(2000 + +m[1], +m[2] - 1, +m[3]));
  if (made.getUTCMonth() !== +m[2] - 1) return null;
  const ends = new Date(made); ends.setUTCMonth(ends.getUTCMonth() + WARRANTY_MONTHS);
  return { made: made.toISOString().slice(0, 10), ends: ends.toISOString().slice(0, 10) };
}

// seed on first run
if (db.prepare("SELECT COUNT(*) n FROM users").get().n === 0) {
  const addUser = db.prepare("INSERT INTO users(username,name,email,role,password_hash) VALUES (?,?,?,?,?)");
  [["viewer", "Vera Viewer", "viewer", "viewer123"], ["staff", "Sam Staff", "staff", "staff123"],
   ["approver", "Anita Approver", "approver", "approver123"], ["admin", "Adi Admin", "admin", "admin123"]]
    .forEach(([u, n, r, p]) => addUser.run(u, n, u + "@megamp.example", r, hash(p)));
  const seed = JSON.parse(fs.readFileSync(path.join(__dirname, "data", "seed.json"), "utf8"));
  const addBat = db.prepare("INSERT INTO batteries(serial,model,manufactured_on,warranty_ends_on) VALUES (?,?,?,?)");
  const addClaim = db.prepare("INSERT INTO claims(claim_no,battery_id,city,claim_date,description,status,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?)");
  const addHist = db.prepare("INSERT INTO claim_history(claim_id,from_status,to_status,note,changed_at) VALUES (?,?,?,?,?)");
  tx(() => {
    for (const c of seed) {
      const w = parseSerial(c.serial) || {};
      const b = addBat.run(c.serial, c.model, w.made, w.ends).lastInsertRowid;
      const at = c.date + "T09:00:00.000Z";
      const id = addClaim.run(c.claimNo, b, c.city, c.date, c.description, c.status, at, at).lastInsertRowid;
      addHist.run(id, null, "New", "Claim raised", at);
    }
  });
  console.log("Database created and seeded with 15 claims.");
}

const CLAIM_SQL = `SELECT c.claim_no AS claimNo, b.serial, b.model, c.city, c.claim_date AS date, c.status,
  c.description, b.manufactured_on AS madeOn, b.warranty_ends_on AS warrantyEnds
  FROM claims c JOIN batteries b ON b.id = c.battery_id`;
const historyOf = (claimNo) => db.prepare(`SELECT h.from_status AS "from", h.to_status AS "to", COALESCE(u.name,'System') AS by, h.note, h.changed_at AS at
  FROM claim_history h JOIN claims c ON c.id = h.claim_id LEFT JOIN users u ON u.id = h.changed_by
  WHERE c.claim_no = ? ORDER BY h.id`).all(claimNo);
const getClaim = (no) => { const c = db.prepare(CLAIM_SQL + " WHERE c.claim_no = ?").get(no); return c && { ...c, history: historyOf(no) }; };

// ---------- helpers ----------
const sessions = new Map();
const send = (res, code, obj, type = "application/json") => {
  res.writeHead(code, { "content-type": type, "cache-control": "no-store" });
  res.end(type === "application/json" ? JSON.stringify(obj) : obj);
};
const readBody = (req) => new Promise((ok) => {
  let b = ""; req.on("data", (d) => { b += d; if (b.length > 1e6) req.destroy(); });
  req.on("end", () => { try { ok(JSON.parse(b || "{}")); } catch { ok({}); } });
});
const authUser = (req) => sessions.get((req.headers.authorization || "").replace("Bearer ", ""));
const ROLES_INSPECT = ["staff", "approver", "admin"], ROLES_DECIDE = ["approver", "admin"];

async function claude(system, user) {
  const r = await fetch("https://api.anthropic.com/v1/messages", {
    method: "POST",
    headers: { "content-type": "application/json", "x-api-key": KEY, "anthropic-version": "2023-06-01" },
    body: JSON.stringify({ model: MODEL, max_tokens: 700, system, messages: [{ role: "user", content: user }] })
  });
  if (!r.ok) throw new Error("Claude API error " + r.status);
  return (await r.json()).content.filter((b) => b.type === "text").map((b) => b.text).join("");
}
async function gemini(system, user) {
  const r = await fetch(`${GBASE}/models/${GMODEL}:generateContent`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-goog-api-key": GKEY },
    body: JSON.stringify({ systemInstruction: { parts: [{ text: system }] }, contents: [{ role: "user", parts: [{ text: user }] }], generationConfig: { maxOutputTokens: 1500 } })
  });
  if (!r.ok) throw new Error("Gemini API error " + r.status);
  const d = await r.json();
  return ((d.candidates && d.candidates[0] && d.candidates[0].content.parts) || []).map((x) => x.text || "").join("");
}
const llm = (system, user) => (PROVIDER === "gemini" ? gemini(system, user) : claude(system, user));
const cities = () => db.prepare("SELECT DISTINCT city FROM claims ORDER BY city").all().map((r) => r.city);
const models = () => db.prepare("SELECT DISTINCT model FROM batteries ORDER BY model").all().map((r) => r.model);

// ---------- routes ----------
const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, "http://x");
  const p = url.pathname;
  try {
    if (req.method === "GET" && (p === "/" || p === "/index.html"))
      return send(res, 200, fs.readFileSync(path.join(__dirname, "..", "index.html"), "utf8"), "text/html; charset=utf-8");
    if (p === "/api/health") return send(res, 200, { ok: true, ai: PROVIDER, db: "sqlite" });

    if (p === "/api/login" && req.method === "POST") {
      const { username, password } = await readBody(req);
      const u = db.prepare("SELECT * FROM users WHERE username = ? AND active = 1").get(String(username || ""));
      if (!u || !verify(String(password || ""), u.password_hash)) return send(res, 401, { error: "Wrong username or password" });
      db.prepare("UPDATE users SET last_login = ? WHERE id = ?").run(new Date().toISOString(), u.id);
      const token = crypto.randomBytes(24).toString("hex");
      sessions.set(token, { id: u.id, username: u.username, role: u.role, name: u.name });
      return send(res, 200, { token, role: u.role, name: u.name });
    }
    const user = authUser(req);
    if (!user) return send(res, 401, { error: "Please log in" });

    if (p === "/api/claims" && req.method === "GET") {
      const q = (url.searchParams.get("q") || "").toLowerCase(), st = url.searchParams.get("status");
      const rows = db.prepare(CLAIM_SQL + " ORDER BY c.claim_date DESC, c.claim_no DESC").all()
        .filter((c) => (!st || c.status === st) && (!q || c.claimNo.toLowerCase().includes(q) || c.serial.toLowerCase().includes(q)));
      return send(res, 200, { claims: rows });
    }
    if (p === "/api/claims/summary") {
      const s = { total: db.prepare("SELECT COUNT(*) n FROM claims").get().n };
      for (const r of db.prepare("SELECT status, COUNT(*) n FROM claims GROUP BY status").all()) s[r.status] = r.n;
      STATUSES.forEach((x) => (s[x] = s[x] || 0));
      return send(res, 200, s);
    }
    if (p === "/api/claims" && req.method === "POST") {
      if (!ROLES_INSPECT.includes(user.role)) return send(res, 403, { error: `Role "${user.role}" cannot create claims` });
      const b = await readBody(req);
      const serial = String(b.serial || "").trim().toUpperCase(), model = String(b.model || "").trim();
      const city = String(b.city || "").trim(), description = String(b.description || "").trim().slice(0, 300);
      const w = parseSerial(serial);
      if (!w) return send(res, 400, { error: "Serial must look like MB12-240518-0042" });
      if (!model || !city) return send(res, 400, { error: "Model and city are required" });
      if (db.prepare("SELECT 1 FROM claims c JOIN batteries b ON b.id=c.battery_id WHERE b.serial=? AND c.status IN ('New','Inspection')").get(serial))
        return send(res, 409, { error: "An open claim already exists for this serial" });
      const now = new Date().toISOString();
      const no = tx(() => {
        let bat = db.prepare("SELECT id FROM batteries WHERE serial = ?").get(serial);
        if (!bat) bat = { id: db.prepare("INSERT INTO batteries(serial,model,manufactured_on,warranty_ends_on) VALUES (?,?,?,?)").run(serial, model, w.made, w.ends).lastInsertRowid };
        const n = db.prepare("SELECT COALESCE(MAX(CAST(SUBSTR(claim_no,4) AS INTEGER)),1000)+1 n FROM claims").get().n;
        const claimNo = "WC-" + n;
        const id = db.prepare("INSERT INTO claims(claim_no,battery_id,city,claim_date,description,status,created_by,created_at,updated_at) VALUES (?,?,?,?,?,'New',?,?,?)")
          .run(claimNo, bat.id, city, todayISO(), description, user.id, now, now).lastInsertRowid;
        db.prepare("INSERT INTO claim_history(claim_id,from_status,to_status,changed_by,note,changed_at) VALUES (?,NULL,'New',?,?,?)").run(id, user.id, "Claim raised", now);
        return claimNo;
      });
      return send(res, 201, { claim: getClaim(no) });
    }

    let m = p.match(/^\/api\/claims\/([\w-]+)$/);
    if (m && req.method === "GET") {
      const c = getClaim(m[1]);
      return c ? send(res, 200, { claim: c }) : send(res, 404, { error: "Claim not found" });
    }
    m = p.match(/^\/api\/claims\/([\w-]+)\/status$/);
    if (m && req.method === "PATCH") {
      const c = getClaim(m[1]);
      if (!c) return send(res, 404, { error: "Claim not found" });
      const { status, note } = await readBody(req);
      if (!NEXT[c.status].includes(status)) return send(res, 400, { error: `Cannot move ${c.status} to ${status}` });
      const allowed = status === "Inspection" ? ROLES_INSPECT : ROLES_DECIDE;      // role check happens on the server
      if (!allowed.includes(user.role)) return send(res, 403, { error: `Role "${user.role}" may not set ${status}` });
      const now = new Date().toISOString();
      tx(() => {
        const row = db.prepare("SELECT id FROM claims WHERE claim_no = ?").get(c.claimNo);
        db.prepare("UPDATE claims SET status = ?, updated_at = ? WHERE id = ?").run(status, now, row.id);
        db.prepare("INSERT INTO claim_history(claim_id,from_status,to_status,changed_by,note,changed_at) VALUES (?,?,?,?,?,?)")
          .run(row.id, c.status, status, user.id, String(note || "").slice(0, 300), now);
      });
      return send(res, 200, { claim: getClaim(c.claimNo) });
    }
    if (p === "/api/users" && req.method === "GET") {
      if (user.role !== "admin") return send(res, 403, { error: "Admins only" });
      return send(res, 200, { users: db.prepare("SELECT id, username, name, email, role, active, last_login FROM users").all() });
    }

    // ----- AI (key stays on the server) -----
    if (p.startsWith("/api/ai/") && req.method === "POST") {
      if (!PROVIDER) return send(res, 200, { mode: "offline" });
      const body = await readBody(req);
      try {
        if (p === "/api/ai/filter") {
          const system = `You convert a request about battery warranty claims into a JSON filter. Reply with ONLY a JSON object, no prose, no markdown.
Allowed keys (omit any that do not apply): status (one of ${STATUSES.join(", ")}), city (one of ${cities().join(", ")}), model (one of ${models().join(", ")}), stale (true = open more than ${STALE_DAYS} days and not yet Approved/Rejected), dateFrom and dateTo (YYYY-MM-DD), explanation (max 8 words). Today is ${todayISO()}.`;
          const raw = await llm(system, String(body.query || "").slice(0, 500));
          return send(res, 200, { mode: PROVIDER, filter: JSON.parse(raw.replace(/```json|```/g, "").trim()) });
        }
        if (p === "/api/ai/summary") {
          const system = `You are an analyst for a battery manufacturer's warranty team. Given claim data, write exactly 3 short bullet points: workload/delays, patterns by city or model, and one recommended next action. Plain text, start each line with •. Today is ${todayISO()}.`;
          const rows = db.prepare(CLAIM_SQL).all().map((c) => ({ claimNo: c.claimNo, model: c.model, city: c.city, date: c.date, status: c.status }));
          return send(res, 200, { mode: PROVIDER, text: await llm(system, JSON.stringify(rows)) });
        }
        if (p === "/api/ai/assess") {
          const c = getClaim(String(body.claimNo || ""));
          if (!c) return send(res, 404, { error: "Claim not found" });
          const system = `You assist a warranty approver at a battery manufacturer. Given one claim, write 2-3 plain sentences: whether it looks within warranty (${WARRANTY_MONTHS} months from the manufacture date in the serial), whether the described fault sounds like a manufacturing defect or misuse, and a suggested next step (Start inspection / Approve / Reject). End with: "Advisory only, the approver decides." Today is ${todayISO()}.`;
          return send(res, 200, { mode: PROVIDER, text: await llm(system, JSON.stringify(c)) });
        }
      } catch (e) { return send(res, 200, { mode: "offline", error: e.message }); }
    }
    send(res, 404, { error: "Not found" });
  } catch (e) { console.error(e); send(res, 500, { error: "Server error" }); }
});
server.listen(PORT, () => console.log(`Megamp dashboard: http://localhost:${PORT}   (AI: ${PROVIDER === "claude" ? "Claude" : PROVIDER === "gemini" ? "Gemini (" + GMODEL + ")" : "offline rules; add a key in backend/.env"})`));
