# Drum Chart Builder auf Railway

Die App läuft als Node/Express-Server mit Postgres-Datenbank. Das Frontend ist weiterhin die `index.html` (PWA, funktioniert offline). Songs und Setlisten werden statt auf GitHub in der Datenbank gespeichert.

## Aufbau

| Datei | Zweck |
|---|---|
| `server.js` | Backend: Login, API für Songs/Setlisten, liefert die App aus |
| `public/login.html` | Login-Seite (Passkey oder Passwort) |
| `public/passkeys.html` | Passkeys verwalten (`/passkeys`) |
| `index.html` | App. Erkennt über `window.DCB_SERVER`, dass sie mit dem Server synct |
| `sw.js` | Service Worker (API und Login werden nie gecacht) |
| `railway.json` | Start-Befehl und Healthcheck für Railway |
| `backup.js` | Versionen, Papierkorb, tägliche Snapshots, GitHub-Offsite-Backup (siehe BACKUP.md) |

Beim ersten Start werden die Songs aus `songs/` und `setlists.json` einmalig in die Datenbank importiert.

Die GitHub-Pages-Version funktioniert unverändert weiter.

## Anmeldung

- **Passkey** (Touch ID / Face ID): unter `/passkeys` einrichten, oder in der App unter Songs → Footer → «🔑 Passkeys». Synchronisiert über den iCloud-Schlüsselbund.
- **Passwort** (`APP_PASSWORD`): für die erste Anmeldung und als Notzugang.

Passkeys sind an die Domain gebunden. Wechselt die Railway-Domain (z.B. auf eine eigene Domain), muss der Passkey neu eingerichtet werden.

## Umgebungsvariablen

| Variable | Wert |
|---|---|
| `DATABASE_URL` | `${{Postgres.DATABASE_URL}}` (Referenz auf die Railway-Datenbank) |
| `APP_PASSWORD` | Dein Login-Passwort |
| `SESSION_SECRET` | Langer Zufallsstring (signiert das Login-Cookie, 1 Jahr gültig) |
| `BACKUP_GITHUB_REPO` | Optional: privates Repo für das tägliche Backup, z.B. `Bfluecki/drum-chart-backups` |
| `BACKUP_GITHUB_TOKEN` | Optional: Fine-grained Token mit «Contents: Read and write» nur für dieses Repo |

## API

Alle Routen erfordern Login.

- `GET /api/songs` – alle Songs
- `PUT /api/songs/:name` – Song speichern (`{ name, savedAt, data }`)
- `DELETE /api/songs/:name` – Song löschen
- `GET /api/setlists` / `PUT /api/setlists` – alle Setlisten als Objekt
- `GET /api/grooves` / `PUT /api/grooves` – eigene Groove-Presets (Liste)
- `GET /health` – Healthcheck (ohne Login)
- Backup: `GET /api/backup/status`, `POST /api/backup/run`, `GET /api/backup/export`, `POST /api/backup/restore`, Versionen `GET /api/songs/:name/versions`, Papierkorb `GET /api/trash` – siehe BACKUP.md

## Lokal starten

```bash
npm install
DATABASE_URL=postgres://user:pass@localhost/dcb APP_PASSWORD=test npm start
# → http://localhost:3000
```
