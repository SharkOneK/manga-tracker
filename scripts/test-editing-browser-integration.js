#!/usr/bin/env node
'use strict';

/**
 * Browser-Integrationstests für Lesedaten, Cover, Filter, Veröffentlichungsstatus und
 * Backup-Import. Kein Zugriff auf Supabase oder Manga Passion. Läuft wie die anderen
 * Browser-Suiten NICHT über run-all-checks.js.
 * Aufruf: node scripts/test-editing-browser-integration.js
 */

const http = require('http');
const fs = require('fs');
const path = require('path');
const assert = require('assert');
const { chromium } = require('playwright');

const repoRoot = path.resolve(__dirname, '..');
const MIME = {
  '.html': 'text/html', '.js': 'application/javascript', '.json': 'application/json',
  '.css': 'text/css', '.svg': 'image/svg+xml', '.png': 'image/png',
};
const entry = (over) => ({
  id: 'a', title: 'Zqx Eins', pub: 'Zqx Verlag A', mediaType: 'manga', bands: { 1: 'owned', 2: 'owned' },
  bandCovers: {}, status: 'owned', total: 2, ongoing: 'false', nextDate: null, genres: ['Zqx-Genre-A'],
  startedAt: null, finishedAt: null, at: 1, ...over,
});
const other = entry({ id: 'b', title: 'Zqx Zwei', pub: 'Zqx Verlag B', genres: ['Zqx-Genre-B'] });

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

async function openPage(browser, base, entries, options) {
  const context = await browser.newContext({
    serviceWorkers: 'block', viewport: { width: 390, height: 844 }, timezoneId: 'Europe/Berlin',
  });
  const headers = { 'access-control-allow-origin': '*', 'access-control-allow-headers': '*' };
  await context.route((url) => !url.href.startsWith(base), async (route) => {
    const url = new URL(route.request().url());
    const json = (body) => route.fulfill({ status: 200, headers, contentType: 'application/json', body: JSON.stringify(body) });
    if (url.pathname.endsWith('/get_my_collection_ids')) return json([]);
    if (url.hostname === 'api.manga-passion.de' && url.pathname.endsWith('/volumes')) {
      if (options.coverGate) await options.coverGate;
      return json([1, 2].map((n) => ({ number: n, cover: `https://img.example/neu-${n}.jpg` })));
    }
    return route.abort();
  });
  await context.addInitScript((list) => {
    localStorage.setItem('sb-sssxiqtnkctvyghyrqff-auth-token', JSON.stringify({
      access_token: 'x', refresh_token: 'y', expires_at: Math.floor(Date.now() / 1000) + 36000,
    }));
    if (!localStorage.getItem('mtDE')) localStorage.setItem('mtDE', JSON.stringify({ schemaVersion: 3, m: list }));
  }, entries);
  const page = await context.newPage();
  page.errors = [];
  page.on('pageerror', (e) => page.errors.push(String(e)));
  page.on('dialog', (d) => d.accept());
  if (options.now) await page.clock.setFixedTime(new Date(options.now));
  await page.goto(base, { waitUntil: 'load' });
  await page.waitForTimeout(500);
  return page;
}

const stored = (page, id) => page.evaluate((x) => JSON.parse(localStorage.getItem('mtDE')).m.find((m) => m.id === x), id || 'a');
const edit = (page, id) => page.evaluate((x) => openEdit(x), id || 'a');
const save = (page) => page.click('[data-action="do-save"]');
const filters = (page) => page.evaluate(() => ({
  pubs: Array.from(document.getElementById('pub-filter').options).map((o) => o.value),
  genres: Array.from(document.querySelectorAll('#genre-filter-wrap [data-genre]')).map((e) => e.dataset.genre),
}));

