// Drei-Wege-Zusammenführung für den Cloud-Abgleich. Rein (kein DOM, kein
// localStorage, kein Netz), damit sie offline in Node testbar ist
// (scripts/test-sync-merge.js).
//
//   base   = letzter gemeinsamer Stand von Gerät und Cloud
//   ours   = Stand auf diesem Gerät
//   theirs = Stand der Cloud (oder eines anderen Tabs)
//
// Leitlinie: im Zweifel nichts verlieren. Haben beide Seiten dasselbe Feld
// geändert, gewinnt dieses Gerät; Bearbeiten schlägt Löschen.
(function (root) {
  // Schlüsselreihenfolge spielt keine Rolle: Postgres (jsonb) sortiert um.
  function canonical(value) {
    if (Array.isArray(value)) {
      return '[' + value.map(function (v) { return canonical(v === undefined ? null : v); }).join(',') + ']';
    }
    if (value && typeof value === 'object') {
      return '{' + Object.keys(value).filter(function (k) { return value[k] !== undefined; }).sort()
        .map(function (k) { return JSON.stringify(k) + ':' + canonical(value[k]); }).join(',') + '}';
    }
    return value === undefined ? 'undefined' : JSON.stringify(value);
  }

  function same(a, b) { return canonical(a) === canonical(b); }

  function isObject(v) { return !!v && typeof v === 'object' && !Array.isArray(v); }

  function mergeValue(base, ours, theirs) {
    if (same(ours, base)) return theirs;
    if (same(theirs, base) || same(ours, theirs)) return ours;
    if (isObject(ours) && isObject(theirs)) {
      return mergeObject(isObject(base) ? base : {}, ours, theirs);
    }
    // Eine Seite hat entfernt, die andere geändert: der geänderte Wert bleibt.
    return ours === undefined ? theirs : ours;
  }

  function mergeObject(base, ours, theirs, skipKey) {
    var out = {};
    new Set(Object.keys(theirs).concat(Object.keys(ours))).forEach(function (k) {
      if (k === skipKey || k === '__proto__') return;
      var v = mergeValue(base[k], ours[k], theirs[k]);
      if (v !== undefined) out[k] = v;
    });
    return out;
  }

  // Doppelte IDs dürfen keinen Eintrag verschlucken → laufende Nummer im Schlüssel.
  function indexById(list) {
    var seen = new Map();
    var out = new Map();
    list.forEach(function (entry) {
      var n = seen.get(entry.id) || 0;
      seen.set(entry.id, n + 1);
      out.set(JSON.stringify([entry.id, n]), entry);
    });
    return out;
  }

  function mergeEntries(base, ours, theirs, onBandsMerged) {
    var b = indexById(base), o = indexById(ours), t = indexById(theirs);
    var out = [];
    t.forEach(function (theirEntry, key) {
      var ourEntry = o.get(key), baseEntry = b.get(key);
      if (!ourEntry) {
        // Hier gelöscht: nur wirksam, wenn die Gegenseite nichts geändert hat.
        if (!baseEntry || !same(theirEntry, baseEntry)) out.push(theirEntry);
        return;
      }
      var merged = mergeValue(baseEntry, ourEntry, theirEntry);
      if (onBandsMerged && !same(merged.bands, ourEntry.bands) && !same(merged.bands, theirEntry.bands)) {
        merged = Object.assign({}, merged);
        onBandsMerged(merged);
      }
      out.push(merged);
    });
    o.forEach(function (ourEntry, key) {
      if (t.has(key)) return;
      var baseEntry = b.get(key);
      if (!baseEntry || !same(ourEntry, baseEntry)) out.push(ourEntry);
    });
    return out;
  }

  // onBandsMerged(entry): Abgeleitete Felder neu berechnen, wenn das Ergebnis
  // Bände beider Seiten enthält.
  function mergeCollections(base, ours, theirs, onBandsMerged) {
    if (same(ours, base)) return theirs;
    if (same(theirs, base) || same(ours, theirs)) return ours;
    var out = mergeObject(base, ours, theirs, 'm');
    out.m = mergeEntries(base.m || [], ours.m || [], theirs.m || [], onBandsMerged);
    return out;
  }

  var api = { same: same, mergeCollections: mergeCollections };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.MangaTrackerSyncMerge = api;
})(typeof window !== 'undefined' ? window : globalThis);
