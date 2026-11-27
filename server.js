// ═══════════════════════════════════════════════════════════════════════
//  Drum Chart Builder — Backend (Express + Postgres)
//  Läuft auf Railway. Ein Benutzer, Schutz per Passwort (APP_PASSWORD).
//
//  Umgebungsvariablen:
//    DATABASE_URL    Postgres-Verbindung (Railway setzt sie automatisch)
//    APP_PASSWORD    Login-Passwort für die App (ohne: kein Login, nur lokal!)
//    SESSION_SECRET  Zufälliger String zum Signieren des Login-Cookies
//    PORT            von Railway gesetzt
// ═══════════════════════════════════════════════════════════════════════

const express = require("express");
const crypto  = require("crypto");
const fs      = require("fs");
const path    = require("path");
const { Pool } = require("pg");

const PORT           = process.env.PORT || 3000;
const APP_PASSWORD   = process.env.APP_PASSWORD || "";
const SESSION_SECRET = process.env.SESSION_SECRET || APP_PASSWORD || "dev-secret";
const IS_PROD        = process.env.NODE_ENV === "production" || !!process.env.RAILWAY_ENVIRONMENT;
const ROOT           = __dirname;
const COOKIE_NAME    = "dcb_session";
const COOKIE_MAX_AGE = 365 * 24 * 60 * 60; // 1 Jahr (Sekunden)

if (!process.env.DATABASE_URL) {
  console.error("❌ DATABASE_URL fehlt. In Railway: Postgres hinzufügen und Variable verknüpfen.");
  process.exit(1);
}
if (!APP_PASSWORD) {
  if (IS_PROD) {
    console.error("❌ APP_PASSWORD fehlt. Ohne Passwort wäre die App öffentlich zugänglich.");
    process.exit(1);
  }
  console.warn("⚠️  APP_PASSWORD nicht gesetzt — Login deaktiviert (nur für lokale Entwicklung).");
}

const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: process.env.DATABASE_URL.includes("sslmode=require") ? { rejectUnauthorized: false } : false
});

