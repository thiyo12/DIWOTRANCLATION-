const path = require("node:path");
const crypto = require("node:crypto");
const fs = require("node:fs");
const express = require("express");
const cookieParser = require("cookie-parser");
const helmet = require("helmet");
const rateLimit = require("express-rate-limit");
const bcrypt = require("bcryptjs");
const otplib = require("otplib");
const nodemailer = require("nodemailer");const multer = require("multer");const qrcode = require("qrcode");const { initDb, q, one, run, tx } = require("./db");

// --------------------------------------------------------------------------
// .env loader (no dependency)
// --------------------------------------------------------------------------
(function () {
  const envPath = path.join(__dirname, ".env");
  if (fs.existsSync(envPath)) {
    const lines = fs.readFileSync(envPath, "utf8").split(/\r?\n/);
    lines.forEach(function (line) {
      const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
      if (m && !process.env[m[1]]) process.env[m[1]] = m[2].replace(/^["']|["']$/g, "");
    });
  }
})();

initDb();

const app = express();
app.disable("x-powered-by");
app.set("trust proxy", process.env.NODE_ENV === "production" ? 1 : false);

const IS_PROD = process.env.NODE_ENV === "production";
const PORT = process.env.PORT || 4000;
const ROOT = __dirname;
const SESSION_HOURS = 12;
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || "ssaaxcy-admin";

// --------------------------------------------------------------------------
// GATE 1 — edge hardening: security headers, body caps, rate limits
// --------------------------------------------------------------------------
app.use(
  helmet({
    contentSecurityPolicy: {
      directives: {
        defaultSrc: ["'self'"],
        scriptSrc: ["'self'", "'unsafe-inline'", "https://www.googletagmanager.com"],
        scriptSrcAttr: ["'unsafe-inline'"],
        styleSrc: ["'self'", "'unsafe-inline'", "https://fonts.googleapis.com"],
        fontSrc: ["'self'", "https://fonts.gstatic.com", "data:"],
        imgSrc: ["'self'", "data:", "blob:"],
        connectSrc: ["'self'", "https://www.google-analytics.com", "https://region1.google-analytics.com"],
        frameAncestors: ["'none'"],
        objectSrc: ["'none'"],
        baseUri: ["'self'"],
        formAction: ["'self'"]
      }
    },
    crossOriginEmbedderPolicy: false,
    hsts: IS_PROD
  })
);

app.use(express.json({ limit: "100kb", strict: true }));
app.use(express.urlencoded({ extended: false, limit: "100kb" }));
app.use(cookieParser());

app.use((req, res, next) => {
  if (/\.(js|css|html)$/i.test(req.path) || /^\/(api|admin\/api)\//.test(req.path)) {
    res.setHeader("Cache-Control", "no-cache, no-store, must-revalidate");
    res.setHeader("Pragma", "no-cache");
    res.setHeader("Expires", "0");
  }
  next();
});

const loginRateLimit = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 10,
  standardHeaders: true,
  legacyHeaders: false,
  message: { ok: false, error: "Too many login attempts. Try again later." }
});

const writeRateLimit = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 40,
  standardHeaders: true,
  legacyHeaders: false,
  message: { ok: false, error: "Too many requests. Slow down." }
});

const refRateLimit = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 120,
  standardHeaders: true,
  legacyHeaders: false,
  message: { ok: false, error: "Too many lookups. Slow down." }
});

// --------------------------------------------------------------------------
// File uploads (customer attachments + finished translations)
// --------------------------------------------------------------------------
const UPLOADS_DIR = path.join(ROOT, "data", "uploads");
fs.mkdirSync(UPLOADS_DIR, { recursive: true });

const ALLOWED_EXT = new Set(["pdf", "doc", "docx", "jpg", "jpeg", "png", "heic", "heif", "txt"]);
const uploadStorage = multer.diskStorage({
  destination(req, file, cb) {
    const month = new Date().toISOString().slice(0, 7);
    const dir = path.join(UPLOADS_DIR, month);
    fs.mkdirSync(dir, { recursive: true });
    cb(null, dir);
  },
  filename(req, file, cb) {
    const ext = String(file.originalname || "").split(".").pop().toLowerCase();
    const safeExt = ALLOWED_EXT.has(ext) ? ext : "bin";
    cb(null, crypto.randomBytes(12).toString("hex") + "." + safeExt);
  }
});

function uploadFilter(req, file, cb) {
  const orig = String(file.originalname || "").toLowerCase();
  const ext = orig.split(".").pop();
  const ok = ALLOWED_EXT.has(ext) && /^[a-z0-9._-]+$/i.test(orig);
  cb(null, ok);
}

const upload = multer({
  storage: uploadStorage,
  limits: { fileSize: 25 * 1024 * 1024, files: 5, fieldSize: 1000 },
  fileFilter: uploadFilter
});

// stored name -> absolute path, traversal-safe
function resolveUpload(name) {
  const n = String(name || "");
  if (!/^[a-f0-9]{24}\.(pdf|doc|docx|jpg|jpeg|png|heic|heif|txt)$/.test(n)) return null;
  try {
    const months = fs.readdirSync(UPLOADS_DIR);
    for (const m of months) {
      const p = path.join(UPLOADS_DIR, m, n);
      if (fs.existsSync(p)) return p;
    }
  } catch (e) {}
  return null;
}

function splitFiles(raw) {
  if (Array.isArray(raw)) return raw;
  if (typeof raw === "string" && raw.trim()) return raw.split(",").map((s) => s.trim()).filter(Boolean);
  return [];
}

function deleteUpload(name) {
  const p = resolveUpload(name);
  if (!p) return false;
  try { fs.unlinkSync(p); return true; } catch (e) { return false; }
}

function validUploadSignature(file) {
  try {
    const p = file.path || resolveUpload(file.filename);
    if (!p) return false;
    const fd = fs.openSync(p, "r");
    const buf = Buffer.alloc(32);
    const read = fs.readSync(fd, buf, 0, buf.length, 0);
    fs.closeSync(fd);
    const b = buf.subarray(0, read);
    const ext = String(file.filename || "").split(".").pop().toLowerCase();
    if (ext === "pdf") return b.subarray(0, 5).toString("ascii") === "%PDF-";
    if (ext === "jpg" || ext === "jpeg") return b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff;
    if (ext === "png") return b.length >= 8 && b.subarray(0, 8).equals(Buffer.from([0x89,0x50,0x4e,0x47,0x0d,0x0a,0x1a,0x0a]));
    if (ext === "doc") return b.length >= 8 && b.subarray(0, 8).equals(Buffer.from([0xd0,0xcf,0x11,0xe0,0xa1,0xb1,0x1a,0xe1]));
    if (ext === "docx") return b.length >= 4 && b[0] === 0x50 && b[1] === 0x4b && b[2] === 0x03 && b[3] === 0x04;
    if (ext === "heic" || ext === "heif") {
      const s = b.toString("ascii");
      return s.indexOf("ftyp") >= 0 && /(heic|heix|hevc|hevx|mif1|msf1)/.test(s);
    }
    if (ext === "txt") {
      const sample = fs.readFileSync(p).subarray(0, 4096);
      return sample.indexOf(0) === -1;
    }
  } catch (e) {}
  return false;
}

// Origin allow-list for public writes: cross-site scripts cannot submit forms.
app.use(["/api/bookings", "/api/documents", "/api/concierge", "/api/upload", "/api/access"], (req, res, next) => {
  const origin = req.headers && req.headers.origin;
  if (origin) {
    try {
      const o = new URL(origin);
      const host = String(req.headers.host || "").toLowerCase();
      if (o.host !== host) {
        secEvent(req, "origin_reject", "Origin " + origin + " rejected");
        return res.status(403).json({ ok: false, error: "Origin not allowed." });
      }
    } catch (e) {
      return res.status(403).json({ ok: false, error: "Origin not allowed." });
    }
  }
  next();
});

// --------------------------------------------------------------------------
// Constants / helpers
// --------------------------------------------------------------------------
const now = () => new Date().toISOString().slice(0, 19).replace("T", " ");
const LANG_CODES = ["DE", "EN", "TA"];
const PAY_METHODS = ["twint", "bank"];
const MODES = ["video", "on_site"];
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;

function clientIp(req) {
  const fw = req.headers ? String(req.headers["x-forwarded-for"] || "").split(",")[0].trim() : "";
  return (fw || (req.socket && req.socket.remoteAddress) || "0.0.0.0").slice(0, 64);
}

function secEvent(req, type, detail) {
  try {
    run(
      "INSERT INTO security_events (type, ip, ua, detail) VALUES (?,?,?,?)",
      [String(type || "other").slice(0, 40), clientIp(req), String(req.headers["user-agent"] || "").slice(0, 240), String(detail || "").slice(0, 1000)]
    );
  } catch (e) {}
}

function isBlocked(ip) {
  const r = one("SELECT until FROM ip_blocks WHERE ip = ?", [ip]);
  if (!r) return false;
  const until = new Date(String(r.until).replace(" ", "T") + "Z").getTime();
  if (Date.now() > until) {
    run("DELETE FROM ip_blocks WHERE ip = ?", [ip]);
    return false;
  }
  return true;
}

function blockIp(ip, reason, minutes) {
  const until = new Date(Date.now() + (minutes || 15) * 60000).toISOString().slice(0, 19).replace("T", " ");
  run("INSERT OR REPLACE INTO ip_blocks (ip, reason, until) VALUES (?,?,?)", [ip, String(reason || "rule").slice(0, 200), until]);
}

function unblockIp(ip) {
  run("DELETE FROM ip_blocks WHERE ip = ?", [ip]);
}

function loadSettings() {
  const rows = q("SELECT key, value FROM settings");
  const s = {};
  rows.forEach((r) => (s[r.key] = r.value));
  return s;
}

function loadSetting(key, fallback = "") {
  const r = one("SELECT value FROM settings WHERE key = ?", [key]);
  return r ? r.value : fallback;
}

const PUBLIC_SETTING_KEYS = new Set([
  "brand_name", "support_email", "support_phone", "whatsapp", "instagram", "facebook", "linkedin", "tiktok",
  "hero_image_url", "flag_style", "travel_fee", "currency", "ref_prefix", "canton_surcharge",
  "doc_plain_word", "doc_cert_word", "doc_urgent_pct", "video_price",
  "pay_twint_ref", "pay_iban", "pay_bank_name", "twint_payment_url",
  "work_start", "work_end", "work_days", "lead_days", "visit_buffer_min", "video_buffer_min",
  "doc_flat", "doc_flat_tax", "doc_last_minute", "doc_urgent_flat", "privacy_version"
]);
const ADMIN_VISIBLE_SETTING_KEYS = new Set([
  ...PUBLIC_SETTING_KEYS,
  "smtp_host", "smtp_port", "smtp_user", "smtp_from", "smtp_secure",
  "lockout_max", "lockout_minutes", "retention_months", "pause_bookings", "admin_pw_changed"
]);

function pickSettings(keys) {
  const all = loadSettings();
  const out = {};
  keys.forEach(function (k) {
    if (Object.prototype.hasOwnProperty.call(all, k)) out[k] = all[k];
  });
  return out;
}

function publicSettings() {
  return pickSettings(PUBLIC_SETTING_KEYS);
}

function adminSettings() {
  const out = pickSettings(ADMIN_VISIBLE_SETTING_KEYS);
  out.smtp_pass_set = !!(process.env.SMTP_PASS || loadSetting("smtp_pass", ""));
  return out;
}

function NumberSetting(key) {
  const v = Number(loadSetting(key));
  return isNaN(v) ? 0 : v;
}

