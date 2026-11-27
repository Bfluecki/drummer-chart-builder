# Backup-Konzept · Drum Chart Builder

## Warum

Railway-Volume-Backups gibt es nur im Pro-Plan, und sie liegen im selben Projekt und in derselben Region wie die Datenbank. Wird das Volume gelöscht, sind auch seine Backups weg. Deshalb sichert die App selbst, und zwar auf drei Ebenen nach der 3-2-1-Regel: 3 Kopien, 2 Orte, 1 ausserhalb von Railway.

## Die drei Ebenen

| Ebene | Schützt vor | Was | Aufbewahrung |
|---|---|---|---|
| 1 · Versionen und Papierkorb | Überschreiben (z.B. Re-Import), versehentliches Löschen | Vor jeder Änderung wird der alte Stand gespeichert. Gelöschte Songs kommen in den Papierkorb. | 30 Versionen pro Song, Papierkorb 30 Tage |
| 2 · Tägliches Backup | Verlust der Datenbank, Fehler beim Deploy, Railway-Ausfall | Täglicher Snapshot in der DB **und** als Datei im privaten GitHub-Repo | 14 Snapshots in der DB, auf GitHub unbegrenzt mit voller Historie |
| 3 · Sicherungsdatei | Alles, unabhängig von Server und GitHub | JSON-Download, z.B. in iCloud ablegen | selbst verwaltet |

Zusätzlich hat jedes Gerät seine Songs lokal im Browser.

**Inhalt einer Sicherung:** alle Songs mit Form, Akkorden, Drum Lines und Ablauf, dazu Setlisten und Groove-Presets.
**Nicht enthalten:** Passkeys (sie gelten pro Domain und werden einfach neu eingerichtet) und Passwörter.

## Einrichtung des täglichen GitHub-Backups (einmalig)

1. **Privates Repo anlegen:** auf GitHub z.B. `drum-chart-backups`, Sichtbarkeit **Private**.
   Nicht das App-Repo verwenden, denn das ist öffentlich. Die App verweigert öffentliche Repos.
2. **Token erstellen:** GitHub → Settings → Developer settings → *Fine-grained tokens* → *Generate new token*
   - Repository access: *Only select repositories* → `drum-chart-backups`
   - Permissions → Repository → **Contents: Read and write**
   - Ablaufdatum wählen, z.B. 1 Jahr, und in den Kalender eintragen, wann er erneuert werden muss
3. **Railway-Variablen setzen** beim App-Service unter *Variables*:
   - `BACKUP_GITHUB_REPO` = `Bfluecki/drum-chart-backups`
   - `BACKUP_GITHUB_TOKEN` = der Token aus Schritt 2
4. **Deploy**, dann in der App **/backup** öffnen und auf «Backup jetzt erstellen» klicken. Der Status muss «✓ Offsite-Backup …» zeigen.

Das Backup läuft danach automatisch spätestens alle 20 Stunden. Im Repo entstehen
`backups/2026/2026-11-27.json` (eine Datei pro Tag) und `backups/latest.json`.

## Fehlerbehebung

Die Seite /backup zeigt die genaue Ursache an:

| Meldung | Lösung |
|---|---|
| «Token ist gültig …, sieht das Repo aber nicht» | GitHub → Settings → Developer settings → Fine-grained tokens → Token → **Edit** → *Repository access*: «Only select repositories» → `drum-chart-backups` wählen. *Permissions*: Contents = Read and write → **Update**. Token-Wert bleibt gleich. (So war es bei der Ersteinrichtung am 27.11.2026: Der Token hatte noch keinen Repo-Zugriff.) |
| «Token ungültig oder unvollständig kopiert» | Neuen Token erstellen, mit dem Kopier-Symbol kopieren und in Railway bei `BACKUP_GITHUB_TOKEN` ersetzen |
| «Backup-Repo ist öffentlich» | Repo → Settings → Change visibility → Private |

Nicht auf «Regenerate token» klicken, ausser der Token soll bewusst ersetzt werden. Danach muss der neue Wert in Railway eingetragen werden.

## Wiederherstellen

Alles läuft über die Seite **/backup**, in der App erreichbar unter Songs → Footer → «💾 Backup»:

- **Einen Song zurücksetzen:** «Versionen eines Songs» → Song wählen → Stand wählen → Wiederherstellen
- **Gelöschten Song zurückholen:** «Papierkorb» → Zurückholen
- **Ganzen Stand zurückholen:** «Wiederherstellen» → Snapshot oder Datei wählen (z.B. aus dem GitHub-Repo heruntergeladen)
  - *Zusammenführen:* Songs aus der Sicherung übernehmen, andere behalten
  - *Ersetzen:* exakt der Stand der Sicherung, andere Songs kommen in den Papierkorb

Vor jeder Wiederherstellung wird der aktuelle Stand automatisch als Snapshot gesichert. Danach die App neu öffnen, dann übernimmt sie den Stand auf allen Geräten.

**Notfall, Datenbank komplett verloren:** In Railway eine neue Postgres-Datenbank anlegen und `DATABASE_URL` neu verknüpfen. Dann mit dem Passwort anmelden und auf /backup die neueste Datei aus dem GitHub-Repo (`backups/latest.json`) mit «Ersetzen» einspielen. Zum Schluss die Passkeys neu einrichten.

## Empfehlung

- **Einmal pro Quartal eine Wiederherstellungs-Probe:** einen Testsong ändern, über «Versionen» zurücksetzen, danach den Status auf /backup prüfen.
- **Vor grösseren Umbauten oder Gigs:** auf /backup «Sicherung herunterladen» und die Datei in iCloud ablegen.
