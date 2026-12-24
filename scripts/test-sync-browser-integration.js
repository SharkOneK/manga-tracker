#!/usr/bin/env node
'use strict';

/**
 * Browser-Integrationstests für den Cloud-Abgleich: echtes src/app.js gegen eine
 * nachgebaute Cloud, die wie die Datenbank bei jedem Schreiben eine neue Version
 * (updated_at) vergibt und den Versionsfilter beachtet. Kein Zugriff auf Supabase.
 *
 * Läuft wie die anderen Browser-Suiten NICHT über run-all-checks.js.
 * Aufruf: node scripts/test-sync-browser-integration.js
 */

const http = require('http');
const fs = require('fs');
const path = require('path');
const assert = require('assert');
const { chromium } = require('playwright');

const repoRoot = path.resolve(__dirname, '..');
const COLL = '11111111-1111-4111-8111-111111111111';
const MIME = {
  '.html': 'text/html', '.js': 'application/javascript', '.json': 'application/json',
  '.css': 'text/css', '.svg': 'image/svg+xml', '.png': 'image/png',
};

function startServer() {
  const server = http.createServer((req, res) => {
    const name = decodeURIComponent(req.url.split('?')[0]);
    const file = path.join(repoRoot, name === '/' ? 'index.html' : name);
    if (!file.startsWith(repoRoot) || !fs.existsSync(file)) { res.writeHead(404); res.end(); return; }
    res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream' });
    res.end(fs.readFileSync(file));
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server)));
}

const clone = (v) => JSON.parse(JSON.stringify(v));
const entry = (id, title, extra) => Object.assign({
  id, title, pub: 'Carlsen Manga', mediaType: 'manga', bands: { 1: 'owned' }, bandCovers: {}, owned: 1,
  status: 'owned', current: null, total: null, ongoing: 'true', nextDate: null, cover: null, notes: '',
  genres: ['Action'], startedAt: null, finishedAt: null, at: 1,
}, extra);
const sample = () => ({ schemaVersion: 3, m: [entry('a', 'Alpha'), entry('b', 'Beta'), entry('c', 'Gamma')] });

function createCloud(data) {
  let tick = 0;
  const cloud = {
    data, version: 'v0', writes: 0, reads: 0, online: true, readDelay: 0, loseResponse: false, owned: true,
    versions: [], // wie der Trigger collections_keep_version
    write(next) {
      cloud.versions.unshift({ id: tick + 1, saved_at: `2026-01-01T10:${String(tick).padStart(2, '0')}:00+00:00`, data: cloud.data });
      cloud.data = clone(next); cloud.version = '2026-01-01T00:00:00.' + String(++tick).padStart(6, '0') + '+00:00';
    },
    find(title) { return cloud.data.m.find((m) => m.title === title); },
    titles() { return cloud.data.m.map((m) => m.title); },
  };
  return cloud;
}