// --------------------------------------------------------------------------
// Capacity engine — single-interpreter availability
// --------------------------------------------------------------------------
const HOLDING_STATUSES = ["requested", "to_pay", "pending", "confirmed", "paid", "completed"];

function parseHM(s) {
  const m = String(s || "").match(/^(\d{1,2}):(\d{2})$/);
  if (!m) return null;
  const h = Number(m[1]), min = Number(m[2]);
  if (h > 23 || min > 59) return null;
  return h * 60 + min;
}
function fmtHM(min) {
  const h = Math.floor(min / 60), m = min % 60;
  return String(h).padStart(2, "0") + ":" + String(m).padStart(2, "0");
}
function workDays() {
  return String(loadSetting("work_days", "1,2,3,4,5,6"))
    .split(",")
    .map((d) => Number(d))
    .filter((d) => d >= 0 && d <= 6);
}
function workBounds() {
  return { start: parseHM(loadSetting("work_start", "08:30")) || 510, end: parseHM(loadSetting("work_end", "16:30")) || 990 };
}
function bufferFor(mode) {
  return mode === "on_site" ? NumberSetting("visit_buffer_min") || 60 : NumberSetting("video_buffer_min") || 15;
}
function pauseEnabled() {
  return loadSetting("pause_bookings", "0") === "1";
}
function utcToday() {
  return new Date().toISOString().slice(0, 10);
}
function minBookingDate() {
  const d = new Date(utcToday() + "T00:00:00Z");
  d.setUTCDate(d.getUTCDate() + (NumberSetting("lead_days") || 2));
  return d.toISOString().slice(0, 10);
}
function dayInfo(dateStr) {
  const day = new Date(dateStr + "T00:00:00Z").getUTCDay();
  const reason = [];
  if (!workDays().includes(day)) reason.push("closed_weekend");
  const ov = one("SELECT reason FROM availability_overrides WHERE date = ?", [dateStr]);
  if (ov) reason.push("override");
  if (pauseEnabled()) reason.push("paused");
  return { closed: reason.length > 0, reasons: reason, day };
}
function activeWorkers(languageCode) {
  const rows = q("SELECT id, name, languages, zones, is_primary FROM interpreters WHERE active = 1 ORDER BY is_primary DESC, id ASC");
  const code = String(languageCode || "").toUpperCase();
  if (!code) return rows;
  return rows.filter(function (w) {
    return String(w.languages || "").split(",").map(function (x) { return x.trim().toUpperCase(); }).includes(code);
  });
}

function workerRosterEnabled() {
  const r = one("SELECT COUNT(*) c FROM interpreters WHERE active = 1");
  return !!(r && Number(r.c) > 0);
}

function activeBookings(dateStr, interpreterId) {
  if (interpreterId) {
    // Unassigned legacy/current-owner bookings block every worker until Admin assigns them.
    return q(
      "SELECT date, time, duration, mode, status, interpreter_id FROM bookings WHERE date = ? AND (interpreter_id = ? OR interpreter_id IS NULL) AND status IN ('requested','to_pay','pending','confirmed','paid','completed')",
      [dateStr, interpreterId]
    );
  }
  return q(
    "SELECT date, time, duration, mode, status, interpreter_id FROM bookings WHERE date = ? AND status IN ('requested','to_pay','pending','confirmed','paid','completed')",
    [dateStr]
  );
}

function occupiedIntervals(dateStr, interpreterId) {
  return activeBookings(dateStr, interpreterId).map(function (b) {
    const s = parseHM(b.time);
    if (s === null) return null;
    const buf = bufferFor(b.mode);
    return { from: s - buf, to: s + (Number(b.duration) || 60) + buf };
  }).filter(Boolean);
}

function isBusy(dateStr, startMin, durMins, interpreterId) {
  const iv = occupiedIntervals(dateStr, interpreterId);
  const a = startMin, b = startMin + durMins;
  for (const x of iv) {
    if (a < x.to && b > x.from) return true;
  }
  return false;
}

function availableWorker(dateStr, startMin, durMins, languageCode) {
  const workers = activeWorkers(languageCode);
  for (const w of workers) {
    if (!isBusy(dateStr, startMin, durMins, w.id)) return w;
  }
  return null;
}

function freeSlots(dateStr, mode, durMins, languageCode) {
  const info = dayInfo(dateStr);
  if (info.closed) return [];
  if (dateStr < minBookingDate()) return [];
  const w = workBounds();
  const dur = Number(durMins) || 60;
  const out = [];
  const roster = workerRosterEnabled();
  for (let t = w.start; t + dur <= w.end; t += 30) {
    const free = roster ? !!availableWorker(dateStr, t, dur, languageCode) : !isBusy(dateStr, t, dur, null);
    if (free) out.push(fmtHM(t));
  }
  return out;
}

function nextFree(mode, durMins, languageCode) {
  const from = minBookingDate();
  const d = new Date(from + "T00:00:00Z");
  for (let i = 0; i < 21; i++) {
    const ds = d.toISOString().slice(0, 10);
    const slots = freeSlots(ds, mode, durMins, languageCode);
    if (slots.length) return { date: ds, time: slots[0] };
    d.setUTCDate(d.getUTCDate() + 1);
  }
  return { date: null, time: null };
}

function bookingBlock(dateStr, timeStr, mode, durMins, languageCode) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(dateStr)) return { ok: false, status: 400, error: "Invalid date." };
  if (pauseEnabled()) return { ok: false, status: 409, error: "We are not taking new appointments right now.", nextFree: nextFree(mode, durMins, languageCode) };
  const info = dayInfo(dateStr);
  if (info.closed) {
    if (info.reasons.includes("override")) return { ok: false, status: 409, error: "This day is no longer available.", nextFree: nextFree(mode, durMins, languageCode) };
    return { ok: false, status: 400, error: "This day is not a working day." };
  }
  if (dateStr < minBookingDate()) return { ok: false, status: 400, error: "Appointments must be requested at least " + (NumberSetting("lead_days") || 2) + " days in advance." };
  const t = parseHM(timeStr);
  if (t === null) return { ok: false, status: 400, error: "Invalid time." };
  const dur = Number(durMins) || 60;
  const bounds = workBounds();
  if (t < bounds.start || t + dur > bounds.end) return { ok: false, status: 400, error: "This time is outside working hours." };

  if (workerRosterEnabled()) {
    const worker = availableWorker(dateStr, t, dur, languageCode);
    if (!worker) return { ok: false, status: 409, error: "This time was just taken by someone else.", nextFree: nextFree(mode, dur, languageCode) };
    return { ok: true, interpreterId: worker.id };
  }

  if (isBusy(dateStr, t, dur, null)) {
    return { ok: false, status: 409, error: "This time was just taken by someone else.", nextFree: nextFree(mode, dur, languageCode) };
  }
  return { ok: true, interpreterId: null };
}

function genRef(prefix) {
  const chars = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  for (let attempt = 0; attempt < 3; attempt++) {
    let out = "";
    for (let i = 0; i < 6; i++) out += chars[Math.floor(Math.random() * chars.length)];
    const ref = (prefix || "SSX") + "-" + out;
    const dup = one("SELECT ref FROM bookings WHERE ref = ? UNION ALL SELECT ref FROM document_requests WHERE ref = ? UNION ALL SELECT ref FROM concierge WHERE ref = ?", [ref, ref, ref]);
    if (!dup) return ref;
  }
  return (prefix || "SSX") + "-" + Date.now().toString(36).toUpperCase().slice(-6);
}

// Payment helpers — return the exact transfer/payment details the customer
// needs, derived from the booking ref + total.
function twintPaymentUrl(ref, total) {
  const amount = String((Number(total) || 0).toFixed(2)) + " CHF";
  const base = loadSetting("twint_payment_url", "");
  if (base) {
    return base
      .replace(/\{ref\}/gi, encodeURIComponent(ref))
      .replace(/\{amount\}/gi, encodeURIComponent(amount))
      .replace(/\{total\}/gi, encodeURIComponent(String(Number(total) || 0)));
  }
  return "";
}

function twintQrDataUrl(url) {
  return new Promise(function (resolve) {
    qrcode.toDataURL(url, { margin: 1, width: 320, errorCorrectionLevel: "M" })
      .then(resolve)
      .catch(function () { resolve(null); });
  });
}

function bankDetails(ref, total) {
  return {
    label: "Bank transfer",
    iban: loadSetting("pay_iban", ""),
    beneficiary: loadSetting("pay_bank_name", "") || "Ssaaxcy Solutions GmbH",
    reference: ref,
    amount: String((Number(total) || 0).toFixed(2)) + " CHF"
  };
}

function parseFilters(table, query, allowed) {
  const where = [];
  const params = [];
  allowed.forEach((k) => {
    if (query[k] && query[k] !== "") {
      where.push(k + " = ?");
      params.push(query[k]);
    }
  });
  return { sql: where.length ? " WHERE " + where.join(" AND ") : "", params };
}

function langName(code) {
  const r = one("SELECT name FROM languages WHERE code = ?", [code]);
  return r ? r.name : "";
}

// --------------------------------------------------------------------------
// GATE 2 — identity: admin sessions (hashed in DB), bcrypt, CSRF, 2FA
// --------------------------------------------------------------------------
function hashToken(token) {
  return crypto.createHash("sha256").update(String(token || "")).digest("hex");
}

function newCustomerToken() {
  return crypto.randomBytes(32).toString("hex");
}

function customerTokenFromRequest(req) {
  return String((req.headers && req.headers["x-request-token"]) || (req.query && req.query.token) || "").trim();
}

const REQUEST_TABLES = {
  booking: "bookings",
  document: "document_requests",
  concierge: "concierge"
};

function customerAuthorized(req, res, kind, ref) {
  const table = REQUEST_TABLES[kind];
  if (!table) return null;
  const row = one("SELECT access_token_hash FROM " + table + " WHERE ref = ?", [ref]);
  if (!row) {
    res.status(404).json({ ok: false, error: "Not found." });
    return null;
  }
  const token = customerTokenFromRequest(req);
  if (!token || !row.access_token_hash) {
    res.status(401).json({ ok: false, error: "Secure access required. Use your email and reference to open this request." });
    return null;
  }
  const given = Buffer.from(hashToken(token), "hex");
  const expected = Buffer.from(String(row.access_token_hash), "hex");
  if (given.length !== expected.length || !crypto.timingSafeEqual(given, expected)) {
    secEvent(req, "customer_token_fail", kind + " " + String(ref).slice(0, 40));
    res.status(401).json({ ok: false, error: "Secure access link is invalid or expired." });
    return null;
  }
  return row;
}

function secureTrackUrl(ref, token) {
  return (process.env.BASE_URL || "https://ssaaxcy.ch") +
    "/track.html?ref=" + encodeURIComponent(ref) + "&token=" + encodeURIComponent(token);
}

function requestFingerprint(req) {
  const ua = String(req.headers["user-agent"] || "").slice(0, 240);
  const ip = clientIp(req);
  return { ua: crypto.createHash("sha256").update(ua).digest("hex").slice(0, 32), ip };
}

