// ═══════════════════════════════════════════════════════════════════════
//  Drum Chart Builder — Backup
//
//  Ebene 1: Versionsverlauf pro Song + Setlisten/Grooves, Papierkorb (Soft-Delete)
//  Ebene 2: täglicher Snapshot in der DB (14 Tage) + Offsite-Kopie in ein
//           PRIVATES GitHub-Repo (BACKUP_GITHUB_REPO, BACKUP_GITHUB_TOKEN)
//  Ebene 3: Export/Import als JSON-Datei (über die API, Seite /backup)
// ═══════════════════════════════════════════════════════════════════════

const KEEP_VERSIONS   = 30;   // Versionen pro Song / pro Setlisten- bzw. Groove-Stand
const KEEP_SNAPSHOTS  = 14;   // tägliche Snapshots in der DB
const TRASH_DAYS      = 30;   // Papierkorb
const SNAPSHOT_EVERY  = 20 * 60 * 60 * 1000; // spätestens alle 20 h

// Leerzeichen, Anführungszeichen und eine versehentlich mitkopierte URL entfernen
const clean     = v => String(v || "").trim().replace(/^["']|["']$/g, "").trim();
const GH_REPO   = clean(process.env.BACKUP_GITHUB_REPO)
                    .replace(/^https?:\/\/github\.com\//i, "").replace(/\.git$/i, "").replace(/\/+$/, ""); // "owner/repo"
const GH_TOKEN  = clean(process.env.BACKUP_GITHUB_TOKEN);
const GH_BRANCH = (process.env.BACKUP_GITHUB_BRANCH || "").trim();   // leer = Standard-Branch
const APP_REPO  = "bfluecki/drummer-chart-builder";                  // öffentlich → nie dorthin
const GH_API    = process.env.BACKUP_GITHUB_API || "https://api.github.com"; // nur für Tests überschreiben

function createBackup(pool) {

  async function initSchema() {
    await pool.query(`
      ALTER TABLE songs ADD COLUMN IF NOT EXISTS deleted_at TIMESTAMPTZ;
      CREATE TABLE IF NOT EXISTS song_versions (
        id        BIGSERIAL PRIMARY KEY,
        name      TEXT NOT NULL,
        entry     JSONB NOT NULL,
        saved_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
        reason    TEXT
      );
      CREATE INDEX IF NOT EXISTS song_versions_name ON song_versions (name, saved_at DESC);
      CREATE TABLE IF NOT EXISTS kv_versions (
        id        BIGSERIAL PRIMARY KEY,
        key       TEXT NOT NULL,
        value     JSONB NOT NULL,
        saved_at  TIMESTAMPTZ NOT NULL DEFAULT now()
      );
      CREATE TABLE IF NOT EXISTS backups (
        id          BIGSERIAL PRIMARY KEY,
        created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
        reason      TEXT,
        snapshot    JSONB NOT NULL
      );
    `);
  }

  // ── Ebene 1: Versionen ───────────────────────────────────────────────
  // Vor jeder Änderung den bisherigen Stand sichern (nur wenn er sich unterscheidet)
  async function saveSongVersion(client, name, newEntry, reason) {
    const { rows } = await client.query("SELECT entry FROM songs WHERE name = $1", [name]);
    if (!rows.length) return;
    const old = rows[0].entry;
    if (newEntry && JSON.stringify(stripMeta(old)) === JSON.stringify(stripMeta(newEntry))) return;
    await client.query("INSERT INTO song_versions (name, entry, reason) VALUES ($1, $2, $3)", [name, old, reason || "Änderung"]);
    await client.query(
      `DELETE FROM song_versions WHERE name = $1 AND id NOT IN
         (SELECT id FROM song_versions WHERE name = $1 ORDER BY saved_at DESC, id DESC LIMIT $2)`,
      [name, KEEP_VERSIONS]);
  }
  function stripMeta(e) { const c = { ...(e || {}) }; delete c.savedAt; return c; }

  async function saveKvVersion(client, key, newValue) {
    const { rows } = await client.query("SELECT value FROM kv WHERE key = $1", [key]);
    if (!rows.length) return;
    if (JSON.stringify(rows[0].value) === JSON.stringify(newValue)) return;
    await client.query("INSERT INTO kv_versions (key, value) VALUES ($1, $2)", [key, JSON.stringify(rows[0].value)]);
    await client.query(
      `DELETE FROM kv_versions WHERE key = $1 AND id NOT IN
         (SELECT id FROM kv_versions WHERE key = $1 ORDER BY saved_at DESC, id DESC LIMIT $2)`,
      [key, KEEP_VERSIONS]);
  }

  // ── Snapshot (alles ausser Passkeys) ─────────────────────────────────
  async function buildSnapshot() {
    const songs = await pool.query("SELECT entry FROM songs WHERE deleted_at IS NULL ORDER BY name");
    const kv    = await pool.query("SELECT key, value FROM kv WHERE key IN ('setlists','grooves')");
    const get   = k => kv.rows.find(r => r.key === k)?.value;
    return {
      app: "drum-chart-builder",
      format: 1,
      created_at: new Date().toISOString(),
      songs: songs.rows.map(r => r.entry),
      setlists: get("setlists") ?? {},
      grooves: get("grooves") ?? []
    };
  }

  async function storeLocalSnapshot(reason) {
    const snap = await buildSnapshot();
    await pool.query("INSERT INTO backups (reason, snapshot) VALUES ($1, $2)", [reason, JSON.stringify(snap)]);
    await pool.query(
      `DELETE FROM backups WHERE id NOT IN (SELECT id FROM backups ORDER BY created_at DESC LIMIT $1)`,
      [KEEP_SNAPSHOTS]);
    return snap;
  }

  // ── Ebene 2: Offsite in privates GitHub-Repo ─────────────────────────
  function offsiteConfig() {
    if (!GH_REPO || !GH_TOKEN) return { enabled: false, reason: "Nicht eingerichtet (BACKUP_GITHUB_REPO / BACKUP_GITHUB_TOKEN fehlen)" };
    if (GH_REPO.toLowerCase() === APP_REPO) return { enabled: false, reason: "BACKUP_GITHUB_REPO darf nicht das öffentliche App-Repo sein" };
    if (!/^[\w.-]+\/[\w.-]+$/.test(GH_REPO)) return { enabled: false, reason: "BACKUP_GITHUB_REPO muss die Form owner/repo haben" };
    return { enabled: true, repo: GH_REPO };
  }

  async function gh(pathname, opts = {}) {
    const r = await fetch(`${GH_API}/repos/${GH_REPO}${pathname}`, {
      ...opts,
      headers: {
        Authorization: `Bearer ${GH_TOKEN}`,
        Accept: "application/vnd.github+json",
        "X-GitHub-Api-Version": "2022-11-28",
        "User-Agent": "drum-chart-builder-backup",
        ...(opts.body ? { "Content-Type": "application/json" } : {})
      }
    });
    return r;
  }

  // Genauere Ursache, wenn das Repo nicht erreichbar ist
  async function diagnose(status) {
    const tokInfo = `Token: ${GH_TOKEN.slice(0, 11)}… (${GH_TOKEN.length} Zeichen)`;
    if (!GH_TOKEN.startsWith("github_pat_") && !GH_TOKEN.startsWith("ghp_")) {
      return `Token sieht nicht wie ein GitHub-Token aus (${tokInfo}). Er muss mit github_pat_ beginnen.`;
    }
    try {
      const r = await fetch(`${GH_API}/user`, { headers: {
        Authorization: `Bearer ${GH_TOKEN}`, Accept: "application/vnd.github+json",
        "X-GitHub-Api-Version": "2022-11-28", "User-Agent": "drum-chart-builder-backup" } });
      if (r.status === 401) return `Token ungültig oder unvollständig kopiert (${tokInfo}). Neu kopieren bzw. neu erstellen.`;
      if (r.ok) {
        const login = (await r.json()).login;
        return `Token ist gültig (Konto ${login}), sieht das Repo «${GH_REPO}» aber nicht (GitHub ${status}). ` +
               `Entweder ist beim Token unter «Repository access» das Repo nicht ausgewählt, ` +
               `oder der Name in BACKUP_GITHUB_REPO stimmt nicht exakt` +
               (login && login.toLowerCase() !== GH_REPO.split("/")[0].toLowerCase() ? ` (dein Konto heisst ${login})` : "") + ".";
      }
    } catch {}
    return `Backup-Repo «${GH_REPO}» nicht erreichbar (GitHub ${status}). ${tokInfo}. Token und Repo-Name prüfen.`;
  }

  async function ghPutFile(filePath, text, message) {
    const ref = GH_BRANCH ? `?ref=${encodeURIComponent(GH_BRANCH)}` : "";
    let sha;
    const g = await gh(`/contents/${filePath}${ref}`);
    if (g.ok) sha = (await g.json()).sha;
    else if (g.status !== 404) throw new Error(`GitHub ${g.status} beim Lesen von ${filePath}`);
    const body = { message, content: Buffer.from(text, "utf8").toString("base64") };
    if (sha) body.sha = sha;
    if (GH_BRANCH) body.branch = GH_BRANCH;
    const r = await gh(`/contents/${filePath}`, { method: "PUT", body: JSON.stringify(body) });
    if (!r.ok) throw new Error(`GitHub ${r.status}: ${(await r.text()).slice(0, 200)}`);
  }

  async function pushOffsite(snap) {
    const cfg = offsiteConfig();
    if (!cfg.enabled) throw new Error(cfg.reason);
    // Sicherheit: nur in ein privates Repo schreiben
    const info = await gh("");
    if (!info.ok) throw new Error(await diagnose(info.status));
    const repo = await info.json();
    if (!repo.private) throw new Error("Backup-Repo ist öffentlich – aus Datenschutzgründen abgebrochen. Bitte auf «Private» stellen.");

    const text = JSON.stringify(snap, null, 2);
    const day  = snap.created_at.slice(0, 10);
    const msg  = `Backup ${day} · ${snap.songs.length} Songs`;
    await ghPutFile(`backups/${day.slice(0, 4)}/${day}.json`, text, msg);
    await ghPutFile("backups/latest.json", text, msg);
  }

  // ── Zustand / täglicher Job ──────────────────────────────────────────
  async function getState() {
    const { rows } = await pool.query("SELECT value FROM kv WHERE key = 'backup_state'");
    return rows[0]?.value || {};
  }
  async function setState(patch) {
    const st = { ...(await getState()), ...patch };
    await pool.query(
      `INSERT INTO kv (key, value, updated_at) VALUES ('backup_state', $1, now())
       ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`,
      [JSON.stringify(st)]);
    return st;
  }

  async function runBackup(reason = "Täglich") {
    const snap = await storeLocalSnapshot(reason);
    const now  = new Date().toISOString();
    await setState({ lastLocal: now, lastSongs: snap.songs.length });
    const cfg = offsiteConfig();
    if (!cfg.enabled) { await setState({ lastOffsiteResult: cfg.reason }); return { local: true, offsite: false, message: cfg.reason }; }
    try {
      await pushOffsite(snap);
      await setState({ lastOffsite: now, lastOffsiteResult: "OK" });
      return { local: true, offsite: true, message: "OK" };
    } catch (e) {
      console.error("Offsite-Backup fehlgeschlagen:", e.message);
      await setState({ lastOffsiteResult: "Fehler: " + e.message, lastOffsiteError: now });
      return { local: true, offsite: false, message: e.message };
    }
  }

  async function housekeeping() {
    await pool.query(`DELETE FROM songs WHERE deleted_at IS NOT NULL AND deleted_at < now() - ($1 || ' days')::interval`, [String(TRASH_DAYS)]);
  }

  async function tick() {
    try {
      const st = await getState();
      const last = st.lastLocal ? Date.parse(st.lastLocal) : 0;
      if (Date.now() - last > SNAPSHOT_EVERY) {
        const r = await runBackup("Täglich");
        console.log(`💾 Backup: lokal ok, offsite ${r.offsite ? "ok" : "– " + r.message}`);
      }
      await housekeeping();
    } catch (e) { console.error("Backup-Job:", e.message); }
  }

  function startScheduler() {
    setTimeout(tick, 60 * 1000);              // kurz nach dem Start
    setInterval(tick, 60 * 60 * 1000);        // danach stündlich prüfen
  }

  // ── Ebene 3: Wiederherstellen ────────────────────────────────────────
  function validateSnapshot(s) {
    if (!s || typeof s !== "object" || s.app !== "drum-chart-builder" || !Array.isArray(s.songs)) {
      throw new Error("Keine gültige Drum-Chart-Builder-Sicherung");
    }
    s.songs.forEach(e => { if (!e || !e.name || !e.data) throw new Error("Sicherung enthält ungültige Songs"); });
  }

  // mode: "merge" = Songs aus der Sicherung übernehmen, andere bleiben
  //       "replace" = Stand exakt wie in der Sicherung (andere Songs → Papierkorb)
  async function restoreSnapshot(snap, mode) {
    validateSnapshot(snap);
    await storeLocalSnapshot("Vor Wiederherstellung");   // Sicherheitsnetz
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const names = new Set();
      for (const entry of snap.songs) {
        names.add(entry.name);
        await saveSongVersion(client, entry.name, entry, "Vor Wiederherstellung");
        const restored = { ...entry, savedAt: new Date().toLocaleString("de-CH") };
        await client.query(
          `INSERT INTO songs (name, entry, updated_at, deleted_at) VALUES ($1, $2, now(), NULL)
           ON CONFLICT (name) DO UPDATE SET entry = EXCLUDED.entry, updated_at = now(), deleted_at = NULL`,
          [entry.name, restored]);
      }
      if (mode === "replace") {
        const { rows } = await client.query("SELECT name FROM songs WHERE deleted_at IS NULL");
        for (const r of rows) if (!names.has(r.name)) {
          await client.query("UPDATE songs SET deleted_at = now() WHERE name = $1", [r.name]);
        }
      }
      for (const key of ["setlists", "grooves"]) {
        if (snap[key] === undefined) continue;
        if (mode !== "replace" && key === "grooves" && Array.isArray(snap.grooves)) {
          // zusammenführen nach Name
          const cur = (await client.query("SELECT value FROM kv WHERE key='grooves'")).rows[0]?.value || [];
          const byName = new Map(cur.map(g => [String(g.name).toLowerCase(), g]));
          snap.grooves.forEach(g => byName.set(String(g.name).toLowerCase(), g));
          snap = { ...snap, grooves: [...byName.values()] };
        }
        if (mode !== "replace" && key === "setlists") {
          const cur = (await client.query("SELECT value FROM kv WHERE key='setlists'")).rows[0]?.value || {};
          snap = { ...snap, setlists: { ...cur, ...snap.setlists } };
        }
        await saveKvVersion(client, key, snap[key]);
        await client.query(
          `INSERT INTO kv (key, value, updated_at) VALUES ($1, $2, now())
           ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`,
          [key, JSON.stringify(snap[key])]);
      }
      await client.query("COMMIT");
      return { songs: snap.songs.length };
    } catch (e) {
      await client.query("ROLLBACK");
      throw e;
    } finally {
      client.release();
    }
  }

  return {
    initSchema, saveSongVersion, saveKvVersion, buildSnapshot, runBackup, restoreSnapshot,
    validateSnapshot, startScheduler, getState, offsiteConfig, KEEP_VERSIONS, TRASH_DAYS
  };
}

module.exports = { createBackup };
