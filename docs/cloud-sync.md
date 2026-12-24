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
bei wiederhergestellter Verbindung und nach einem Fehler alle 30 Sekunden. Ausnahme: Ist die Sammlung größer als 3 MB, lehnt die
Datenbank sie mit HTTP 413 ab. Die App meldet das und versucht es erst bei der nächsten Änderung
oder Rückkehr in die App erneut.

## Ältere Stände

Der Trigger `collections_keep_version` hebt bei jeder Änderung an `data` den vorherigen
Stand in `collection_versions` auf (Migration `20261224_phase90_collection_versions.sql`).
Behalten werden je Sammlung alle Stände der letzten 48 Stunden (höchstens 200) und der
letzte Stand jedes Tages für die 90 jüngsten Tage mit Änderungen, zusammen höchstens 40 MB
Speicher (Phase 92). Eine Sammlung in heutiger Größe erreicht diese Grenze nicht.

- **Lesen** nur angemeldet und nur die eigene Sammlung: `list_my_collection_versions()`
  und `get_my_collection_version(version_id)`. Die Tabelle selbst ist für `anon` und
  `authenticated` gesperrt, denn sie enthält private Felder wie Notizen.
- **Wiederherstellen** (Dashboard, „Ältere Stände") ist eine normale Änderung über den
  Abgleich. Der Stand davor wird dabei selbst aufgehoben, der Schritt ist also umkehrbar.
  Entweder kommen nur gelöschte Serien zurück oder der ganze Stand.
- Wird eine Sammlung gelöscht, verschwinden auch ihre älteren Stände.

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