function adminAuthorized(req) {
  const token = (req.cookies && req.cookies.ssx_session) || (req.headers.authorization ? String(req.headers.authorization).replace(/^Bearer /, "") : "");
  if (!token) return null;
  const hash = hashToken(token);
  const s = one("SELECT * FROM sessions WHERE token_hash = ?", [hash]);
  if (!s) return null;
  const exp = new Date(String(s.expires_at).replace(" ", "T")).getTime();
  if (Date.now() > exp) {
    run("DELETE FROM sessions WHERE token_hash = ?", [hash]);
    return null;
  }
  const fp = requestFingerprint(req);
  if (s.ua_hash && s.ua_hash !== fp.ua) {
    secEvent(req, "session_mismatch", "Session user-agent mismatch; rejected");
    return null;
  }
  if (s.ip && s.ip !== fp.ip) {
    secEvent(req, "session_ip_shift", "Session IP changed from " + s.ip + " to " + fp.ip);
  }
  run("UPDATE sessions SET last_seen = ? WHERE token_hash = ?", [now(), hash]);
  return s;
}

function issueSession(req, res) {
  const token = crypto.randomBytes(32).toString("hex");
  const csrf = crypto.randomBytes(18).toString("base64url");
  const fp = requestFingerprint(req);
  const expiresAt = new Date(Date.now() + SESSION_HOURS * 3600000).toISOString().slice(0, 19).replace("T", " ");
  run("INSERT INTO sessions (token_hash, created_at, expires_at, last_seen, csrf_token, ua_hash, ip, kind) VALUES (?,?,?,?,?,?,?,?)",
    [hashToken(token), now(), expiresAt, now(), csrf, fp.ua, fp.ip, "admin"]);
  res.cookie("ssx_session", token, {
    path: "/",
    httpOnly: true,
    sameSite: "lax",
    secure: IS_PROD,
    maxAge: SESSION_HOURS * 3600000
  });
  return { csrf };
}

function destroySession(req, res) {
  const token = (req.cookies && req.cookies.ssx_session) || "";
  if (token) run("DELETE FROM sessions WHERE token_hash = ?", [hashToken(token)]);
  res.clearCookie("ssx_session", { path: "/" });
  res.clearCookie("ssx_2fa_token", { path: "/admin" });
}

function sessionCsrf(req) {
  const token = (req.cookies && req.cookies.ssx_session) || "";
  if (!token) return "";
  const s = one("SELECT csrf_token FROM sessions WHERE token_hash = ?", [hashToken(token)]);
  return s ? String(s.csrf_token || "") : "";
}

function attachCsrf(res) {
  const token = (res.req && res.req.cookies && res.req.cookies.ssx_session) || "";
  const s = token ? one("SELECT csrf_token FROM sessions WHERE token_hash = ?", [hashToken(token)]) : null;
  res.setHeader("X-CSRF-Token", s ? s.csrf_token : "");
}

function requireAdmin(req, res, next) {
  const s = adminAuthorized(req);
  if (!s) {
    secEvent(req, "unauth_api", "Rejected " + req.method + " " + req.originalUrl.slice(0, 200));
    return res.status(401).json({ ok: false, error: "Unauthorized. Please log in." });
  }
  if (req.method !== "GET" && req.method !== "HEAD" && req.method !== "OPTIONS") {
    const sent = req.headers["x-csrf-token"] || "";
    if (sent !== String(s.csrf_token || "")) {
      secEvent(req, "csrf_fail", "CSRF token mismatch on " + req.method + " " + req.originalUrl.slice(0, 200));
      return res.status(403).json({ ok: false, error: "CSRF check failed." });
    }
  }
  next();
}

function admin2faEnabled() {
  return loadSetting("admin_2fa", "0") === "1";
}

function ensureAdminSeed() {
  if (IS_PROD && !process.env.ADMIN_PASSWORD) {
    console.error("[security] Refusing to start: set ADMIN_PASSWORD in .env for production.");
    process.exit(1);
  }
  const existing = loadSetting("admin_pw_hash", "");
  if (!existing) {
    run("INSERT OR REPLACE INTO settings (key,value) VALUES (?,?)", ["admin_pw_hash", bcrypt.hashSync(ADMIN_PASSWORD, 12)]);
  }
}

function verifyPassword(pw) {
  const hash = loadSetting("admin_pw_hash", "");
  if (!hash) return false;
  try {
    return bcrypt.compareSync(String(pw || ""), hash);
  } catch (e) {
    return false;
  }
}

function lockCheck(ip) {
  const max = NumberSetting("lockout_max") || 5;
  const r = one("SELECT COUNT(*) c FROM login_attempts WHERE ip = ? AND ok = 0 AND created_at >= datetime('now','-15 minutes')", [ip]);
  if (r && r.c >= max) {
    blockIp(ip, max + " failed logins in 15 minutes", NumberSetting("lockout_minutes") || 15);
    return true;
  }
  return false;
}

function logLogin(ip, ok) {
  run("INSERT INTO login_attempts (ip, ok) VALUES (?,?)", [ip, ok ? 1 : 0]);
}

// --------------------------------------------------------------------------
// Email helper (auto-reply generation) — graceful offline fallback
// --------------------------------------------------------------------------
function confirmationHtml(title, lines) {
  const rows = (lines || [])
    .map(([k, v]) => "<tr><td style='padding:6px 0;color:#6d7484;min-width:150px;'>" + k + "</td><td style='padding:6px 0;font-weight:600;'>" + v + "</td></tr>")
    .join("");
  return (
    '<div style="font-family:Inter,Arial,sans-serif;max-width:560px;margin:0 auto;color:#16181d;">' +
    '<div style="background:#16181d;color:#fff;padding:22px 26px;border-radius:14px 14px 0 0;">' +
    '<span style="font-weight:800;letter-spacing:0.05em;">Ssaaxcy Solutions</span>' +
    '<span style="float:right;color:#e4c77e;font-size:12px;">Confirmation</span></div>' +
    '<div style="border:1px solid #e5e0d6;padding:26px;border-radius:0 0 14px 14px;">' +
    "<h2 style='margin:0 0 14px;'>" + title + "</h2>" +
    '<table style="width:100%;border-collapse:collapse;font-size:14px;">' + rows + "</table>" +
    '<p style="margin-top:22px;color:#6d7484;font-size:13px;">Questions? Reply to this email or call us — we are happy to help.</p>' +
    "</div></div>"
  );
}

function sendMail(to, subject, html) {
  return new Promise((resolve) => {
    const host = process.env.SMTP_HOST || loadSetting("smtp_host", "");
    const user = process.env.SMTP_USER || loadSetting("smtp_user", "");
    const pass = process.env.SMTP_PASS || loadSetting("smtp_pass", "");
    const port = Number(process.env.SMTP_PORT || loadSetting("smtp_port", "587"));
    const secure = String(process.env.SMTP_SECURE || loadSetting("smtp_secure", "0")) === "1";
    const from = process.env.SMTP_FROM || loadSetting("smtp_from", "") || ('Ssaaxcy Solutions <' + loadSetting("support_email", "support@ssaaxcy.ch") + ">");
    if (!to || !host) {
      const why = !to ? "no recipient" : "smtp not configured";
      console.log("[mail-deferred] " + why + " :: " + subject + " → " + to);
      return resolve({ sent: false });
    }
    try {
      const transport = nodemailer.createTransport({
        host,
        port,
        secure,
        auth: user ? { user, pass } : undefined
      });
      transport.sendMail(
        {
          from,
          to,
          subject,
          html
        },
        (err) => {
          if (err) {
            console.error("[mail-error] " + err.message);
            return resolve({ sent: false });
          }
          console.log("[mail-sent] " + to + " :: " + subject);
          resolve({ sent: true });
        }
      );
    } catch (e) {
      console.error("[mail-error] " + e.message);
      resolve({ sent: false });
    }
  });
}

// --------------------------------------------------------------------------
// GATE 3 — deception & auto-fences
// --------------------------------------------------------------------------
app.use("/api", (req, res, next) => {
  if (isBlocked(clientIp(req))) return res.status(403).json({ ok: false, error: "Access restricted." });
  next();
});

// honeypot: bots fill hidden fields humans never see -> silent discard + log
app.use(["/api/bookings", "/api/concierge", "/api/documents"], (req, res, next) => {
  const hp = req.body ? String(req.body.website || req.body.company_website || "").trim() : "";
  if (hp) {
    secEvent(req, "honeypot", "Honeypot field populated; request discarded");
    return res.json({ ok: true, simulated: true });
  }
  next();
});

// ---- Customer secure access -----------------------------------------------
app.post("/api/access", writeRateLimit, (req, res) => {
  const ref = String((req.body && req.body.ref) || "").toUpperCase().trim().slice(0, 40);
  const email = String((req.body && req.body.email) || "").trim().toLowerCase().slice(0, 160);
  if (!/^[A-Z0-9-]{5,40}$/.test(ref) || !EMAIL_RE.test(email)) {
    return res.status(400).json({ ok: false, error: "Reference and email are required." });
  }
  const candidates = [
    { kind: "document", table: "document_requests" },
    { kind: "booking", table: "bookings" },
    { kind: "concierge", table: "concierge" }
  ];
  let match = null;
  for (const x of candidates) {
    const r = one("SELECT ref FROM " + x.table + " WHERE ref = ? AND lower(email) = ?", [ref, email]);
    if (r) { match = x; break; }
  }
  if (!match) {
    secEvent(req, "customer_access_fail", "Reference/email mismatch for " + ref);
    return res.status(404).json({ ok: false, error: "No request matched that reference and email." });
  }
  const token = newCustomerToken();
  run("UPDATE " + match.table + " SET access_token_hash = ? WHERE ref = ?", [hashToken(token), ref]);
  secEvent(req, "customer_access", "Secure access refreshed for " + match.kind + " " + ref);
  res.json({ ok: true, ref, kind: match.kind, token });
});

// ---- Uploads & downloads ---------------------------------------------------
// Public upload: files are stored under random names; the caller links them to
// a booking / document request / concierge request via the order JSON.
app.post("/api/upload", writeRateLimit, (req, res) => {
  upload.array("files", 5)(req, res, function (err) {
    if (err) {
      const msg = String((err && err.message) || err);
      const tooBig = /file too large|File too large/i.test(msg);
      const tooMany = /too many files/i.test(msg);
      return res.status(413).json({ ok: false, error: tooBig ? "One of the files exceeds the 25 MB limit." : tooMany ? "Maximum 5 files per request." : "Upload failed." });
    }
    const received = req.files || [];
    const invalid = received.filter(function (f) { return !validUploadSignature(f); });
    if (invalid.length) {
      received.forEach(function (f) { deleteUpload(f.filename); });
      secEvent(req, "upload_reject", "Rejected upload with invalid file signature");
      return res.status(400).json({ ok: false, error: "One or more files did not match their declared file type." });
    }
    const saved = received.map((f) => f.filename);
    if (!saved.length) return res.status(400).json({ ok: false, error: "No file received. Allowed: PDF, Word, JPG, PNG, HEIC, TXT (max 25 MB each)." });
    secEvent(req, "upload", "Uploaded " + saved.length + " verified file(s)");
    res.json({ ok: true, files: saved });
  });
});

function sendUpload(res, file) {
  const p = resolveUpload(file);
  if (!p) return res.status(404).json({ ok: false, error: "File not found." });
  res.setHeader("Content-Disposition", 'attachment; filename="' + file + '"');
  res.sendFile(p);
}

app.get("/api/documents/:ref/file", refRateLimit, (req, res) => {
  if (!customerAuthorized(req, res, "document", req.params.ref)) return;
  const d = one("SELECT attachment FROM document_requests WHERE ref = ? AND status != 'blocked'", [req.params.ref]);
  if (!d || !d.attachment) return res.status(404).json({ ok: false, error: "Not found." });
  const first = splitFiles(d.attachment)[0];
  if (!first) return res.status(404).json({ ok: false, error: "Not found." });
  sendUpload(res, first);
});

