# Cloud-Abgleich

Ziel: Keine Änderung geht verloren, auch nicht offline, beim Schließen der App oder mit
mehreren Geräten und Tabs. Code: `src/app.js` (Ablauf), `src/sync-merge.js`
(Zusammenführung), `src/supabase.js` (Zugriff).

## Regeln

1. **Merken:** Jede Änderung wird sofort lokal gespeichert und als ungesendet markiert.
   Die Markierung bleibt, bis die Cloud das Schreiben bestätigt hat.
2. **Nie blind schreiben:** Geschrieben wird nur mit der Bedingung `updated_at = bekannte
   Version`. Der Trigger `collections_touch_updated_at` setzt `updated_at` bei jedem
   Schreiben neu. Passt die Version nicht, wird geladen, zusammengeführt und neu versucht.
3. **Zusammenführen statt ersetzen:** Verglichen werden letzter gemeinsamer Stand, dieses
   Gerät und Cloud, je Serie, Feld und Band. Haben beide Seiten dasselbe Feld geändert,
   gewinnt dieses Gerät. Bearbeiten schlägt Löschen.
4. **Offener Bearbeiten-Dialog:** Solange er offen ist, wird kein Cloud-Stand übernommen.

Gesendet wird 1,5 Sekunden nach der letzten Änderung, beim Wechsel in den Hintergrund,
bei wiederhergestellter Verbindung und nach einem Fehler alle 30 Sekunden.

## localStorage

| Schlüssel | Inhalt |
|---|---|
| `mtDE` | aktueller Stand auf diesem Gerät |
| `mtSyncBase` | letzter gemeinsamer Stand mit der Cloud samt Version |
| `mtSyncDirty` | vorhanden, solange etwas ungesendet ist |

Beim Abmelden werden alle drei gelöscht. Ist dann noch etwas ungesendet, fragt die App vorher nach.

## Tests

- `node scripts/test-sync-merge.js` (läuft in CI)
- `node scripts/test-sync-browser-integration.js` (braucht Chromium)
