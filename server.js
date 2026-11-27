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
const {
  generateRegistrationOptions, verifyRegistrationResponse,
  generateAuthenticationOptions, verifyAuthenticationResponse
} = require("@simplewebauthn/server");
const { createBackup } = require("./backup");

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
const backup = createBackup(pool);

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
    CREATE TABLE IF NOT EXISTS passkeys (
      id          TEXT PRIMARY KEY,
      public_key  BYTEA NOT NULL,
      counter     BIGINT NOT NULL DEFAULT 0,
      transports  JSONB,
      label       TEXT,
      created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
      last_used   TIMESTAMPTZ
    );
  `);
  await backup.initSchema();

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

function setSessionCookie(res, extra = []) {
  res.setHeader("Set-Cookie", [
    `${COOKIE_NAME}=${makeToken()}; Path=/; Max-Age=${COOKIE_MAX_AGE}; HttpOnly; SameSite=Lax${IS_PROD ? "; Secure" : ""}`,
    ...extra
  ]);
}

// ── Passkeys (WebAuthn) ────────────────────────────────────────────────
// Challenges liegen kurz im Speicher, verknüpft über ein Cookie.
const CHALLENGE_COOKIE = "dcb_wa";
const challenges = new Map(); // id → { challenge, exp }

function storeChallenge(res, challenge) {
  const id = crypto.randomBytes(16).toString("hex");
  challenges.set(id, { challenge, exp: Date.now() + 5 * 60 * 1000 });
  for (const [k, v] of challenges) if (v.exp < Date.now()) challenges.delete(k);
  res.setHeader("Set-Cookie",
    `${CHALLENGE_COOKIE}=${id}; Path=/webauthn; Max-Age=300; HttpOnly; SameSite=Strict${IS_PROD ? "; Secure" : ""}`);
}
function takeChallenge(req) {
  const id = readCookie(req, CHALLENGE_COOKIE);
  const entry = id && challenges.get(id);
  if (id) challenges.delete(id);
  return entry && entry.exp > Date.now() ? entry.challenge : null;
}
const clearChallengeCookie = `${CHALLENGE_COOKIE}=; Path=/webauthn; Max-Age=0; HttpOnly; SameSite=Strict`;

function rpFor(req) {
  return { rpID: req.hostname, origin: `${req.protocol}://${req.get("host")}` };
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
app.use(express.json({ limit: "20mb" }));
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
    setSessionCookie(res);
    return res.redirect("/");
  }
  loginAttempts.get(ip).push(Date.now());
  res.status(401).type("html").send(LOGIN_HTML.replace("{{ERROR}}", "Falsches Passwort."));
});

app.post("/logout", (req, res) => {
  res.setHeader("Set-Cookie", `${COOKIE_NAME}=; Path=/; Max-Age=0; HttpOnly; SameSite=Lax`);
  res.redirect("/login");
});

// Browser-Bibliothek für Passkeys (öffentlich, wird auf der Login-Seite gebraucht)
app.get("/webauthn.js", (req, res) => {
  res.sendFile(path.join(ROOT, "node_modules/@simplewebauthn/browser/dist/bundle/index.umd.min.js"));
});

// Gibt es schon einen Passkey? (für den Button auf der Login-Seite)
app.get("/webauthn/status", async (req, res, next) => {
  try {
    const { rows } = await pool.query("SELECT count(*)::int AS n FROM passkeys");
    res.json({ hasPasskey: rows[0].n > 0 });
  } catch (e) { next(e); }
});

// Anmelden mit Passkey — Schritt 1: Challenge
app.post("/webauthn/login/options", async (req, res, next) => {
  try {
    const { rpID } = rpFor(req);
    const { rows } = await pool.query("SELECT id, transports FROM passkeys");
    const options = await generateAuthenticationOptions({
      rpID,
      userVerification: "preferred",
      allowCredentials: rows.map(r => ({ id: r.id, transports: r.transports || undefined }))
    });
    storeChallenge(res, options.challenge);
    res.json(options);
  } catch (e) { next(e); }
});