// ── Datenbank ──────────────────────────────────────────────────────────
async function initDb() {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS songs (
      name        TEXT PRIMARY KEY,
      entry       JSONB NOT NULL,
      updated_at  TIMESTAMPTZ NOT NULL DEFAULT now()
    );
    CREATE TABLE IF NOT EXISTS kv (
      key         TEXT PRIMARY KEY,
      value       JSONB NOT NULL,
      updated_at  TIMESTAMPTZ NOT NULL DEFAULT now()
    );
  `);

  // Einmaliger Import der bestehenden Songs aus dem Repo (songs/*.json, setlists.json)
  const { rows } = await pool.query("SELECT count(*)::int AS n FROM songs");
  if (rows[0].n === 0) {
    const dir = path.join(ROOT, "songs");
    let imported = 0;
    if (fs.existsSync(dir)) {
      for (const f of fs.readdirSync(dir).filter(f => f.endsWith(".json"))) {
        try {
          const entry = JSON.parse(fs.readFileSync(path.join(dir, f), "utf8"));
          if (!entry.name || !entry.data) continue;
          await pool.query(
            "INSERT INTO songs (name, entry) VALUES ($1, $2) ON CONFLICT (name) DO NOTHING",
            [entry.name, entry]
          );
          imported++;
        } catch (e) { console.warn("Import übersprungen:", f, e.message); }
      }
    }
    try {
      const sl = JSON.parse(fs.readFileSync(path.join(ROOT, "setlists.json"), "utf8"));
      await pool.query(
        "INSERT INTO kv (key, value) VALUES ('setlists', $1) ON CONFLICT (key) DO NOTHING",
        [JSON.stringify(sl)]
      );
    } catch {}
    console.log(`📥 Erstimport: ${imported} Song(s) aus songs/ übernommen.`);
  }
}

// ── Login / Session ────────────────────────────────────────────────────
function sign(value) {
  return crypto.createHmac("sha256", SESSION_SECRET).update(value).digest("hex");
}
function makeToken() {
  const issued = Date.now().toString();
  return issued + "." + sign(issued);
}
function validToken(token) {
  if (!token || !token.includes(".")) return false;
  const [issued, sig] = token.split(".");
  const expected = sign(issued);
  if (sig.length !== expected.length) return false;
  if (!crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(expected))) return false;
  return Date.now() - Number(issued) < COOKIE_MAX_AGE * 1000;
}
function readCookie(req, name) {
  const header = req.headers.cookie || "";
  for (const part of header.split(";")) {
    const [k, ...v] = part.trim().split("=");
    if (k === name) return decodeURIComponent(v.join("="));
  }
  return null;
}
function safeEqual(a, b) {
  const ha = crypto.createHash("sha256").update(String(a)).digest();
  const hb = crypto.createHash("sha256").update(String(b)).digest();
  return crypto.timingSafeEqual(ha, hb);
}
function isAuthed(req) {
  return !APP_PASSWORD || validToken(readCookie(req, COOKIE_NAME));
}

// Einfache Bremse gegen Passwort-Raten
const loginAttempts = new Map();
function tooManyAttempts(ip) {
  const now = Date.now();
  const list = (loginAttempts.get(ip) || []).filter(t => now - t < 15 * 60 * 1000);
  loginAttempts.set(ip, list);
  return list.length >= 10;
}

// ── App ────────────────────────────────────────────────────────────────
const app = express();
app.set("trust proxy", 1);
app.disable("x-powered-by");
app.use(express.json({ limit: "5mb" }));
app.use(express.urlencoded({ extended: false }));

app.get("/health", (req, res) => res.json({ ok: true }));

const LOGIN_HTML = fs.readFileSync(path.join(ROOT, "public", "login.html"), "utf8");

app.get("/login", (req, res) => {
  if (isAuthed(req)) return res.redirect("/");
  res.type("html").send(LOGIN_HTML.replace("{{ERROR}}", ""));
});

app.post("/login", (req, res) => {
  const ip = req.ip;
  if (tooManyAttempts(ip)) {
    return res.status(429).type("html")
      .send(LOGIN_HTML.replace("{{ERROR}}", "Zu viele Versuche. Bitte in 15 Minuten nochmals."));
  }
  if (APP_PASSWORD && safeEqual(req.body.password || "", APP_PASSWORD)) {
    loginAttempts.delete(ip);
    res.setHeader("Set-Cookie",
      `${COOKIE_NAME}=${makeToken()}; Path=/; Max-Age=${COOKIE_MAX_AGE}; HttpOnly; SameSite=Lax${IS_PROD ? "; Secure" : ""}`);
    return res.redirect("/");
  }
  loginAttempts.get(ip).push(Date.now());
  res.status(401).type("html").send(LOGIN_HTML.replace("{{ERROR}}", "Falsches Passwort."));
});

app.post("/logout", (req, res) => {
  res.setHeader("Set-Cookie", `${COOKIE_NAME}=; Path=/; Max-Age=0; HttpOnly; SameSite=Lax`);
  res.redirect("/login");
});

// Ab hier: nur mit Login
app.use((req, res, next) => {
  if (isAuthed(req)) return next();
  if (req.path.startsWith("/api/")) return res.status(401).json({ error: "Nicht angemeldet" });
  return res.redirect("/login");
});

// ── API: Songs ─────────────────────────────────────────────────────────
app.get("/api/songs", async (req, res, next) => {
  try {
    const { rows } = await pool.query("SELECT entry FROM songs ORDER BY updated_at DESC");
    res.json(rows.map(r => r.entry));
  } catch (e) { next(e); }
});

app.put("/api/songs/:name", async (req, res, next) => {
  try {
    const name  = req.params.name;
    const entry = req.body;
    if (!entry || typeof entry !== "object" || !entry.data) {
      return res.status(400).json({ error: "Ungültiger Song" });
    }
    entry.name = name;
    await pool.query(
      `INSERT INTO songs (name, entry, updated_at) VALUES ($1, $2, now())
       ON CONFLICT (name) DO UPDATE SET entry = EXCLUDED.entry, updated_at = now()`,
      [name, entry]
    );
    res.json({ ok: true });
  } catch (e) { next(e); }
});

app.delete("/api/songs/:name", async (req, res, next) => {
  try {
    await pool.query("DELETE FROM songs WHERE name = $1", [req.params.name]);
    res.json({ ok: true });
  } catch (e) { next(e); }
});

// ── API: Setlisten ─────────────────────────────────────────────────────
app.get("/api/setlists", async (req, res, next) => {
  try {
    const { rows } = await pool.query("SELECT value FROM kv WHERE key = 'setlists'");
    res.json(rows[0]?.value ?? {});
  } catch (e) { next(e); }
});

app.put("/api/setlists", async (req, res, next) => {
  try {
    if (!req.body || typeof req.body !== "object") return res.status(400).json({ error: "Ungültig" });
    await pool.query(
      `INSERT INTO kv (key, value, updated_at) VALUES ('setlists', $1, now())
       ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`,
      [JSON.stringify(req.body)]
    );
    res.json({ ok: true });
  } catch (e) { next(e); }
});

// ── Frontend ───────────────────────────────────────────────────────────
// index.html bekommt ein Flag, damit die App weiss, dass sie mit dem Server synct.
function sendIndex(req, res) {
  const html = fs.readFileSync(path.join(ROOT, "index.html"), "utf8")
    .replace("<head>", "<head>\n  <script>window.DCB_SERVER = true;</script>");
  res.set("Cache-Control", "no-cache").type("html").send(html);
}
app.get(["/", "/index.html"], sendIndex);
app.get("/manifest.json", (req, res) => res.sendFile(path.join(ROOT, "manifest.json")));
app.get("/sw.js", (req, res) => {
  res.set("Cache-Control", "no-cache");
  res.sendFile(path.join(ROOT, "sw.js"));
});

app.use((req, res) => res.status(404).send("Nicht gefunden"));

app.use((err, req, res, next) => {
  console.error(err);
  res.status(500).json({ error: "Serverfehler" });
});

initDb()
  .then(() => app.listen(PORT, () => console.log(`🥁 Drum Chart Builder läuft auf Port ${PORT}`)))
  .catch(err => { console.error("❌ Datenbank-Init fehlgeschlagen:", err); process.exit(1); });
