#!/usr/bin/env node
'use strict';

/** Unit-Tests für src/sync-merge.js (Drei-Wege-Zusammenführung des Cloud-Abgleichs). */

const assert = require('assert');
const { same, mergeCollections } = require('../src/sync-merge.js');

let passed = 0;
function test(name, fn) { fn(); passed++; console.log('  ✓ ' + name); }
const s = (id, extra) => Object.assign({ id, title: id, bands: { 1: 'owned' }, notes: '' }, extra);
const c = (...m) => ({ schemaVersion: 3, m });
const ids = (db) => db.m.map((x) => x.id);

test('Gleichheit ignoriert die Schlüsselreihenfolge (jsonb sortiert um)', () => {
  assert.ok(same({ a: 1, b: { c: 2, d: 3 } }, { b: { d: 3, c: 2 }, a: 1 }));
  assert.ok(same({ a: 1, b: undefined }, { a: 1 }));
  assert.ok(!same([1, 2], [2, 1]));
});

test('Nur eine Seite geändert → deren Stand', () => {
  const base = c(s('a')), changed = c(s('a', { notes: 'x' }));
  assert.strictEqual(mergeCollections(base, changed, base), changed);
  assert.strictEqual(mergeCollections(base, base, changed), changed);
});

test('Änderungen an verschiedenen Serien, Feldern und Bänden bleiben alle erhalten', () => {
  const out = mergeCollections(
    c(s('a'), s('b')),
    c(s('a', { notes: 'hier' }), s('b', { bands: { 1: 'completed' } }), s('neu-hier')),
    c(s('a', { title: 'A2' }), s('b', { bands: { 1: 'owned', 2: 'owned' } }), s('neu-dort')));
  assert.deepStrictEqual(ids(out), ['a', 'b', 'neu-dort', 'neu-hier']);
  assert.strictEqual(out.m[0].notes, 'hier');
  assert.strictEqual(out.m[0].title, 'A2');
  assert.deepStrictEqual(out.m[1].bands, { 1: 'completed', 2: 'owned' });
});

test('Dasselbe Feld auf beiden Seiten geändert → dieses Gerät gewinnt', () => {
  const out = mergeCollections(c(s('a')), c(s('a', { notes: 'hier' })), c(s('a', { notes: 'dort' })));
  assert.strictEqual(out.m[0].notes, 'hier');
});

test('Löschen wirkt, wenn die Gegenseite die Serie nicht geändert hat', () => {
  const base = c(s('a'), s('b'), s('c'));
  const out = mergeCollections(base, c(s('b'), s('c')), c(s('a'), s('b')));
  assert.deepStrictEqual(ids(out), ['b']);
});

test('Bearbeiten schlägt Löschen, in beide Richtungen', () => {
  const base = c(s('a'), s('b'));
  const out = mergeCollections(base, c(s('b', { notes: 'hier' })), c(s('a', { notes: 'dort' })));
  assert.deepStrictEqual(ids(out).sort(), ['a', 'b']);
});

test('Leere Basis → Vereinigung, nichts geht verloren', () => {
  assert.deepStrictEqual(ids(mergeCollections({ m: [] }, c(s('neu')), c(s('a'), s('b')))), ['a', 'b', 'neu']);
});

test('Doppelte IDs verschlucken keinen Eintrag', () => {
  const base = c(s('x', { title: '1' }), s('x', { title: '2' }));
  const out = mergeCollections(base, c(...base.m, s('neu')), c(...base.m, s('dort')));
  assert.deepStrictEqual(out.m.map((m) => m.title), ['1', '2', 'dort', 'neu']);
});

test('Unbekannte Felder und Medientypen laufen unverändert mit', () => {
  const anime = s('an', { mediaType: 'anime', externalIds: { anilistId: 5 }, seasons: { 1: 2 } });
  const out = mergeCollections(c(s('a'), anime), c(s('a', { notes: 'x' }), anime), c(s('a', { title: 'y' }), anime));
  assert.deepStrictEqual(out.m[1], anime);
});

test('Rückruf für abgeleitete Felder nur bei wirklich gemischten Bänden', () => {
  const seen = [];
  mergeCollections(
    c(s('a'), s('b')),
    c(s('a', { bands: { 1: 'completed' } }), s('b', { bands: { 1: 'completed' } })),
    c(s('a', { bands: { 1: 'owned', 2: 'owned' } }), s('b', { notes: 'dort' })),
    (m) => seen.push(m.id));
  assert.deepStrictEqual(seen, ['a']);
});

console.log(`Sync-Merge tests passed: ${passed}/${passed}`);