// Anmelden mit Passkey — Schritt 2: Antwort prüfen, Session setzen
app.post("/webauthn/login/verify", async (req, res, next) => {
  try {
    const expectedChallenge = takeChallenge(req);
    if (!expectedChallenge) return res.status(400).json({ error: "Anmeldung abgelaufen, bitte nochmals." });
    const body = req.body || {};
    const { rows } = await pool.query("SELECT * FROM passkeys WHERE id = $1", [body.id]);
    if (!rows.length) return res.status(400).json({ error: "Passkey unbekannt." });
    const pk = rows[0];
    const { rpID, origin } = rpFor(req);
    const result = await verifyAuthenticationResponse({
      response: body,
      expectedChallenge,
      expectedOrigin: origin,
      expectedRPID: rpID,
      credential: {
        id: pk.id,
        publicKey: new Uint8Array(pk.public_key),
        counter: Number(pk.counter),
        transports: pk.transports || undefined
      }
    });
    if (!result.verified) return res.status(401).json({ error: "Passkey ungültig." });
    await pool.query("UPDATE passkeys SET counter = $1, last_used = now() WHERE id = $2",
      [result.authenticationInfo.newCounter, pk.id]);
    setSessionCookie(res, [clearChallengeCookie]);
    res.json({ ok: true });
  } catch (e) {
    console.warn("Passkey-Login fehlgeschlagen:", e.message);
    res.status(400).json({ error: "Passkey-Anmeldung fehlgeschlagen." });
  }
});

// Ab hier: nur mit Login
app.use((req, res, next) => {
  if (isAuthed(req)) return next();
  if (req.path.startsWith("/api/") || req.path.startsWith("/webauthn/")) return res.status(401).json({ error: "Nicht angemeldet" });
  return res.redirect("/login");
});

// ── API: Songs ─────────────────────────────────────────────────────────
app.get("/api/songs", async (req, res, next) => {
  try {
    const { rows } = await pool.query("SELECT entry FROM songs WHERE deleted_at IS NULL ORDER BY updated_at DESC");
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
    await backup.saveSongVersion(pool, name, entry, "Änderung");
    await pool.query(
      `INSERT INTO songs (name, entry, updated_at, deleted_at) VALUES ($1, $2, now(), NULL)
       ON CONFLICT (name) DO UPDATE SET entry = EXCLUDED.entry, updated_at = now(), deleted_at = NULL`,
      [name, entry]
    );
    res.json({ ok: true });
  } catch (e) { next(e); }
});

app.delete("/api/songs/:name", async (req, res, next) => {
  try {
    // In den Papierkorb (30 Tage), nicht endgültig löschen
    await pool.query("UPDATE songs SET deleted_at = now() WHERE name = $1 AND deleted_at IS NULL", [req.params.name]);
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
    await backup.saveKvVersion(pool, "setlists", req.body);
    await pool.query(
      `INSERT INTO kv (key, value, updated_at) VALUES ('setlists', $1, now())
       ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`,
      [JSON.stringify(req.body)]
    );
    res.json({ ok: true });
  } catch (e) { next(e); }
});

// ── API: Groove-Presets ────────────────────────────────────────────────
app.get("/api/grooves", async (req, res, next) => {
  try {
    const { rows } = await pool.query("SELECT value FROM kv WHERE key = 'grooves'");
    res.json(rows[0]?.value ?? []);
  } catch (e) { next(e); }
});

app.put("/api/grooves", async (req, res, next) => {
  try {
    if (!Array.isArray(req.body)) return res.status(400).json({ error: "Ungültig" });
    await backup.saveKvVersion(pool, "grooves", req.body);
    await pool.query(
      `INSERT INTO kv (key, value, updated_at) VALUES ('grooves', $1, now())
       ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`,
      [JSON.stringify(req.body)]
    );
    res.json({ ok: true });
  } catch (e) { next(e); }
});