async function openDevice(browser, base, cloud, opts) {
  opts = opts || {};
  const context = await browser.newContext({ serviceWorkers: 'block', viewport: { width: 390, height: 800 } });
  const headers = { 'access-control-allow-origin': '*', 'access-control-allow-headers': '*', 'access-control-allow-methods': '*' };
  await context.route((url) => !url.href.startsWith(base), async (route) => {
    const req = route.request();
    const url = new URL(req.url());
    const json = (body) => route.fulfill({ status: 200, headers, contentType: 'application/json', body: JSON.stringify(body) });
    if (req.method() === 'OPTIONS') return route.fulfill({ status: 200, headers });
    if (!url.hostname.endsWith('.supabase.co') || !cloud.online) return route.abort();
    if (url.pathname.endsWith('/get_my_collection_ids')) return json(cloud.owned ? [{ id: COLL }] : []);
    if (url.pathname.endsWith('/create_my_collection')) {
      const result = cloud.owned ? 'exists' : 'created';
      cloud.owned = true;
      return json({ result, collection_id: COLL });
    }
    if (url.pathname.endsWith('/list_my_collection_versions')) {
      return json(cloud.versions.map((v) => ({ id: v.id, saved_at: v.saved_at, series_count: v.data.m.length })));
    }
    if (url.pathname.endsWith('/get_my_collection_version')) {
      const version = cloud.versions.find((v) => v.id === req.postDataJSON().version_id);
      return json(version ? version.data : null);
    }
    if (url.pathname.endsWith('/get_owner_collection_for_user')) {
      cloud.reads++;
      const snapshot = clone(cloud.data);
      if (cloud.readDelay) await new Promise((r) => setTimeout(r, cloud.readDelay));
      return json(snapshot);
    }
    if (url.pathname.endsWith('/collections') && req.method() === 'GET') return json([{ updated_at: cloud.version }]);
    if (url.pathname.endsWith('/collections') && req.method() === 'PATCH') {
      // Ein Schreiben ohne Versionsbedingung darf es nicht mehr geben.
      const expected = url.searchParams.get('updated_at');
      if (!expected) { cloud.blindWrite = true; return route.abort(); }
      if (expected !== 'eq.' + cloud.version) return json([]);
      if (cloud.maxSeries && req.postDataJSON().data.m.length > cloud.maxSeries) {
        cloud.rejected = (cloud.rejected || 0) + 1;
        return route.fulfill({ status: 413, headers, contentType: 'application/json', body: '{"code":"PT413","message":"collection_too_large"}' });
      }
      cloud.writes++;
      cloud.write(req.postDataJSON().data);
      if (cloud.loseResponse) { cloud.loseResponse = false; return route.abort(); }
      return json([{ id: COLL, updated_at: cloud.version }]);
    }
    return route.abort();
  });
  await context.addInitScript((o) => {
    if (localStorage.getItem('testReady')) return;
    localStorage.setItem('testReady', '1');
    localStorage.setItem('sb-sssxiqtnkctvyghyrqff-auth-token', JSON.stringify({
      access_token: 'x', refresh_token: 'y', expires_at: Math.floor(Date.now() / 1000) + 36000,
    }));
    if (o.collId) localStorage.setItem('mtCollId', o.collId);
    if (o.local) localStorage.setItem('mtDE', JSON.stringify(o.local));
  }, { collId: opts.unknownCollection ? null : COLL, local: opts.local || null });

  const errors = [];
  const newTab = async () => {
    const page = await context.newPage();
    page.on('pageerror', (e) => errors.push(String(e)));
    page.on('dialog', (d) => d.accept());
    await page.goto(base, { waitUntil: 'load' });
    await page.waitForTimeout(opts.wait === undefined ? 500 : opts.wait);
    return page;
  };
  const page = await newTab();
  return {
    context, page, newTab, errors,
    setBand: (id, status, p) => (p || page).evaluate(([i, s]) => setBandStatus(i, '1', s), [id, status]),
    add: (title, p) => (p || page).evaluate((t) => { openAdd(); document.getElementById('f-title').value = t; doSave(); }, title),
    band: (id, p) => (p || page).evaluate((i) => db.m.find((m) => m.id === i).bands['1'], id),
    titles: (p) => (p || page).evaluate(() => db.m.map((m) => m.title)),
    dirty: () => page.evaluate(() => !!localStorage.getItem('mtSyncDirty')),
    status: () => page.evaluate(() => document.getElementById('sync-dot').title),
    toast: () => page.textContent('#toast'),
  };
}

const PUSH_WAIT = 2100; // Sync-Verzögerung (1500 ms) plus Puffer