app.get("/api/documents/:ref/result", refRateLimit, (req, res) => {
  if (!customerAuthorized(req, res, "document", req.params.ref)) return;
  const d = one("SELECT result_file FROM document_requests WHERE ref = ? AND status = 'done'", [req.params.ref]);
  if (!d || !d.result_file) return res.status(404).json({ ok: false, error: "Not ready yet." });
  sendUpload(res, d.result_file);
});

app.get("/api/concierge/:ref/result", refRateLimit, (req, res) => {
  if (!customerAuthorized(req, res, "concierge", req.params.ref)) return;
  const row = one("SELECT result_file FROM concierge WHERE ref = ? AND status = 'done'", [req.params.ref]);
  if (!row || !row.result_file) return res.status(404).json({ ok: false, error: "Not ready yet." });
  sendUpload(res, row.result_file);
});

app.get("/api/bookings/:ref/file/:name", refRateLimit, (req, res) => {
  if (!customerAuthorized(req, res, "booking", req.params.ref)) return;
  const b = one("SELECT files FROM bookings WHERE ref = ?", [req.params.ref]);
  if (!b) return res.status(404).json({ ok: false, error: "Not found." });
  if (splitFiles(b.files).indexOf(req.params.name) === -1) return res.status(404).json({ ok: false, error: "Not found." });
  sendUpload(res, req.params.name);
});

// trap paths that scanners probe — log them, answer nothing
app.use(["/wp-admin", "/wp-login.php", "/config.php", "/.env", "/.git", "/phpmyadmin", "/api/console", "/admin/config", "/shell"], (req, res) => {
  secEvent(req, "trap_hit", "Trap path accessed: " + req.originalUrl.slice(0, 300));
  res.status(404).send("Not found");
});

// ============================================================== Admin auth routes
app.post("/admin/api/login", loginRateLimit, (req, res) => {
  const ip = clientIp(req);
  if (isBlocked(ip)) return res.status(403).json({ ok: false, error: "Access restricted." });
  const ok = verifyPassword(req.body && req.body.password);
  logLogin(ip, ok);
  if (!ok) {
    const blocked = lockCheck(ip);
    if (blocked) secEvent(req, "brute_lockout", "IP auto-blocked after repeated login failures");
    return res.status(401).json({ ok: false, error: "Invalid password." });
  }
  if (IS_PROD && !admin2faEnabled()) {
    return res.status(403).json({ ok: false, error: "Two-step verification must be enabled before signing in." });
  }
  res.clearCookie("ssx_2fa_token", { path: "/admin" });
  if (admin2faEnabled()) {
    const preToken = crypto.randomBytes(24).toString("hex");
    run("INSERT INTO sessions (token_hash, created_at, expires_at, last_seen, csrf_token, ua_hash, ip, kind) VALUES (?,?,?,?,?,?,?,?)",
      [hashToken(preToken), now(), new Date(Date.now() + 10 * 60000).toISOString().slice(0, 19).replace("T", " "), now(), "", "", "", "pre2fa"]);
    res.cookie("ssx_2fa_token", preToken, { path: "/admin", httpOnly: true, sameSite: "lax", secure: IS_PROD, maxAge: 10 * 60000 });
    return res.json({ ok: true, need2fa: true });
  }
  const s = issueSession(req, res);
  res.json({ ok: true, csrf: s.csrf, expires: SESSION_HOURS, mustChange: loadSetting("admin_pw_changed", "0") !== "1" });
});

app.post("/admin/api/login2fa", loginRateLimit, (req, res) => {
  const pre = (req.cookies && req.cookies.ssx_2fa_token) || "";
  if (!pre) return res.status(401).json({ ok: false, error: "2FA session expired. Sign in again." });
  const preHash = hashToken(pre);
  const preS = one("SELECT * FROM sessions WHERE token_hash = ?", [preHash]);
  if (!preS || preS.kind !== "pre2fa") return res.status(401).json({ ok: false, error: "2FA session expired. Sign in again." });
  const secret = loadSetting("admin_2fa_secret", "");
  if (!secret) return res.status(401).json({ ok: false, error: "2FA not configured." });
  const code = String(req.body && req.body.code || "").trim();
  const valid = totpCheck(code, secret);
  if (!valid) {
    logLogin(clientIp(req), false);
    return res.status(401).json({ ok: false, error: "Invalid code." });
  }
  run("DELETE FROM sessions WHERE token_hash = ?", [preHash]);
  res.clearCookie("ssx_2fa_token", { path: "/admin" });
  const s = issueSession(req, res);
  res.json({ ok: true, csrf: s.csrf, expires: SESSION_HOURS, mustChange: loadSetting("admin_pw_changed", "0") !== "1" });
});

app.post("/admin/api/password", requireAdmin, (req, res) => {
  const cur = String((req.body && req.body.current) || "");
  const next = String((req.body && req.body.next) || "");
  if (!verifyPassword(cur)) return res.status(401).json({ ok: false, error: "Current password is wrong." });
  if (next.length < 12) return res.status(400).json({ ok: false, error: "New password must be at least 12 characters." });
  if (!/[A-Za-z]/.test(next) || !/[0-9]/.test(next)) return res.status(400).json({ ok: false, error: "New password must contain letters and digits." });
  run("INSERT OR REPLACE INTO settings (key,value) VALUES (?,?)", ["admin_pw_hash", bcrypt.hashSync(next, 12)]);
  run("INSERT OR REPLACE INTO settings (key,value) VALUES (?,?)", ["admin_pw_changed", "1"]);
  run("DELETE FROM sessions");
  secEvent(req, "password_change", "Admin password changed; all sessions revoked");
  res.json({ ok: true, relogin: true });
});

app.post("/admin/api/logout", (req, res) => {
  destroySession(req, res);
  res.json({ ok: true });
});

app.get("/admin/api/me", requireAdmin, (req, res) => {
  attachCsrf(res);
  res.json({ ok: true, user: { role: "admin", twofa: admin2faEnabled() }, mustChange: loadSetting("admin_pw_changed", "0") !== "1", settings: publicSettings() });
});

function totpCheck(code, secret) {
  try {
    return !!otplib.verifySync({ secret: String(secret), token: String(code).trim() }).valid;
  } catch (e) {
    return false;
  }
}

// 2FA management
app.get("/admin/api/2fa/setup", requireAdmin, (req, res) => {
  let secret = loadSetting("admin_2fa_secret", "");
  if (!secret) {
    secret = otplib.generateSecret();
    run("INSERT OR REPLACE INTO settings (key,value) VALUES (?,?)", ["admin_2fa_secret", secret]);
  }
  const url = otplib.generateURI({ issuer: "Ssaaxcy Solutions", label: "admin", secret });
  qrcode.toDataURL(url, { margin: 1, width: 220, errorCorrectionLevel: "M" })
    .then(function (qrDataUrl) { res.json({ ok: true, secret, qrDataUrl }); })
    .catch(function () { res.json({ ok: true, secret, qrDataUrl: "" }); });
});

app.post("/admin/api/2fa/enable", requireAdmin, (req, res) => {
  const secret = loadSetting("admin_2fa_secret", "");
  if (!totpCheck(req.body && req.body.code, secret)) return res.status(400).json({ ok: false, error: "Wrong 6-digit code." });
  run("INSERT OR REPLACE INTO settings (key,value) VALUES (?,?)", ["admin_2fa", "1"]);
  res.json({ ok: true });
});

app.post("/admin/api/2fa/disable", requireAdmin, (req, res) => {
  const secret = loadSetting("admin_2fa_secret", "");
  if (!totpCheck(req.body && req.body.code, secret)) return res.status(400).json({ ok: false, error: "Wrong 6-digit code." });
  run("INSERT OR REPLACE INTO settings (key,value) VALUES (?,?)", ["admin_2fa", "0"]);
  res.json({ ok: true });
});

// Protect anything under /admin except the login page + login APIs
app.use("/admin", (req, res, next) => {
  if (req.path === "/login.html" || req.path === "/login" || req.path === "/login2fa" || req.path.startsWith("/css/") || req.path.startsWith("/js/")) {
    return next();
  }
  if (adminAuthorized(req)) return next();
  res.redirect("/admin/login.html");
});

app.get("/admin", (req, res) => res.redirect(adminAuthorized(req) ? "/admin/dashboard.html" : "/admin/login.html"));

// ============================================================== Public API
const SVC_FIELDS = "id, name, icon, price, type, desc, active, sort";
const LANG_FIELDS = "code, name, native";

app.get("/api/catalog", (req, res) => {
  res.json({
    ok: true,
    settings: publicSettings(),
    services: q("SELECT " + SVC_FIELDS + " FROM services WHERE active = 1 ORDER BY sort", []),
    languages: q("SELECT " + LANG_FIELDS + " FROM languages ORDER BY name", []),
    durations: q("SELECT mins, label, note, factor FROM durations ORDER BY mins", []),
    docTypes: q("SELECT id, icon, name_en, name_de, name_ta FROM doc_types WHERE active = 1 ORDER BY sort", []),
    contact: {
      whatsapp: loadSetting("whatsapp", ""),
      email: loadSetting("support_email", ""),
      phone: loadSetting("support_phone", ""),
      instagram: loadSetting("instagram", ""),
      facebook: loadSetting("facebook", ""),
      linkedin: loadSetting("linkedin", "")
    },
    capacity: {
      workStart: loadSetting("work_start", "08:30"),
      workEnd: loadSetting("work_end", "16:30"),
      workDays: String(loadSetting("work_days", "1,2,3,4,5,6")).split(",").map(Number),
      leadDays: NumberSetting("lead_days") || 2,
      minDate: minBookingDate(),
      paused: pauseEnabled()
    }
  });
});

// Public availability — a date's free slots, plus the next free moment
app.get("/api/availability", (req, res) => {
  const date = String(req.query.date || "");
  const mode = MODES.includes(req.query.mode) ? req.query.mode : "video";
  const dur = Number(req.query.duration) || 60;
  const language = String(req.query.language || "").toUpperCase();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return res.status(400).json({ ok: false, error: "date required (YYYY-MM-DD)." });
  const info = dayInfo(date);
  const min = minBookingDate();
  const slots = freeSlots(date, mode, dur, language);
  res.json({
    ok: true,
    date,
    mode,
    duration: dur,
    closed: info.closed || date < min,
    reasons: info.reasons,
    beforeLead: date < min,
    leadDays: NumberSetting("lead_days") || 2,
    slots,
    nextFree: nextFree(mode, dur, language)
  });
});

app.get("/api/availability/range", (req, res) => {
  const from = String(req.query.from || utcToday());
  const days = Math.min(Number(req.query.days) || 14, 60);
  const mode = MODES.includes(req.query.mode) ? req.query.mode : "video";
  const dur = Number(req.query.duration) || 60;
  const language = String(req.query.language || "").toUpperCase();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(from)) return res.status(400).json({ ok: false, error: "from required (YYYY-MM-DD)." });
  const d = new Date(from + "T00:00:00Z");
  const out = [];
  for (let i = 0; i < days; i++) {
    const ds = d.toISOString().slice(0, 10);
    const info = dayInfo(ds);
    out.push({ date: ds, closed: info.closed, reasons: info.reasons, slots: freeSlots(ds, mode, dur, language) });
    d.setUTCDate(d.getUTCDate() + 1);
  }
  res.json({ ok: true, mode, duration: dur, language, days: out, nextFree: nextFree(mode, dur, language) });
});