// ── Backup ─────────────────────────────────────────────────────────────
app.get("/backup", (req, res) => res.sendFile(path.join(ROOT, "public", "backup.html")));

app.get("/api/backup/status", async (req, res, next) => {
  try {
    const st = await backup.getState();
    const cfg = backup.offsiteConfig();
    const counts = (await pool.query(`SELECT
        (SELECT count(*) FROM songs WHERE deleted_at IS NULL)::int AS songs,
        (SELECT count(*) FROM songs WHERE deleted_at IS NOT NULL)::int AS trash,
        (SELECT count(*) FROM song_versions)::int AS versions,
        (SELECT count(*) FROM backups)::int AS snapshots`)).rows[0];
    const snaps = (await pool.query(
      "SELECT id, created_at, reason, jsonb_array_length(snapshot->'songs') AS songs FROM backups ORDER BY created_at DESC")).rows;
    res.json({ state: st, offsite: cfg, counts, snapshots: snaps,
               keepVersions: backup.KEEP_VERSIONS, trashDays: backup.TRASH_DAYS });
  } catch (e) { next(e); }
});

app.post("/api/backup/run", async (req, res, next) => {
  try { res.json(await backup.runBackup("Manuell")); } catch (e) { next(e); }
});

app.get("/api/backup/export", async (req, res, next) => {
  try {
    const snap = await backup.buildSnapshot();
    const day = snap.created_at.slice(0, 10);
    res.setHeader("Content-Disposition", `attachment; filename="DrumChartBuilder_Backup_${day}.json"`);
    res.type("application/json").send(JSON.stringify(snap, null, 2));
  } catch (e) { next(e); }
});

app.get("/api/backup/snapshots/:id", async (req, res, next) => {
  try {
    const { rows } = await pool.query("SELECT created_at, snapshot FROM backups WHERE id = $1", [req.params.id]);
    if (!rows.length) return res.status(404).json({ error: "Nicht gefunden" });
    const day = new Date(rows[0].created_at).toISOString().slice(0, 10);
    res.setHeader("Content-Disposition", `attachment; filename="DrumChartBuilder_Backup_${day}_${req.params.id}.json"`);
    res.type("application/json").send(JSON.stringify(rows[0].snapshot, null, 2));
  } catch (e) { next(e); }
});

