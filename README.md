# Project Hub

Lokale Übersicht über Code-Projekte. Zeigt Metadaten (Git, letzte Änderung, Stack, Dependencies) und startet per Klick die Befehle, die ein Projekt **selbst** definiert.

## Starten

`Project Hub.cmd` doppelklicken oder `npm start`. Läuft auf http://localhost:4777 (nur lokal erreichbar). Anderer Port: Umgebungsvariable `PORT`.

Keine Installation nötig, das Tool hat keine Dependencies. Voraussetzung ist nur Node 20 oder neuer. Beim Entwickeln am Hub selbst: `npm run dev` (startet den Server bei Änderungen neu, öffnet keinen Browser).

## Bedienung

- **Projekt hinzufügen:** „+ Ordner", Pfad eintippen oder „Durchsuchen …". Mit der Checkbox wird stattdessen jeder direkte Unterordner ein eigenes Projekt.
- **Karten** zeigen nur das Wichtigste: Stack, Git-Stand, letzte Änderung und die ersten vier Befehle. Laufende Befehle stehen immer vorn.
- **Detail-Panel** (Klick auf den Projektnamen, „Doku" oder „+N weitere"), schließen mit Esc:
  - *Übersicht*: voller Pfad, Branch, letzter Commit, „Aus der Liste entfernen".
  - *Befehle*: alle Befehle mit vollem Wortlaut und Beschreibung, Starten/Stoppen, ab sieben Befehlen mit Filter.
  - *Doku*: Markdown-Dateien aus dem Projekt-Root und aus `docs/` (README zuerst), direkt gerendert. Links zwischen diesen Dateien öffnen im Panel.
  - *Pakete*: Dependencies aus `package.json`, `Cargo.toml` und `requirements.txt`.
- Die Adresse merkt sich Projekt und Tab (`#/<id>/<tab>`), ein Reload landet wieder an derselben Stelle.
- **Ausgabe** laufender Befehle erscheint unten, ein Tab pro Befehl.

## Wie ein Projekt Befehle bereitstellt

Das Tool kennt keine projektspezifische Logik. Es liest zwei Quellen im Projekt-Root:

1. **`package.json` → `scripts`**: jedes Script wird ein Button (`npm|pnpm|yarn|bun run <name>`, je nach Lockfile).
2. **`devhub.json`** (optional): für Projekte ohne `package.json` oder für zusätzliche Befehle.

```json
{
  "name": "Mein Projekt",
  "description": "Kurzbeschreibung",
  "tags": ["desktop", "wip"],
  "commands": [
    { "id": "dev", "label": "Dev-Mode", "run": "cargo run", "longRunning": true },
    { "id": "build", "label": "Build", "run": "cargo build --release", "description": "Release-Build" },
    { "id": "ui", "label": "UI", "run": "npm run dev", "cwd": "frontend" }
  ]
}
```

Alle Felder außer `run` sind optional. `cwd` ist relativ zum Projektordner. Ein Befehl in `devhub.json` mit derselben `id` wie ein package.json-Script ersetzt dieses.

## Sicherheit

- Server bindet nur an `127.0.0.1`, prüft Host- und Origin-Header.
- Die Oberfläche schickt nur Projekt- und Befehls-ID; der Befehl selbst wird bei jedem Start frisch aus dem Projekt gelesen. Freie Befehlseingabe gibt es nicht.
- Die Projektliste liegt in `data/projects.json`. Entfernen löscht nur den Listeneintrag.