app.post("/api/documents", writeRateLimit, (req, res) => {
  const b = req.body || {};
  const docType = one("SELECT * FROM doc_types WHERE id = ? AND active = 1", [String(b.doc_type || "").slice(0, 40)]);
  if (!docType) return res.status(400).json({ ok: false, error: "Unknown document type." });
  if (!EMAIL_RE.test(String(b.email || ""))) return res.status(400).json({ ok: false, error: "Valid email required." });
  const fromLang = one("SELECT code FROM languages WHERE code = ?", [String(b.from_lang || "").toUpperCase()]);
  const toLang = one("SELECT code FROM languages WHERE code = ?", [String(b.to_lang || "").toUpperCase()]);
  if (!fromLang || !toLang) return res.status(400).json({ ok: false, error: "Invalid language pair." });
  if (b.consent !== true && b.consent !== "1" && b.consent !== 1) return res.status(400).json({ ok: false, error: "Privacy consent is required." });
  const mode = ["translate", "fill", "both"].includes(b.mode) ? b.mode : "translate";
  const fields = JSON.stringify({
    text: String(b.fields || "").slice(0, 4000),
    last_minute: b.last_minute ? "Yes" : "No",
    urgent: b.urgent ? "Yes" : "No"
  });
  const ref = genRef("SSXD");
  const accessToken = newCustomerToken();
  const attachment = splitFiles(b.attachment).slice(0, 3).join(",");
  run(
    `INSERT INTO document_requests
     (ref, doc_type, doc_type_name, from_lang, to_lang, mode, fields, notes, customer, email, phone, ip, status, consent, attachment, access_token_hash)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?,'received',1,?,?)`,
    [
      ref, docType.id, docType.name_en, fromLang.code, toLang.code, mode, fields,
      String(b.notes || "").slice(0, 2000),
      String(b.customer || "").slice(0, 120),
      String(b.email || "").slice(0, 160),
      String(b.phone || "").slice(0, 40),
      clientIp(req),
      String(attachment).slice(0, 500),
      hashToken(accessToken)
    ]
  );
  sendMail(b.email, "Ssaaxcy Solutions — document request " + ref, confirmationHtml("We received your document request", [
    ["Reference", ref],
    ["Document", docType.name_en],
    ["Language", fromLang.code + " → " + toLang.code],
    ["Track your request", secureTrackUrl(ref, accessToken)],
    ["Next step", "Our team completes your document within 2 working days and emails it back to you."]
  ]));
  res.json({ ok: true, ref, access_token: accessToken });
});

// Customer document lookup — secure token required.
app.get("/api/documents/:ref", refRateLimit, (req, res) => {
  if (!customerAuthorized(req, res, "document", req.params.ref)) return;
  const d = one("SELECT ref, doc_type, doc_type_name, from_lang, to_lang, mode, status, attachment, result_file FROM document_requests WHERE ref = ? AND status != 'blocked'", [req.params.ref]);
  if (!d) return res.status(404).json({ ok: false, error: "Not found." });
  res.json({ ok: true, request: { ref: d.ref, doc_type: d.doc_type, doc_type_name: d.doc_type_name, from_lang: d.from_lang, to_lang: d.to_lang, mode: d.mode, status: d.status, hasFile: !!d.attachment, hasResult: !!d.result_file } });
});

app.post("/api/bookings", writeRateLimit, (req, res) => {
  const b = req.body || {};
  if (!b.language_code || !b.service_id || !b.date || !b.time || !MODES.includes(b.mode)) {
    return res.status(400).json({ ok: false, error: "language, service, date, time and mode are required." });
  }
  if (!/^\d{4}-\d{2}-\d{2}$/.test(b.date) || !/^\d{2}:\d{2}$/.test(b.time)) {
    return res.status(400).json({ ok: false, error: "Invalid date or time." });
  }
  if (!EMAIL_RE.test(String(b.email || ""))) return res.status(400).json({ ok: false, error: "Valid email required." });
  if (b.consent !== true && b.consent !== "1" && b.consent !== 1) return res.status(400).json({ ok: false, error: "Privacy consent is required." });
  const service = one("SELECT * FROM services WHERE id = ? AND active = 1", [b.service_id]);
  const lang = one("SELECT * FROM languages WHERE code = ?", [b.language_code]);
  const dur = one("SELECT * FROM durations WHERE mins = ?", [Number(b.duration) || 60]);
  if (!service || !lang) return res.status(400).json({ ok: false, error: "Invalid service or language." });

  const block = bookingBlock(b.date, b.time, b.mode, dur ? dur.mins : 60, lang.code);
  if (!block.ok) {
    return res.status(block.status).json({ ok: false, error: block.error, nextFree: block.nextFree });
  }

  const travelFee = NumberSetting("travel_fee");
  const canton = String(b.canton || "").trim();
  const cantonSurcharge = NumberSetting("canton_surcharge");
  const base = Number(service.price) || 0;
  const durationPrice = Math.round(base * (dur ? dur.factor : 1) * 100) / 100;
  const surcharge = canton && canton !== "Zurich"
    ? Math.round(100 * (durationPrice * (cantonSurcharge / 100))) / 100
    : 0;
  const fee = (b.mode === "on_site" ? travelFee : 0) + surcharge;
  const total = Math.round(100 * (durationPrice + fee)) / 100;

  const ref = genRef(loadSetting("ref_prefix", "SSX"));
  const accessToken = newCustomerToken();
  const method = PAY_METHODS.includes(b.method) ? b.method : "twint";
  const files = splitFiles(b.files).slice(0, 5).join(",");

  try {
    tx(function (db) {
      const recheck = bookingBlock(b.date, b.time, b.mode, dur ? dur.mins : 60, lang.code);
      if (!recheck.ok) {
        const err = new Error(recheck.error);
        err.status = recheck.status;
        err.nextFree = recheck.nextFree;
        throw err;
      }
      db.prepare(
        `INSERT INTO bookings
         (ref, language_code, language_name, service_id, service_name, date, time, duration,
          mode, address, customer, email, phone, notes, base_price, duration_price, fee, total, method, status, canton, consent, files, access_token_hash, interpreter_id, assignment_status)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,1,?,?,?,?)`
      ).run(
        ref, lang.code, lang.name, service.id, service.name, b.date, b.time, dur.mins,
        b.mode, String(b.address || "").slice(0, 240), String(b.customer || "").slice(0, 120),
        String(b.email || "").slice(0, 160), String(b.phone || "").slice(0, 40), String(b.notes || "").slice(0, 2000),
        base, durationPrice, fee, total, method, "requested", canton.slice(0, 60),
        String(files).slice(0, 500), hashToken(accessToken), recheck.interpreterId,
        recheck.interpreterId ? "assigned" : "owner"
      );
      db.prepare("INSERT INTO payments (ref, method, amount, status, created_at) VALUES (?,?,?,?,datetime('now'))")
        .run(ref, method, total, "unpaid");
    });
  } catch (err) {
    if (err && err.status && err.nextFree) {
      return res.status(err.status).json({ ok: false, error: err.message, nextFree: err.nextFree });
    }
    if (err && err.status) {
      return res.status(err.status).json({ ok: false, error: err.message });
    }
    return res.status(500).json({ ok: false, error: "Could not save your booking. Please try again." });
  }

  sendMail(b.email, "Ssaaxcy Solutions — appointment request " + ref, confirmationHtml("We received your appointment request", [
    ["Reference", ref],
    ["Service", service.name],
    ["Language", lang.name],
    ["When", b.date + " at " + b.time],
    ["Mode", b.mode === "on_site" ? "On-site" : "Video"],
    ["Estimated total", "CHF " + total.toFixed(2)],
    ["Track your request", secureTrackUrl(ref, accessToken)],
    ["Next step", "We will call you shortly to confirm your appointment."]
  ]));

  const payment = {
    method,
    total,
    reference: ref,
    twint: method === "twint" ? {
      label: "TWINT",
      paymentUrl: twintPaymentUrl(ref, total),
      amount: String(total.toFixed(2)) + " CHF"
    } : null,
    bank: method === "bank" ? bankDetails(ref, total) : null
  };

  const payload = {
    ok: true, ref, access_token: accessToken, language: lang.name, service: service.name, date: b.date, time: b.time,
    mode: b.mode, duration: dur ? dur.mins : 60, base_price: base, duration_price: durationPrice,
    fee, surcharge, canton, total, method, status: "requested", payment
  };

  if (method === "twint" && payment.twint && payment.twint.paymentUrl) {
    return twintQrDataUrl(payment.twint.paymentUrl).then(function (qrDataUrl) {
      payment.twint.qrDataUrl = qrDataUrl;
      res.json(payload);
    }).catch(function () { res.json(payload); });
  }

  res.json(payload);
});

// Public booking lookup — returns only what the confirmation page needs (no contact PII)
app.get("/api/bookings/:ref", refRateLimit, (req, res) => {
  if (!customerAuthorized(req, res, "booking", req.params.ref)) return;
  const b = one(
    "SELECT ref, language_code, language_name, service_id, service_name, date, time, duration, mode, address, total, method, status, cancel_reason, files FROM bookings WHERE ref = ?",
    [req.params.ref]
  );
  if (!b) return res.status(404).json({ ok: false, error: "Booking not found." });
  const p = one("SELECT status pay_status FROM payments WHERE ref = ? ORDER BY id DESC LIMIT 1", [req.params.ref]);
  const payStatus = p ? p.pay_status : "unpaid";
  const files = splitFiles(b.files);
  delete b.files;
  const payment = {
    method: b.method,
    total: b.total,
    reference: b.ref,
    twint: b.method === "twint" ? {
      label: "TWINT",
      paymentUrl: twintPaymentUrl(b.ref, b.total),
      amount: String((Number(b.total) || 0).toFixed(2)) + " CHF"
    } : null,
    bank: b.method === "bank" ? bankDetails(b.ref, b.total) : null
  };
  const respond = function (extra) {
    res.json(Object.assign({ ok: true, payment }, extra, { booking: Object.assign({}, b, { files, pay_status: payStatus }) }));
  };
  if (b.method === "twint" && payment.twint && payment.twint.paymentUrl) {
    return twintQrDataUrl(payment.twint.paymentUrl).then(function (qrDataUrl) {
      payment.twint.qrDataUrl = qrDataUrl;
      respond({});
    }).catch(function () { respond({}); });
  }
  respond({});
});

app.post("/api/concierge", writeRateLimit, (req, res) => {
  const c = req.body || {};
  const language = one("SELECT code, name FROM languages WHERE code = ?", [String(c.language_code || "").toUpperCase()]);
  if (!c.service || !c.detail || !language) {
    return res.status(400).json({ ok: false, error: "service, language and detail are required." });
  }
  if (c.consent !== true && c.consent !== "1" && c.consent !== 1) {
    return res.status(400).json({ ok: false, error: "Privacy consent is required." });
  }
  const ref = genRef("SSX");
  const accessToken = newCustomerToken();
  const files = splitFiles(c.files).slice(0, 5).join(",");
  run(
    `INSERT INTO concierge (ref, service, title, language_code, language_name, detail, customer, email, phone, files, status, consent, access_token_hash)
     VALUES (?,?,?,?,?,?,?,?,?,?,'new',1,?)`,
    [ref, String(c.service).slice(0, 30), String(c.title || "").slice(0, 200), language.code, language.name,
      String(c.detail).slice(0, 4000), String(c.customer || "").slice(0, 120), String(c.email || "").slice(0, 160),
      String(c.phone || "").slice(0, 40), String(files).slice(0, 500), hashToken(accessToken)]
  );
  sendMail(c.email, "Ssaaxcy Solutions — concierge request (" + ref + ")", confirmationHtml("We received your concierge request", [
    ["Reference", ref],
    ["Service", c.service],
    ["Language", language.code],
    ["Track your request", secureTrackUrl(ref, accessToken)],
    ["Next step", "Our team contacts you within one working day."]
  ]));
  res.json({ ok: true, ref, access_token: accessToken });
});