app.post("/api/backup/restore", async (req, res) => {
  try {
    const { snapshot, snapshotId, mode } = req.body || {};
    let snap = snapshot;
    if (!snap && snapshotId) {
      const { rows } = await pool.query("SELECT snapshot FROM backups WHERE id = $1", [snapshotId]);
      if (!rows.length) return res.status(404).json({ error: "Snapshot nicht gefunden" });
      snap = rows[0].snapshot;
    }
    const r = await backup.restoreSnapshot(snap, mode === "replace" ? "replace" : "merge");
    res.json({ ok: true, ...r });
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
});

// Versionsverlauf pro Song
app.get("/api/songs/:name/versions", async (req, res, next) => {
  try {
    const { rows } = await pool.query(
      `SELECT id, saved_at, reason, entry->>'savedAt' AS saved_label,
              jsonb_array_length(COALESCE(entry->'data'->'sections','[]'::jsonb)) AS sections
       FROM song_versions WHERE name = $1 ORDER BY saved_at DESC, id DESC`, [req.params.name]);
    res.json(rows);
  } catch (e) { next(e); }
});

app.post("/api/songs/:name/versions/:id/restore", async (req, res, next) => {
  try {
    const { rows } = await pool.query("SELECT entry FROM song_versions WHERE id = $1 AND name = $2", [req.params.id, req.params.name]);
    if (!rows.length) return res.status(404).json({ error: "Version nicht gefunden" });
    const entry = { ...rows[0].entry, name: req.params.name, savedAt: new Date().toLocaleString("de-CH") };
    await backup.saveSongVersion(pool, req.params.name, entry, "Vor Wiederherstellung");
    await pool.query(
      `INSERT INTO songs (name, entry, updated_at, deleted_at) VALUES ($1, $2, now(), NULL)
       ON CONFLICT (name) DO UPDATE SET entry = EXCLUDED.entry, updated_at = now(), deleted_at = NULL`,
      [req.params.name, entry]);
    res.json({ ok: true });
  } catch (e) { next(e); }
});

// Papierkorb
app.get("/api/trash", async (req, res, next) => {
  try {
    const { rows } = await pool.query(
      "SELECT name, deleted_at FROM songs WHERE deleted_at IS NOT NULL ORDER BY deleted_at DESC");
    res.json(rows);
  } catch (e) { next(e); }
});

app.post("/api/trash/:name/restore", async (req, res, next) => {
  try {
    await pool.query("UPDATE songs SET deleted_at = NULL, updated_at = now() WHERE name = $1", [req.params.name]);
    res.json({ ok: true });
  } catch (e) { next(e); }
});

// ── Passkeys verwalten (nur angemeldet) ────────────────────────────────
app.get("/passkeys", (req, res) => res.sendFile(path.join(ROOT, "public", "passkeys.html")));

app.get("/api/passkeys", async (req, res, next) => {
  try {
    const { rows } = await pool.query(
      "SELECT id, label, created_at, last_used FROM passkeys ORDER BY created_at");
    res.json(rows);
  } catch (e) { next(e); }
});

app.delete("/api/passkeys/:id", async (req, res, next) => {
  try {
    await pool.query("DELETE FROM passkeys WHERE id = $1", [req.params.id]);
    res.json({ ok: true });
  } catch (e) { next(e); }
});

app.post("/webauthn/register/options", async (req, res, next) => {
  try {
    const { rpID } = rpFor(req);
    const { rows } = await pool.query("SELECT id, transports FROM passkeys");
    const options = await generateRegistrationOptions({
      rpName: "Drum Chart Builder",
      rpID,
      userName: "Bruno",
      userDisplayName: "Bruno",
      userID: new TextEncoder().encode("dcb-owner"),
      attestationType: "none",
      excludeCredentials: rows.map(r => ({ id: r.id, transports: r.transports || undefined })),
      authenticatorSelection: { residentKey: "preferred", userVerification: "preferred" }
    });
    storeChallenge(res, options.challenge);
    res.json(options);
  } catch (e) { next(e); }
});

app.post("/webauthn/register/verify", async (req, res) => {
  try {
    const expectedChallenge = takeChallenge(req);
    if (!expectedChallenge) return res.status(400).json({ error: "Einrichtung abgelaufen, bitte nochmals." });
    const { rpID, origin } = rpFor(req);
    const { response, label } = req.body || {};
    const result = await verifyRegistrationResponse({
      response, expectedChallenge, expectedOrigin: origin, expectedRPID: rpID
    });
    if (!result.verified) return res.status(400).json({ error: "Passkey konnte nicht geprüft werden." });
    const c = result.registrationInfo.credential;
    await pool.query(
      `INSERT INTO passkeys (id, public_key, counter, transports, label)
       VALUES ($1, $2, $3, $4, $5) ON CONFLICT (id) DO NOTHING`,
      [c.id, Buffer.from(c.publicKey), c.counter, JSON.stringify(c.transports || []),
       String(label || "Passkey").slice(0, 60)]
    );
    res.setHeader("Set-Cookie", clearChallengeCookie);
    res.json({ ok: true });
  } catch (e) {
    console.warn("Passkey-Einrichtung fehlgeschlagen:", e.message);
    res.status(400).json({ error: "Passkey-Einrichtung fehlgeschlagen." });
  }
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
  .then(() => {
    backup.startScheduler();
    app.listen(PORT, () => console.log(`🥁 Drum Chart Builder läuft auf Port ${PORT}`));
  })
  .catch(err => { console.error("❌ Datenbank-Init fehlgeschlagen:", err); process.exit(1); });