(async function main() {
  const server = await startServer();
  const base = `http://127.0.0.1:${server.address().port}/`;
  const browser = await chromium.launch();
  let passed = 0, failed = 0;

  async function test(name, entries, options, fn) {
    let page;
    try {
      page = await openPage(browser, base, entries, options);
      await fn(page);
      assert.deepStrictEqual(page.errors, [], 'Seitenfehler');
      console.log('  ✓ ' + name); passed++;
    } catch (e) {
      console.error('  ✗ ' + name + '\n    ' + (e && e.message)); failed++;
    } finally { if (page) await page.context().close(); }
  }

  await test('Lesedaten lassen sich leeren und bleiben auch beim nächsten Speichern leer',
    [entry({ bands: { 1: 'completed', 2: 'completed' }, status: 'completed', startedAt: '2026-01-02', finishedAt: '2026-02-03' })], {},
    async (page) => {
      await edit(page);
      await page.fill('#f-started', '');
      await page.fill('#f-finished', '');
      await save(page);
      for (let i = 0; i < 2; i++) {
        const m = await stored(page);
        assert.deepStrictEqual([m.startedAt, m.finishedAt], [null, null]);
        await edit(page);
        await save(page);
      }
    });

  await test('Schnellknopf setzt Beginn und Abschluss mit dem hiesigen Datum',
    [entry()], { now: '2026-03-09T23:30:00Z' }, // in Berlin schon der 10. März
    async (page) => {
      await page.evaluate(() => setTab('owned'));
      const button = '[data-action="set-band-status"][data-manga-id="a"][data-status="completed"]';
      await page.click(button + '[data-band-nr="1"]');
      let m = await stored(page);
      assert.deepStrictEqual([m.startedAt, m.finishedAt], ['2026-03-10', null]);
      await page.click(button + '[data-band-nr="2"]');
      m = await stored(page);
      assert.deepStrictEqual([m.startedAt, m.finishedAt], ['2026-03-10', '2026-03-10']);
    });

  await test('Speichern im Dialog setzt die Daten, vorhandene bleiben unverändert',
    [entry({ startedAt: '2026-01-02' })], { now: '2026-03-09T12:00:00Z' }, async (page) => {
      await edit(page);
      await page.fill('#bulk-until', '2');
      await page.click('[data-action="bulk-complete"]');
      await save(page);
      const m = await stored(page);
      assert.deepStrictEqual([m.startedAt, m.finishedAt], ['2026-01-02', '2026-03-09']);
    });

  await test('Geladene Cover überstehen das Speichern, von Hand geänderte haben Vorrang',
    [entry({ mpEditionId: 7, bandCovers: { 1: 'https://img.example/alt.jpg' } })], {}, async (page) => {
      await edit(page);
      await page.evaluate(() => { modalBandCovers['2'] = 'https://img.example/hand.jpg'; });
      await page.click('[data-action="mp-sync-one"]');
      await page.waitForFunction(() => /neu-1/.test(document.querySelector('.band-cover-btn').title));
      await save(page);
      assert.deepStrictEqual((await stored(page)).bandCovers,
        { 1: 'https://img.example/neu-1.jpg', 2: 'https://img.example/hand.jpg' });
    });

  let openGate;
  await test('Cover kommen auch an, wenn vor dem Ende des Ladens gespeichert wird',
    [entry({ mpEditionId: 7 })], { coverGate: new Promise((resolve) => { openGate = resolve; }) }, async (page) => {
      await edit(page);
      await page.click('[data-action="mp-sync-one"]');
      await page.fill('#f-notes', 'Notiz');
      await save(page);
      openGate();
      await page.waitForTimeout(300);
      const m = await stored(page);
      assert.strictEqual(m.notes, 'Notiz');
      assert.strictEqual(m.bandCovers['2'], 'https://img.example/neu-2.jpg');
    });

  await test('Verlags- und Genrefilter sind beim Start gefüllt und wirken in der Bandansicht',
    [entry({ bands: { 1: 'reading' } }), { ...other, bands: { 1: 'reading' } }], {}, async (page) => {
      const f = await filters(page);
      assert.ok(f.pubs.includes('Zqx Verlag A') && f.pubs.includes('Zqx Verlag B'), JSON.stringify(f.pubs));
      assert.ok(f.genres.includes('Zqx-Genre-A') && f.genres.includes('Zqx-Genre-B'), JSON.stringify(f.genres));
      const titles = () => page.$$eval('.vol-title', (els) => els.map((e) => e.textContent).filter((t) => /^Zqx/.test(t)));
      assert.deepStrictEqual(await titles(), ['Zqx Eins', 'Zqx Zwei']);
      await page.selectOption('#pub-filter', 'Zqx Verlag B');
      assert.deepStrictEqual(await titles(), ['Zqx Zwei']);
      await page.selectOption('#pub-filter', '');
      await page.click('[data-genre="Zqx-Genre-A"]');
      assert.deepStrictEqual(await titles(), ['Zqx Eins']);
    });

  await test('Verschwindet der gefilterte Verlag, zeigt die Liste wieder alles', [entry(), other], {}, async (page) => {
    await page.evaluate(() => setTab('owned'));
    await page.selectOption('#pub-filter', 'Zqx Verlag B');
    await edit(page, 'b');
    await page.click('[data-action="do-delete"]');
    assert.strictEqual(await page.$eval('#pub-filter', (e) => e.value), '');
    assert.ok(await page.$('.vol-row [data-manga-id="a"]'));
  });

  await test('Karte, Dialog und Speichern nutzen denselben geprüften Status',
    [entry({ title: 'Brynhildr in the Darkness', pub: 'Tokyopop', total: 18, ongoing: 'true' })], {}, async (page) => {
      await page.evaluate(() => { setTab('owned'); setView('series'); });
      const card = await page.$eval('.manga-card:has([data-manga-id="a"]) .card-pub', (e) => e.textContent);
      assert.match(card, /abgeschlossen \(DE\)/);
      await edit(page);
      assert.match(await page.$eval('#f-ongoing-auto', (e) => e.textContent), /^Abgeschlossen/);
      await save(page);
      assert.strictEqual((await stored(page)).ongoing, 'false');
    });

  await test('Import: Bandnummer mit HTML wird abgewiesen und nie als HTML angezeigt', [entry()], {}, async (page) => {
    const evil = '1<img src=x class=evil>';
    const importFile = (over) => page.setInputFiles('#import-file-input', {
      name: 'b.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify({ m: [entry(over)] })),
    });
    for (const over of [{ bands: { [evil]: 'owned' } }, { bandCovers: { [evil]: 'https://img.example/x.jpg' } }]) {
      await importFile({ ...over, title: 'Zqx Böse' });
      await page.waitForFunction(() => /ungültige/.test(document.getElementById('toast').textContent));
      assert.strictEqual((await stored(page)).title, 'Zqx Eins');
      await page.evaluate(() => { document.getElementById('toast').textContent = ''; });
    }
    // Zweite Sicherung: selbst ein so gespeicherter Eintrag bleibt reiner Text
    await page.evaluate((nr) => { db.m.find((m) => m.id === 'a').bands = { [nr]: 'owned' }; openEdit('a'); }, evil);
    assert.strictEqual(await page.$('.evil'), null);
    assert.ok((await page.textContent('.band-nr')).includes('<img'));
    await importFile({ title: 'Zqx Gut' });
    await page.waitForFunction(() => /importiert/.test(document.getElementById('toast').textContent));
    assert.strictEqual((await stored(page)).title, 'Zqx Gut');
  });

  await browser.close();
  server.close();
  console.log(`\n${passed} bestanden, ${failed} fehlgeschlagen`);
  process.exit(failed ? 1 : 0);
})();