// Customer concierge lookup — secure token required.
app.get("/api/concierge/:ref", refRateLimit, (req, res) => {
  if (!customerAuthorized(req, res, "concierge", req.params.ref)) return;
  const row = one("SELECT ref, service, title, language_code, language_name, status, files, result_file FROM concierge WHERE ref = ?", [req.params.ref]);
  if (!row) return res.status(404).json({ ok: false, error: "Not found." });
  res.json({ ok: true, request: { ref: row.ref, service: row.service, title: row.title, language_code: row.language_code, language_name: row.language_name, status: row.status, hasFile: !!row.files, hasResult: !!row.result_file } });
});

// ============================================================== Admin data API
const allowedStatuses = ["requested", "to_pay", "pending", "confirmed", "paid", "completed", "cancelled", "refunded"];

// ---- Admin availability calendar ----
app.get("/admin/api/availability", requireAdmin, (req, res) => {
  const from = String(req.query.from || utcToday());
  const days = Math.min(Number(req.query.days) || 35, 93);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(from)) return res.status(400).json({ ok: false, error: "from required (YYYY-MM-DD)." });
  const overrides = q("SELECT date, reason FROM availability_overrides WHERE date >= ?", [from]);
  const ovMap = {};
  overrides.forEach((o) => { ovMap[o.date] = o.reason; });
  const bookings = q(
    "SELECT date, time, duration, mode, status, ref FROM bookings WHERE date >= ? AND date < date(?, '+' || ? || ' days') AND status IN ('requested','to_pay','pending','confirmed','paid','completed') ORDER BY date, time",
    [from, from, String(days)]
  );
  const byDate = {};
  bookings.forEach((b) => {
    (byDate[b.date] = byDate[b.date] || []).push(b);
  });
  const d = new Date(from + "T00:00:00Z");
  const out = [];
  for (let i = 0; i < days; i++) {
    const ds = d.toISOString().slice(0, 10);
    const info = dayInfo(ds);
    out.push({ date: ds, closed: info.closed, reasons: info.reasons, overrideReason: ovMap[ds] || "", bookings: byDate[ds] || [] });
    d.setUTCDate(d.getUTCDate() + 1);
  }
  res.json({ ok: true, from, days: out, settings: { workStart: loadSetting("work_start", "08:30"), workEnd: loadSetting("work_end", "16:30"), workDays: workDays(), leadDays: NumberSetting("lead_days") || 2, visitBuffer: NumberSetting("visit_buffer_min") || 60, videoBuffer: NumberSetting("video_buffer_min") || 15, paused: pauseEnabled() } });
});

app.post("/admin/api/availability/override", requireAdmin, (req, res) => {
  const date = String((req.body && req.body.date) || "");
  const reason = String((req.body && req.body.reason) || "Blocked by admin").slice(0, 200);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return res.status(400).json({ ok: false, error: "date required (YYYY-MM-DD)." });
  run("INSERT OR REPLACE INTO availability_overrides (date, reason) VALUES (?,?)", [date, reason]);
  secEvent(req, "availability_override", "Day blocked: " + date);
  res.json({ ok: true });
});

app.delete("/admin/api/availability/override/:date", requireAdmin, (req, res) => {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(req.params.date)) return res.status(400).json({ ok: false, error: "Invalid date." });
  run("DELETE FROM availability_overrides WHERE date = ?", [req.params.date]);
  secEvent(req, "availability_unoverride", "Day unblocked: " + req.params.date);
  res.json({ ok: true });
});

app.patch("/admin/api/availability/pause", requireAdmin, (req, res) => {
  const v = req.body && req.body.paused ? "1" : "0";
  run("INSERT OR REPLACE INTO settings (key,value) VALUES (?,?)", ["pause_bookings", v]);
  secEvent(req, "availability_pause", v === "1" ? "New bookings paused" : "New bookings reopened");
  res.json({ ok: true, paused: v === "1" });
});

app.get("/admin/api/dashboard", requireAdmin, (req, res) => {
  const s = {
    bookings: one("SELECT COUNT(*) c FROM bookings").c,
    pending: one("SELECT COUNT(*) c FROM bookings WHERE status='pending'").c,
    confirmed: one("SELECT COUNT(*) c FROM bookings WHERE status='confirmed'").c,
    revenue: one("SELECT COALESCE(SUM(total),0) t FROM bookings WHERE status IN ('confirmed','pending')").t || 0,
    concierge: one("SELECT COUNT(*) c FROM concierge WHERE status='new'").c,
    interpreters: one("SELECT COUNT(*) c FROM interpreters WHERE active=1").c,
    documents: one("SELECT COUNT(*) c FROM document_requests WHERE status='received'").c
  };
  const topServices = q(`SELECT service_name, COUNT(*) c FROM bookings GROUP BY service_name ORDER BY c DESC LIMIT 6`);
  const topLanguages = q(`SELECT language_name, COUNT(*) c FROM bookings GROUP BY language_name ORDER BY c DESC LIMIT 6`);
  const upcoming = q(`SELECT * FROM bookings WHERE status IN ('pending','confirmed') AND date >= date('now') ORDER BY date ASC, time ASC LIMIT 6`);
  const byWeek = q(`SELECT substr(created_at,1,10) d, COUNT(*) c, COALESCE(SUM(total),0) total FROM bookings GROUP BY d ORDER BY d DESC LIMIT 10`);
  res.json({ ok: true, s, topServices, topLanguages, upcoming, byWeek });
});

app.get("/admin/api/bookings", requireAdmin, (req, res) => {
  const f = parseFilters("bookings", req.query, ["status", "mode"]);
  const rows = q("SELECT * FROM bookings" + f.sql + " ORDER BY date DESC, id DESC", f.params);
  const interpreters = q("SELECT id, name, languages, zones, active, is_primary FROM interpreters WHERE active = 1 ORDER BY is_primary DESC, name ASC");
  res.json({ ok: true, bookings: rows, interpreters });
});

app.patch("/admin/api/bookings/:id", requireAdmin, (req, res) => {
  const b = req.body || {};
  if (b.status !== undefined && !allowedStatuses.includes(String(b.status))) {
    return res.status(400).json({ ok: false, error: "Invalid status." });
  }
  const existing = one("SELECT * FROM bookings WHERE id = ?", [req.params.id]);
  if (!existing) return res.status(404).json({ ok: false, error: "Booking not found." });

  const set = [];
  const params = [];
  ["mode", "date", "time", "duration", "address", "customer", "email", "phone", "notes", "method", "cancel_reason"].forEach((k) => {
    if (b[k] !== undefined) { set.push(k + " = ?"); params.push(String(b[k])); }
  });
  if (b.status !== undefined) {
    set.push("status = ?");
    params.push(String(b.status));
    if (String(b.status) === "to_pay") {
      set.push("payment_requested_at = datetime('now')");
    }
  }
  if (b.interpreter_id !== undefined) {
    const workerId = b.interpreter_id === null || b.interpreter_id === "" ? null : Number(b.interpreter_id);
    if (workerId !== null) {
      const worker = one("SELECT id FROM interpreters WHERE id = ? AND active = 1", [workerId]);
      if (!worker) return res.status(400).json({ ok: false, error: "Selected worker is not active." });
    }
    set.push("interpreter_id = ?");
    params.push(workerId);
    set.push("assignment_status = ?");
    params.push(workerId ? "assigned" : "owner");
  }
  if (!set.length) return res.status(400).json({ ok: false, error: "Nothing to update." });

  params.push(req.params.id);
  run("UPDATE bookings SET " + set.join(", ") + " WHERE id = ?", params);
  const booking = one("SELECT * FROM bookings WHERE id = ?", [req.params.id]);

  if (b.status !== undefined) {
    const st = String(b.status);
    if (["paid", "refunded", "cancelled", "pending", "to_pay", "completed", "confirmed"].includes(st)) {
      run("UPDATE payments SET status = ? WHERE ref = ?", [st === "to_pay" ? "unpaid" : st, booking.ref]);
    }
    secEvent(req, "booking_status", booking.ref + " → " + st);
  }
  if (b.interpreter_id !== undefined) {
    secEvent(req, "booking_assignment", booking.ref + " → worker " + String(booking.interpreter_id || "owner"));
  }
  res.json({ ok: true, booking });
});

app.delete("/admin/api/bookings/:id", requireAdmin, (req, res) => {
  const booking = one("SELECT * FROM bookings WHERE id = ?", [req.params.id]);
  if (booking) splitFiles(booking.files).forEach(deleteUpload);
  run("DELETE FROM payments WHERE ref = ?", [booking ? booking.ref : req.params.id]);
  run("DELETE FROM bookings WHERE id = ?", [req.params.id]);
  if (booking) secEvent(req, "booking_erased", booking.ref + " (GDPR erasure)");
  res.json({ ok: true });
});

app.get("/admin/api/concierge", requireAdmin, (req, res) => {
  const f = parseFilters("concierge", req.query, ["status", "service"]);
  const rows = q("SELECT * FROM concierge" + f.sql + " ORDER BY id DESC", f.params);
  res.json({ ok: true, items: rows });
});

app.patch("/admin/api/concierge/:id", requireAdmin, (req, res) => {
  const s = req.body && req.body.status;
  if (!s || !["new", "handled", "closed"].includes(s)) return res.status(400).json({ ok: false, error: "status required" });
  run("UPDATE concierge SET status = ? WHERE id = ?", [s, req.params.id]);
  res.json({ ok: true });
});

app.delete("/admin/api/concierge/:id", requireAdmin, (req, res) => {
  const row = one("SELECT ref, files, result_file FROM concierge WHERE id = ?", [req.params.id]);
  if (row) {
    splitFiles(row.files).forEach(deleteUpload);
    if (row.result_file) deleteUpload(row.result_file);
  }
  run("DELETE FROM concierge WHERE id = ?", [req.params.id]);
  if (row) secEvent(req, "concierge_erased", row.ref + " (GDPR erasure)");
  res.json({ ok: true });
});

app.get("/admin/api/interpreters", requireAdmin, (req, res) => {
  res.json({ ok: true, items: q("SELECT * FROM interpreters ORDER BY assignments DESC") });
});

app.post("/admin/api/interpreters", requireAdmin, (req, res) => {
  const b = req.body || {};
  const activeCount = one("SELECT COUNT(*) c FROM interpreters WHERE active = 1");
  const makePrimary = b.is_primary ? 1 : (!activeCount || Number(activeCount.c) === 0 ? 1 : 0);
  if (makePrimary) run("UPDATE interpreters SET is_primary = 0");
  const r = run(`INSERT INTO interpreters (name, phone, languages, zones, rating, assignments, active, is_primary) VALUES (?,?,?,?,?,?,?,?)`,
    [String(b.name || "").slice(0, 120), String(b.phone || "").slice(0, 40), String(b.languages || "").slice(0, 120),
      String(b.zones || "").slice(0, 120), Number(b.rating) || 0, Number(b.assignments) || 0, b.active ? 1 : 0, makePrimary]);
  res.json({ ok: true, id: Number(r.lastInsertRowid || 0), is_primary: !!makePrimary });
});