(async function main() {
  const server = await startServer();
  const base = `http://127.0.0.1:${server.address().port}/`;
  const browser = await chromium.launch();
  let passed = 0, failed = 0;

  async function test(name, cloudData, opts, fn) {
    const cloud = createCloud(cloudData);
    if (opts.offline) cloud.online = false;
    if (opts.readDelay) cloud.readDelay = opts.readDelay;
    if (opts.notOwned) cloud.owned = false;
    let device;
    try {
      device = await openDevice(browser, base, cloud, opts);
      await fn(device, cloud);
      assert.deepStrictEqual(device.errors, [], 'Seitenfehler');
      assert.ok(!cloud.blindWrite, 'Schreiben ohne Versionsbedingung');
      console.log('  ✓ ' + name); passed++;
    } catch (e) {
      console.error('  ✗ ' + name + '\n    ' + (e && e.message)); failed++;
    } finally { if (device) await device.context.close(); }
  }

  await test('Reines Laden schreibt nichts in die Cloud', sample(), {}, async (d, cloud) => {
    await d.page.waitForTimeout(PUSH_WAIT);
    assert.deepStrictEqual(await d.titles(), ['Alpha', 'Beta', 'Gamma']);
    assert.strictEqual(cloud.writes, 0);
    assert.strictEqual(await d.status(), 'Cloud-Sync aktiv');
  });

  await test('Neue Sammlung startet leer und lädt keine Serien hoch', { schemaVersion: 3, m: [] }, { notOwned: true, unknownCollection: true }, async (d, cloud) => {
    assert.deepStrictEqual(await d.titles(), []);
    await d.page.evaluate(() => { ['reading', 'completed', 'owned', 'wishlist', 'buy', 'kalender', 'dashboard'].forEach(setTab); });
    await d.page.evaluate(() => startOwnCollection());
    await d.page.waitForTimeout(500);
    await d.add('Meine erste Serie');
    await d.page.waitForTimeout(PUSH_WAIT);
    assert.deepStrictEqual(cloud.titles(), ['Meine erste Serie']);
    await d.page.reload();
    await d.page.waitForTimeout(500);
    assert.deepStrictEqual(await d.titles(), ['Meine erste Serie']);
  });

  await test('Lokale Sammlung ohne Konto bleibt beim Start unverändert', { schemaVersion: 3, m: [] }, { notOwned: true, unknownCollection: true, local: sample() }, async (d) => {
    const stored = await d.page.evaluate(() => localStorage.getItem('mtDE'));
    assert.deepStrictEqual(JSON.parse(stored), sample());
  });

  await test('Fehler 1: Neuladen direkt nach einer Änderung verliert sie nicht', sample(), {}, async (d, cloud) => {
    await d.setBand('a', 'completed');
    await d.page.reload();
    await d.page.waitForTimeout(1000);
    assert.strictEqual(await d.band('a'), 'completed');
    assert.strictEqual(cloud.find('Alpha').bands['1'], 'completed');
    assert.strictEqual(await d.dirty(), false);
  });

  await test('Fehler 1: Wechsel in den Hintergrund sendet sofort', sample(), {}, async (d, cloud) => {
    await d.setBand('a', 'completed');
    await d.page.evaluate(() => {
      Object.defineProperty(document, 'visibilityState', { value: 'hidden', configurable: true });
      document.dispatchEvent(new Event('visibilitychange'));
    });
    await d.page.waitForTimeout(400);
    assert.strictEqual(cloud.find('Alpha').bands['1'], 'completed');
  });

  await test('Fehler 2: Sync-Knopf nach fehlgeschlagenem Senden sendet die Änderung', sample(), {}, async (d, cloud) => {
    cloud.online = false;
    await d.setBand('a', 'completed');
    await d.page.waitForTimeout(PUSH_WAIT);
    assert.match(await d.status(), /Sync fehlgeschlagen/);
    await d.page.evaluate(() => manualSync());
    assert.match(await d.toast(), /bleiben auf diesem Gerät/);
    cloud.online = true;
    await d.page.evaluate(() => manualSync());
    assert.match(await d.toast(), /Daten aktualisiert/);
    assert.strictEqual(await d.band('a'), 'completed');
    assert.strictEqual(cloud.find('Alpha').bands['1'], 'completed');
  });

  await test('Fehler 2: Offline-Änderung übersteht einen Neustart und eine Änderung auf einem anderen Gerät', sample(), {}, async (d, cloud) => {
    cloud.online = false;
    await d.setBand('a', 'completed');
    await d.page.waitForTimeout(PUSH_WAIT);
    const other = clone(cloud.data); other.m.push(entry('d', 'Delta')); cloud.write(other);
    cloud.online = true;
    await d.page.reload();
    await d.page.waitForTimeout(1000);
    assert.deepStrictEqual(await d.titles(), ['Alpha', 'Beta', 'Gamma', 'Delta']);
    assert.deepStrictEqual(cloud.titles(), ['Alpha', 'Beta', 'Gamma', 'Delta']);
    assert.strictEqual(cloud.find('Alpha').bands['1'], 'completed');
  });

  await test('Fehler 3: Alter Tab überschreibt neuere Daten eines anderen Geräts nicht', sample(), {}, async (d, cloud) => {
    const other = clone(cloud.data);
    other.m[0].bands['2'] = 'owned';
    other.m[1].bands = { 1: 'completed', 2: 'owned' };
    other.m = other.m.filter((m) => m.id !== 'c').concat(entry('d', 'Delta'));
    cloud.write(other);
    await d.setBand('a', 'completed');
    await d.page.waitForTimeout(PUSH_WAIT);
    assert.deepStrictEqual(cloud.titles(), ['Alpha', 'Beta', 'Delta']);
    assert.deepStrictEqual(cloud.find('Alpha').bands, { 1: 'completed', 2: 'owned' });
    assert.strictEqual(cloud.find('Alpha').owned, 2);
    assert.deepStrictEqual(cloud.find('Beta').bands, { 1: 'completed', 2: 'owned' });
    assert.deepStrictEqual(await d.titles(), ['Alpha', 'Beta', 'Delta']);
  });

  await test('Fehler 3: Zwei Tabs im selben Browser behalten beide Änderungen', sample(), {}, async (d, cloud) => {
    const second = await d.newTab();
    cloud.online = false;
    await d.setBand('a', 'completed');
    await d.setBand('b', 'reading', second);
    cloud.online = true;
    await d.page.evaluate(() => manualSync());
    await second.evaluate(() => manualSync());
    assert.strictEqual(cloud.find('Alpha').bands['1'], 'completed');
    assert.strictEqual(cloud.find('Beta').bands['1'], 'reading');
  });

  await test('Fehler 4: Neues Gerät ohne geladene Cloud überschreibt sie nicht', sample(), { offline: true }, async (d, cloud) => {
    assert.deepStrictEqual(await d.titles(), []);
    await d.add('Neu');
    await d.page.waitForTimeout(PUSH_WAIT);
    cloud.online = true;
    await d.page.evaluate(() => manualSync());
    assert.deepStrictEqual(cloud.titles(), ['Alpha', 'Beta', 'Gamma', 'Neu']);
    assert.deepStrictEqual(await d.titles(), ['Alpha', 'Beta', 'Gamma', 'Neu']);
  });

  await test('Fehler 5: Änderung während des Ladens bleibt erhalten', sample(), { local: sample(), readDelay: 1000, wait: 200 }, async (d, cloud) => {
    await d.setBand('a', 'completed');
    await d.page.waitForTimeout(PUSH_WAIT + 1500);
    assert.strictEqual(await d.band('a'), 'completed');
    assert.strictEqual(cloud.find('Alpha').bands['1'], 'completed');
  });

  await test('Bestandsgerät ohne Abgleich-Stand übernimmt die Cloud wie bisher', sample(), { local: { m: [entry('a', 'Alpha alt')] } }, async (d, cloud) => {
    assert.deepStrictEqual(await d.titles(), ['Alpha', 'Beta', 'Gamma']);
    assert.strictEqual(cloud.writes, 0);
  });

  await test('Antwort auf das Senden geht verloren → kein doppelter Eintrag', sample(), {}, async (d, cloud) => {
    cloud.loseResponse = true;
    await d.add('Neu');
    await d.page.waitForTimeout(PUSH_WAIT);
    assert.strictEqual(await d.dirty(), true);
    await d.page.evaluate(() => manualSync());
    assert.deepStrictEqual(cloud.titles(), ['Alpha', 'Beta', 'Gamma', 'Neu']);
    assert.strictEqual(cloud.writes, 1);
    assert.strictEqual(await d.dirty(), false);
  });

  await test('Löschen wird übertragen und kommt nicht zurück', sample(), {}, async (d, cloud) => {
    await d.page.evaluate(() => { openEdit('b'); doDelete(); });
    await d.page.waitForTimeout(PUSH_WAIT);
    assert.deepStrictEqual(cloud.titles(), ['Alpha', 'Gamma']);
    await d.page.reload();
    await d.page.waitForTimeout(800);
    assert.deepStrictEqual(await d.titles(), ['Alpha', 'Gamma']);
  });

  await test('Offener Dialog: Speichern überschreibt keine neueren Cloud-Daten', sample(), {}, async (d, cloud) => {
    await d.page.evaluate(() => openEdit('a'));
    const other = clone(cloud.data); other.m[0].bands['2'] = 'owned'; cloud.write(other);
    await d.page.evaluate(() => loadFromCloud());
    assert.strictEqual(await d.page.evaluate(() => Object.keys(db.m[0].bands).length), 1);
    await d.page.evaluate(() => { document.getElementById('f-notes').value = 'Notiz'; doSave(); });
    await d.page.waitForTimeout(PUSH_WAIT);
    assert.deepStrictEqual(cloud.find('Alpha').bands, { 1: 'owned', 2: 'owned' });
    assert.strictEqual(cloud.find('Alpha').notes, 'Notiz');
  });

  await test('Import ersetzt die Sammlung auch in der Cloud', sample(), {}, async (d, cloud) => {
    await d.page.setInputFiles('#import-file-input', {
      name: 'backup.json', mimeType: 'application/json',
      buffer: Buffer.from(JSON.stringify({ schemaVersion: 3, series: [entry('a', 'Alpha'), entry('z', 'Zeta')] })),
    });
    await d.page.waitForTimeout(1200);
    assert.deepStrictEqual(cloud.titles(), ['Alpha', 'Zeta']);
  });

  await test('Neue Sammlung übernimmt den lokalen Bestand', { m: [] }, { unknownCollection: true, notOwned: true }, async (d, cloud) => {
    await d.add('Neu');
    await d.page.evaluate(() => startOwnCollection());
    assert.ok(cloud.titles().includes('Neu'));
    assert.strictEqual(await d.dirty(), false);
  });

  await test('Vorhandene Sammlung wird nicht mit der Startliste vermischt', sample(), { unknownCollection: true, notOwned: true }, async (d, cloud) => {
    await d.add('Neu');
    cloud.owned = true; // Suche schlug vorher fehl, die Sammlung gab es schon
    await d.page.evaluate(() => startOwnCollection());
    assert.deepStrictEqual(cloud.titles(), ['Alpha', 'Beta', 'Gamma', 'Neu']);
  });

  await test('Ungültige Cloud-Daten ersetzen die lokale Sammlung nicht', { m: [{ id: 'x' }] }, { local: sample() }, async (d, cloud) => {
    assert.deepStrictEqual(await d.titles(), ['Alpha', 'Beta', 'Gamma']);
    assert.strictEqual(cloud.writes, 0);
  });

  await test('Vor dem Abmelden wird Ungesendetes gemeldet', sample(), {}, async (d, cloud) => {
    cloud.online = false;
    await d.setBand('a', 'completed');
    assert.strictEqual(await d.page.evaluate(() => window.MangaTrackerSync.flush()), false);
    cloud.online = true;
    assert.strictEqual(await d.page.evaluate(() => window.MangaTrackerSync.flush()), true);
    assert.strictEqual(cloud.find('Alpha').bands['1'], 'completed');
  });

  const openOldest = async (d) => {
    await d.page.evaluate(() => setTab('dashboard'));
    await d.page.click('[data-action="open-history"]');
    await d.page.locator('.history-row').last().click();
    await d.page.waitForSelector('[data-action="restore-version"]');
  };

  await test('Ältere Stände: gelöschte Serie zurückholen, spätere Änderungen bleiben', sample(), {}, async (d, cloud) => {
    await d.page.evaluate(() => { openEdit('b'); doDelete(); });
    await d.page.waitForTimeout(PUSH_WAIT);
    await d.setBand('a', 'completed');
    await d.page.waitForTimeout(PUSH_WAIT);
    await openOldest(d);
    assert.match(await d.page.textContent('#history-body'), /Seitdem gelöscht \(1\): Beta/);
    await d.page.click('[data-action="restore-missing"]');
    await d.page.waitForTimeout(600);
    assert.match(await d.toast(), /1 Serie\(n\) zurückgeholt/);
    assert.deepStrictEqual(cloud.titles().sort(), ['Alpha', 'Beta', 'Gamma']);
    assert.strictEqual(cloud.find('Alpha').bands['1'], 'completed');
    assert.strictEqual(await d.dirty(), false);
  });

  await test('Ältere Stände: ganzer Stand kommt zurück und ist selbst umkehrbar', sample(), {}, async (d, cloud) => {
    await d.page.evaluate(() => { openEdit('b'); doDelete(); });
    await d.add('Neu');
    await d.page.waitForTimeout(PUSH_WAIT);
    await openOldest(d);
    await d.page.click('[data-action="restore-version"]');
    await d.page.waitForTimeout(600);
    assert.deepStrictEqual(cloud.titles(), ['Alpha', 'Beta', 'Gamma']);
    assert.deepStrictEqual(await d.titles(), ['Alpha', 'Beta', 'Gamma']);
    assert.deepStrictEqual(cloud.versions[0].data.m.map((m) => m.title), ['Alpha', 'Gamma', 'Neu']);
  });

  await test('Ältere Stände: ohne Verbindung wird nichts verändert', sample(), {}, async (d, cloud) => {
    await d.page.evaluate(() => { openEdit('b'); doDelete(); });
    await d.page.waitForTimeout(PUSH_WAIT);
    await openOldest(d);
    cloud.online = false;
    await d.page.click('[data-action="restore-version"]');
    await d.page.waitForTimeout(600);
    assert.match(await d.toast(), /Nicht wiederhergestellt/);
    assert.deepStrictEqual(await d.titles(), ['Alpha', 'Gamma']);
    assert.strictEqual(await d.dirty(), false);
  });

  await test('Zu große Sammlung: Hinweis, nichts geht verloren, nach dem Löschen wird gesendet', sample(), {}, async (d, cloud) => {
    cloud.maxSeries = 3;
    await d.add('Zu viel');
    await d.page.waitForTimeout(PUSH_WAIT);
    assert.strictEqual(cloud.rejected, 1);
    assert.match(await d.status(), /zu groß/);
    assert.match(await d.toast(), /zu groß/);
    assert.deepStrictEqual((await d.titles()).sort(), ['Alpha', 'Beta', 'Gamma', 'Zu viel']);
    assert.strictEqual(await d.dirty(), true);
    await d.page.evaluate(() => { openEdit('b'); doDelete(); });
    await d.page.waitForTimeout(PUSH_WAIT);
    assert.deepStrictEqual(cloud.titles().sort(), ['Alpha', 'Gamma', 'Zu viel']);
    assert.strictEqual(await d.dirty(), false);
  });

  await browser.close();
  server.close();
  console.log(`\n${passed + failed} Tests — ${passed} bestanden, ${failed} fehlgeschlagen`);
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
