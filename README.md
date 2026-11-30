# Chess Assistant · Stockfish 19 (Chrome Extension)

Ruhige Chrome-Extension (Manifest V3 Side Panel) im Claude-Stil mit lokalem **Stockfish 19 WASM**, automatischer Schachbrett-Erkennung, interaktivem Anlern-Modus, Spielen gegen Stockfish und Spielauswertung.

## Features

- **4 Modi:** `Seite` (Auto-Sync mit Webseite), `Spielen` (gegen Stockfish Stufe 1–10 mit realistischer ELO/Bedenkzeit), `Analyse` (freies Brett) & `Aufbauen` (Stellungs-Editor).
- **Multi-Site & Iframe-Erkennung:** Chess.com / ChessKid, Lichess / PyChess / Chessable / Listudy (Chessground), ChessTempo, `cm-chessboard`, `[data-square]`-Bretter, 8×8-Tabellen, CSS-Grids sowie HTML5-`<canvas>`-Spiele (z. B. *Master Chess Multiplayer* inkl. verschachtelter Iframes).
- **Anlern-Modus & Zug-Korrektur:** Unbekannte DOM-/Sprite-/Canvas-Seiten interaktiv anklicken oder einrahmen, dauerhaft als Seiten-Profil speichern und verpasste/falsche Züge direkt korrigieren.
- **Spielauswertung & Transkripte:** Automatische Zwischenspeicherung beim Auf-/Zumachen, Partien-Archiv mit Zeit pro Zug, Stockfish-Bewertung, Eval-Graph, Genauigkeit sowie PGN-/JSON-Export.
- **Fair Play:** Während laufender Live-Partien auf Webseiten werden Züge nur mitgeschrieben (keine Live-Hilfe); Auswertung und Analyse schalten sich nach Spielende oder auf Analyse-Seiten frei.

## Installation in Chrome / Brave / Edge

1. Neueste `chess-assistant-extension.zip` unter **[Releases](https://github.com/Mailo037/chess-assistant-extension/releases/latest)** herunterladen und entpacken (oder direkt den Ordner `extension/` aus dem Repo verwenden).
2. `chrome://extensions` öffnen und oben rechts **Entwicklermodus** aktivieren.
3. Auf **„Entpackte Erweiterung laden“** klicken und den entpackten Ordner (mit `manifest.json`) auswählen.
4. Extension-Icon anklicken, um das Side Panel zu öffnen.

## Automatische Releases (GitHub Actions)

Jeder neue Versionstag (`v*`) oder ein manueller Start unter **Actions → Build & Release Extension ZIP** prüft automatisch `manifest.json`, führt alle Unit-Tests inkl. Stockfish 19 WASM aus, baut die `.zip` + `SHA256SUMS.txt` und veröffentlicht das Release:

```bash
git tag v2.0.1
git push origin v2.0.1
```

## Entwicklung & Tests

```bash
# Unit-Tests (FIDE-Regeln, Perft, Parser, Canvas-Diff, Stockfish 19 WASM)
node tests/verify.js

# Lokale Test-Vorschau starten (http://127.0.0.1:4173/)
node preview/server.js
```

## Lizenz

Enthält Stockfish 19 WASM (`extension/engine/STOCKFISH_LICENSE.txt`, GPL-3.0).