app.patch("/admin/api/interpreters/:id", requireAdmin, (req, res) => {
  const b = req.body || {};
  const makePrimary = b.is_primary ? 1 : 0;
  if (makePrimary) run("UPDATE interpreters SET is_primary = 0 WHERE id != ?", [req.params.id]);
  run(`UPDATE interpreters SET name=?, phone=?, languages=?, zones=?, rating=?, assignments=?, active=?, is_primary=? WHERE id=?`,
    [String(b.name || "").slice(0, 120), String(b.phone || "").slice(0, 40), String(b.languages || "").slice(0, 120),
      String(b.zones || "").slice(0, 120), Number(b.rating) || 0, Number(b.assignments) || 0,
      b.active ? 1 : 0, makePrimary, req.params.id]);
  res.json({ ok: true });
});

app.delete("/admin/api/interpreters/:id", requireAdmin, (req, res) => {
  run("UPDATE bookings SET interpreter_id = NULL, assignment_status = 'owner' WHERE interpreter_id = ?", [req.params.id]);
  run("DELETE FROM interpreters WHERE id = ?", [req.params.id]);
  const primary = one("SELECT id FROM interpreters WHERE active = 1 ORDER BY is_primary DESC, id ASC LIMIT 1");
  if (primary) {
    run("UPDATE interpreters SET is_primary = CASE WHEN id = ? THEN 1 ELSE 0 END", [primary.id]);
  }
  res.json({ ok: true });
});

app.get("/admin/api/catalog", requireAdmin, (req, res) => {
  attachCsrf(res);
  res.json({
    ok: true,
    settings: adminSettings(),
    services: q("SELECT * FROM services ORDER BY sort"),
    languages: q("SELECT * FROM languages ORDER BY code"),
    durations: q("SELECT * FROM durations ORDER BY mins"),
    docTypes: q("SELECT * FROM doc_types ORDER BY sort")
  });
});

app.patch("/admin/api/services/:id", requireAdmin, (req, res) => {
  const b = req.body || {};
  run("UPDATE services SET name=?, price=?, type=?, desc=?, active=? WHERE id=?", [
    String(b.name || "").slice(0, 200), Number(b.price) || 0, String(b.type || "").slice(0, 60),
    String(b.desc || "").slice(0, 400), b.active ? 1 : 0, req.params.id]);
  res.json({ ok: true });
});

app.post("/admin/api/services", requireAdmin, (req, res) => {
  const b = req.body || {};
  const id = b.id || "svc_" + Date.now().toString(36);
  run("INSERT INTO services (id,name,icon,price,type,desc,active,sort) VALUES (?,?,?,?,?,?,?,?)",
    [id, String(b.name || "New service").slice(0, 150), String(b.icon || "✱").slice(0, 40),
      Number(b.price) || 40, String(b.type || "Other").slice(0, 60), String(b.desc || "").slice(0, 400), 1, 99]);
  res.json({ ok: true, id });
});

app.delete("/admin/api/services/:id", requireAdmin, (req, res) => {
  run("DELETE FROM services WHERE id = ?", [req.params.id]);
  res.json({ ok: true });
});

app.post("/admin/api/languages", requireAdmin, (req, res) => {
  const b = req.body || {};
  const code = String(b.code || "").toUpperCase().slice(0, 3);
  if (!code || code.length !== 2 || !/^[A-Z]{2}$/.test(code)) return res.status(400).json({ ok: false, error: "Invalid code." });
  run("INSERT OR REPLACE INTO languages (code,name,native) VALUES (?,?,?)", [code, String(b.name || code).slice(0, 80), String(b.native || b.name || code).slice(0, 80)]);
  res.json({ ok: true });
});

// document types (manageable in admin)
app.get("/api/doc-types", (req, res) => {
  res.json({ ok: true, items: q("SELECT id, icon, name_en, name_de, name_ta FROM doc_types WHERE active = 1 ORDER BY sort") });
});

app.post("/admin/api/doc-types", requireAdmin, (req, res) => {
  const b = req.body || {};
  const id = b.id || "doc_" + Date.now().toString(36);
  run("INSERT INTO doc_types (id, icon, name_en, name_de, name_ta, active, sort) VALUES (?,?,?,?,?,?,?)", [
    id, String(b.icon || "file-text").slice(0, 40), String(b.name_en || "").slice(0, 150),
    String(b.name_de || "").slice(0, 150), String(b.name_ta || "").slice(0, 150), 1, Number(b.sort) || 0]);
  res.json({ ok: true, id });
});

app.patch("/admin/api/doc-types/:id", requireAdmin, (req, res) => {
  const b = req.body || {};
  run("UPDATE doc_types SET icon=?, name_en=?, name_de=?, name_ta=?, active=?, sort=? WHERE id=?", [
    String(b.icon || "file-text").slice(0, 40), String(b.name_en || "").slice(0, 150),
    String(b.name_de || "").slice(0, 150), String(b.name_ta || "").slice(0, 150),
    b.active === undefined ? 1 : b.active ? 1 : 0, Number(b.sort) || 0, req.params.id]);
  res.json({ ok: true });
});

app.delete("/admin/api/doc-types/:id", requireAdmin, (req, res) => {
  run("DELETE FROM doc_types WHERE id = ?", [req.params.id]);
  res.json({ ok: true });
});

app.patch("/admin/api/settings", requireAdmin, (req, res) => {
  const b = req.body || {};
  Object.keys(b).forEach((k) => {
    if (["brand_name", "support_email", "support_phone", "whatsapp", "instagram", "facebook", "linkedin", "tiktok",
         "hero_image_url", "flag_style", "travel_fee", "currency", "ref_prefix", "smtp_host", "smtp_port",
         "smtp_user", "smtp_pass", "smtp_from", "smtp_secure", "lockout_max", "lockout_minutes",
         "canton_surcharge", "doc_plain_word", "doc_cert_word", "doc_urgent_pct", "video_price",
         "pay_twint_ref", "pay_iban", "pay_bank_name", "twint_payment_url",
         "work_start", "work_end", "work_days", "lead_days", "visit_buffer_min", "video_buffer_min",
         "doc_flat", "doc_flat_tax", "doc_last_minute", "doc_urgent_flat", "retention_months"].includes(k)) {
      if (k === "smtp_pass" && String(b[k] || "") === "") return;
      run("INSERT OR REPLACE INTO settings (key,value) VALUES (?,?)", [k, String(b[k]).slice(0, 400)]);
    }
  });
  secEvent(req, "settings_change", "Settings updated: " + Object.keys(b).slice(0, 8).join(", "));
  res.json({ ok: true });
});

app.get("/admin/api/documents", requireAdmin, (req, res) => {
  const f = parseFilters("document_requests", req.query, ["status", "doc_type"]);
  const rows = q("SELECT * FROM document_requests" + f.sql + " ORDER BY id DESC", f.params);
  res.json({ ok: true, items: rows });
});

app.patch("/admin/api/documents/:id", requireAdmin, (req, res) => {
  const s = req.body && req.body.status;
  if (!["received", "in_progress", "done", "cancelled"].includes(s)) return res.status(400).json({ ok: false, error: "Invalid status." });
  run("UPDATE document_requests SET status = ? WHERE id = ?", [s, req.params.id]);
  secEvent(req, "doc_status", "Document #" + req.params.id + " → " + s);
  res.json({ ok: true });
});

app.delete("/admin/api/documents/:id", requireAdmin, (req, res) => {
  const d = one("SELECT ref, attachment, result_file FROM document_requests WHERE id = ?", [req.params.id]);
  if (d) {
    splitFiles(d.attachment).forEach(deleteUpload);
    if (d.result_file) deleteUpload(d.result_file);
  }
  run("DELETE FROM document_requests WHERE id = ?", [req.params.id]);
  if (d) secEvent(req, "doc_erased", d.ref + " (GDPR erasure)");
  res.json({ ok: true });
});

// ---- Admin file access & result delivery -------------------------------
app.get("/admin/api/file/:name", requireAdmin, (req, res) => {
  const p = resolveUpload(req.params.name);
  if (!p) return res.status(404).json({ ok: false, error: "File not found." });
  res.setHeader("Content-Disposition", 'attachment; filename="' + req.params.name + '"');
  res.sendFile(p);
});

// Admin attaches the finished translation/filled form to a request.
// kind: documents | concierge ; single file "file".
const resultUpload = upload.single("file");
function attachResult(req, res, table, id, email) {
  resultUpload(req, res, function (err) {
    if (err) return res.status(400).json({ ok: false, error: "Upload failed. Max 25 MB (PDF, Word, JPG, PNG, HEIC, TXT)." });
    const file = req.file;
    const f = file && file.filename;
    if (!f) return res.status(400).json({ ok: false, error: "No file received." });
    if (!validUploadSignature(file)) {
      deleteUpload(f);
      secEvent(req, "result_upload_reject", table + " #" + id + " invalid signature");
      return res.status(400).json({ ok: false, error: "The uploaded result does not match its declared file type." });
    }
    const row = one("SELECT ref FROM " + table + " WHERE id = ?", [id]);
    if (!row) { deleteUpload(f); return res.status(404).json({ ok: false, error: "Request not found." }); }
    const accessToken = newCustomerToken();
    run("UPDATE " + table + " SET result_file = ?, status = 'done', access_token_hash = ? WHERE id = ?", [f, hashToken(accessToken), id]);
    secEvent(req, "doc_result", table + " #" + id + " result uploaded (" + row.ref + ")");
    if (email) {
      sendMail(email, "Ssaaxcy Solutions — your document is ready (" + row.ref + ")", confirmationHtml("Your document is ready", [
        ["Reference", row.ref],
        ["Download securely", secureTrackUrl(row.ref, accessToken)],
        ["Note", "The finished document is available for download on your secure request page."]
      ]));
    }
    res.json({ ok: true, file: f });
  });
}

app.post("/admin/api/documents/:id/result", requireAdmin, (req, res) => {
  const d = one("SELECT ref, email FROM document_requests WHERE id = ?", [req.params.id]);
  if (!d) return res.status(404).json({ ok: false, error: "Request not found." });
  attachResult(req, res, "document_requests", req.params.id, d.email);
});

app.post("/admin/api/concierge/:id/result", requireAdmin, (req, res) => {
  const c = one("SELECT ref, email FROM concierge WHERE id = ?", [req.params.id]);
  if (!c) return res.status(404).json({ ok: false, error: "Request not found." });
  attachResult(req, res, "concierge", req.params.id, c.email);
});

// clients: unified contact history by name / email / phone / ref
app.get("/admin/api/clients", requireAdmin, (req, res) => {
  const term = String(req.query.q || "").trim().slice(0, 80);
  if (!term) return res.json({ ok: true, bookings: [], documents: [], concierge: [] });
  const like = "%" + term + "%";
  const bookings = q("SELECT * FROM bookings WHERE customer LIKE ? OR email LIKE ? OR phone LIKE ? OR ref LIKE ? ORDER BY date DESC LIMIT 100", [like, like, like, like]);
  const documents = q("SELECT * FROM document_requests WHERE customer LIKE ? OR email LIKE ? OR phone LIKE ? OR ref LIKE ? ORDER BY id DESC LIMIT 100", [like, like, like, like]);
  const concierge = q("SELECT * FROM concierge WHERE customer LIKE ? OR email LIKE ? OR phone LIKE ? OR ref LIKE ? ORDER BY id DESC LIMIT 100", [like, like, like, like]);
  res.json({ ok: true, bookings, documents, concierge });
});

app.get("/admin/api/security", requireAdmin, (req, res) => {
  const events = q("SELECT * FROM security_events ORDER BY id DESC LIMIT 100");
  const blocks = q("SELECT * FROM ip_blocks ORDER BY until DESC");
  const fails24h = q("SELECT COUNT(*) c, COALESCE(SUM(ok),0) ok FROM login_attempts WHERE created_at >= datetime('now','-24 hours')");
  res.json({ ok: true, events, blocks, fails24h: fails24h[0] || { c: 0, ok: 0 } });
});

app.post("/admin/api/security/unblock", requireAdmin, (req, res) => {
  unblockIp(String(req.body && req.body.ip || "").slice(0, 64));
  res.json({ ok: true });
});

app.post("/admin/api/security/block", requireAdmin, (req, res) => {
  const ip = String(req.body && req.body.ip || "").trim().slice(0, 64);
  if (!ip) return res.status(400).json({ ok: false, error: "ip required" });
  blockIp(ip, String(req.body.reason || "manual").slice(0, 200), 60);
  res.json({ ok: true });
});

app.get("/admin/api/payments", requireAdmin, (req, res) => {
  res.json({ ok: true, items: q("SELECT * FROM payments ORDER BY id DESC LIMIT 200") });
});

app.patch("/admin/api/payments/:id", requireAdmin, (req, res) => {
  const st = String(req.body && req.body.status || "paid").slice(0, 20);
  run("UPDATE payments SET status = ? WHERE id = ?", [st, req.params.id]);
  res.json({ ok: true });
});

// Confirm a payment: mark the payment as paid AND the linked booking as
// confirmed together, then email the confirmation to the customer.
app.post("/admin/api/payments/:id/confirm", requireAdmin, (req, res) => {
  const p = one("SELECT * FROM payments WHERE id = ?", [req.params.id]);
  if (!p) return res.status(404).json({ ok: false, error: "Payment not found." });
  const booking = one("SELECT * FROM bookings WHERE ref = ?", [p.ref]);
  if (!booking) return res.status(404).json({ ok: false, error: "Booking not found for this payment." });
  tx(function (db) {
    db.prepare("UPDATE payments SET status = 'paid' WHERE id = ?").run(req.params.id);
    db.prepare("UPDATE bookings SET status = 'confirmed' WHERE id = ?").run(booking.id);
  });
  sendMail(booking.email, "Ssaaxcy Solutions — your appointment is confirmed (" + p.ref + ")", confirmationHtml("Payment received — appointment confirmed", [
    ["Reference", p.ref],
    ["Service", booking.service_name],
    ["Language", booking.language_name],
    ["When", booking.date + " at " + booking.time],
    ["Mode", booking.mode === "on_site" ? "On-site" : "Video"],
    ["Amount paid", "CHF " + (Number(p.amount) || Number(booking.total) || 0).toFixed(2)],
    ["Track your request", (process.env.BASE_URL || "https://ssaaxcy.ch") + "/track.html?ref=" + p.ref]
  ]));
  secEvent(req, "payment_confirm", p.ref + " payment confirmed");
  res.json({ ok: true, ref: p.ref });
});

// ============================================================== Site pages & static
app.use("/js", express.static(path.join(ROOT, "js")));
app.get("/healthz", (req, res) => res.set("Cache-Control", "no-store").send("ok"));
app.get("/robots.txt", (req, res) => res.sendFile(path.join(ROOT, "robots.txt")));
app.get("/sitemap.xml", (req, res) => {
  res.set("Content-Type", "application/xml");
  res.sendFile(path.join(ROOT, "sitemap.xml"));
});
app.use("/css", express.static(path.join(ROOT, "css")));
app.use("/assets", express.static(path.join(ROOT, "assets")));
app.use("/admin", express.static(path.join(ROOT, "admin")));
app.use("/admin/js", express.static(path.join(ROOT, "admin", "js")));
app.use("/admin/css", express.static(path.join(ROOT, "admin", "css")));
app.get("/", (req, res) => res.sendFile(path.join(ROOT, "index.html")));
app.get("/index.html", (req, res) => res.sendFile(path.join(ROOT, "index.html")));
app.get("/fillform.html", (req, res) => res.sendFile(path.join(ROOT, "fillform.html")));
app.get("/services.html", (req, res) => res.sendFile(path.join(ROOT, "services.html")));
app.get("/translation.html", (req, res) => res.sendFile(path.join(ROOT, "translation.html")));
app.get("/booking.html", (req, res) => res.sendFile(path.join(ROOT, "booking.html")));
app.get("/concierge.html", (req, res) => res.sendFile(path.join(ROOT, "concierge.html")));
app.get("/confirmation.html", (req, res) => res.sendFile(path.join(ROOT, "confirmation.html")));
app.get("/track.html", (req, res) => res.sendFile(path.join(ROOT, "track.html")));
app.get("/privacy.html", (req, res) => res.sendFile(path.join(ROOT, "privacy.html")));

// ---- SEO landing pages ------------------------------------------------
// One indexable page per booking option × language (DE at root, FR/EN/IT in
// subfolders). Explicit routes above take precedence for the site's own pages.
const seoRender = require("./seo/render");
const seoIndex = require("./seo/pages").buildIndex();

app.get(["/:file.html", "/fr/:file.html", "/en/:file.html", "/it/:file.html"], (req, res) => {
  const slug = String(req.params.file || "").replace(/\.html$/i, "");
  const hit = seoIndex[slug];
  if (!hit) return res.status(404).send("Not found.");
  res.set("Content-Type", "text/html; charset=utf-8");
  res.send(seoRender.renderPage(hit.topic, hit.lang));
});

// error-cleanup to keep server from crashing
app.use((err, req, res, next) => {
  if (err && (err.statusCode === 404 || err.statusCode === 400)) {
    res.status(err.statusCode).send("Not found."); return;
  }
  if (err && err.code === "ENOENT") { res.status(404).send("Not found."); return; }
  console.error(err);
  res.status(500).json({ ok: false, error: "Server error." });
});

ensureAdminSeed();

// --------------------------------------------------------------------------
// Maintenance — retention & housekeeping
// --------------------------------------------------------------------------
function cancelExpiredBooking(ref, reason) {
  tx(function (db) {
    db.prepare("UPDATE bookings SET status = 'cancelled', cancel_reason = ? WHERE ref = ?").run(reason, ref);
    db.prepare("UPDATE payments SET status = 'cancelled' WHERE ref = ?").run(ref);
  });
}

function sweepExpiredPayments() {
  try {
    const requested = q(
      "SELECT ref FROM bookings WHERE status = 'requested' AND created_at <= datetime('now', '-12 hours')"
    );
    requested.forEach(function (r) {
      cancelExpiredBooking(r.ref, "Auto-cancelled: request was not approved within 12 hours.");
    });

    const twint = q(
      "SELECT ref FROM bookings WHERE status = 'to_pay' AND method = 'twint' AND payment_requested_at != '' " +
      "AND payment_requested_at <= datetime('now', '-45 minutes')"
    );
    twint.forEach(function (r) {
      cancelExpiredBooking(r.ref, "Auto-cancelled: TWINT payment window expired.");
    });

    const bank = q(
      "SELECT ref FROM bookings WHERE status = 'to_pay' AND method = 'bank' AND payment_requested_at != '' " +
      "AND payment_requested_at <= datetime('now', '-48 hours')"
    );
    bank.forEach(function (r) {
      cancelExpiredBooking(r.ref, "Auto-cancelled: bank transfer payment window expired.");
    });

    const count = requested.length + twint.length + bank.length;
    if (count) console.log("[expiry] auto-cancelled " + count + " booking(s)");
  } catch (e) {
    console.error("[expiry] failed: " + e.message);
  }
}

function removeRecordFiles(rows, fields) {
  rows.forEach(function (row) {
    fields.forEach(function (field) {
      splitFiles(row[field]).forEach(deleteUpload);
    });
  });
}

function removeOrphanUploads() {
  try {
    const used = new Set();
    q("SELECT files FROM bookings").forEach(function (r) { splitFiles(r.files).forEach(function (x) { used.add(x); }); });
    q("SELECT attachment, result_file FROM document_requests").forEach(function (r) {
      splitFiles(r.attachment).forEach(function (x) { used.add(x); });
      splitFiles(r.result_file).forEach(function (x) { used.add(x); });
    });
    q("SELECT files, result_file FROM concierge").forEach(function (r) {
      splitFiles(r.files).forEach(function (x) { used.add(x); });
      splitFiles(r.result_file).forEach(function (x) { used.add(x); });
    });
    const cutoff = Date.now() - 24 * 3600000;
    fs.readdirSync(UPLOADS_DIR).forEach(function (dir) {
      const monthDir = path.join(UPLOADS_DIR, dir);
      if (!fs.statSync(monthDir).isDirectory()) return;
      fs.readdirSync(monthDir).forEach(function (name) {
        if (used.has(name)) return;
        const p = path.join(monthDir, name);
        try {
          const st = fs.statSync(p);
          if (st.isFile() && st.mtimeMs < cutoff) fs.unlinkSync(p);
        } catch (e) {}
      });
    });
  } catch (e) {
    console.error("[cleanup] orphan upload scan failed: " + e.message);
  }
}

function runCleanup() {
  try {
    run("DELETE FROM sessions WHERE expires_at < datetime('now')");
    run("DELETE FROM login_attempts WHERE created_at < datetime('now','-7 days')");
    run("DELETE FROM security_events WHERE created_at < datetime('now','-90 days')");
    run("DELETE FROM ip_blocks WHERE until < datetime('now')");
    const rm = Math.max(1, NumberSetting("retention_months") || 24);
    const cutoff = new Date(Date.now() - rm * 30.44 * 86400000).toISOString().slice(0, 19).replace("T", " ");

    const oldBookings = q("SELECT ref, files FROM bookings WHERE created_at < ? AND status IN ('completed','cancelled','refunded')", [cutoff]);
    removeRecordFiles(oldBookings, ["files"]);
    run("DELETE FROM bookings WHERE created_at < ? AND status IN ('completed','cancelled','refunded')", [cutoff]);
    run("DELETE FROM payments WHERE ref NOT IN (SELECT ref FROM bookings)");

    const oldDocs = q("SELECT attachment, result_file FROM document_requests WHERE created_at < ? AND status IN ('done','cancelled')", [cutoff]);
    removeRecordFiles(oldDocs, ["attachment", "result_file"]);
    run("DELETE FROM document_requests WHERE created_at < ? AND status IN ('done','cancelled')", [cutoff]);

    const oldConcierge = q("SELECT files, result_file FROM concierge WHERE created_at < ? AND status IN ('closed','done')", [cutoff]);
    removeRecordFiles(oldConcierge, ["files", "result_file"]);
    run("DELETE FROM concierge WHERE created_at < ? AND status IN ('closed','done')", [cutoff]);

    removeOrphanUploads();
    console.log("[cleanup] retention run complete (" + rm + " months)");
  } catch (e) {
    console.error("[cleanup] failed: " + e.message);
  }
}

if (require.main === module) {
  runCleanup();
  sweepExpiredPayments();
  setInterval(runCleanup, 12 * 3600000);
  setInterval(sweepExpiredPayments, 2 * 60 * 1000);
  // Containers must bind to all interfaces so Dokploy's reverse proxy can reach
  // the app. Keep HOST configurable for hosts with a different network layout.
  app.listen(PORT, process.env.HOST || (IS_PROD ? "0.0.0.0" : undefined), () => {
    console.log("");
    console.log("  Ssaaxcy Solutions — Swiss digital concierge");
    console.log("  Site    → http://localhost:" + PORT + "/");
    console.log("  Admin   → http://localhost:" + PORT + "/admin/login.html");
    console.log("");
  });
}

module.exports = app;
