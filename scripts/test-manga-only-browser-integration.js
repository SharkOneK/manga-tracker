#!/usr/bin/env node
'use strict';

/**
 * scripts/test-manga-only-browser-integration.js — die App zeigt nur noch Manga
 *
 * Der Bereich „Serien & Anime" wurde entfernt. Prueft gegen das ECHTE src/app.js +
 * index.html, dass frueher gespeicherte Serien-/Anime-Eintraege unsichtbar sind, aber
 * unveraendert gespeichert bleiben, und dass die Manga-Ansicht vollstaendig ist.
 *
 * Laeuft NICHT ueber node scripts/run-all-checks.js (benoetigt einen echten
 * Chromium via Playwright, analog scripts/test-phase72-browser-integration.js).
 *
 * Aufruf: node scripts/test-manga-only-browser-integration.js
 * Voraussetzung: `npx playwright install chromium` (einmalig).
 */

const http = require('http');
const fs = require('fs');
const path = require('path');
const { chromium } = require('playwright');

const repoRoot = path.resolve(__dirname, '..');

let _passed = 0;
let _failed = 0;
const failures = [];

async function runTest(name, fn) {
  try {
    await fn();
    console.log('  ✓ ' + name);
    _passed++;
  } catch (e) {
    console.error('  ✗ ' + name);
    console.error('    ' + (e && e.stack ? e.stack : e));
    _failed++;
    failures.push({ name, error: e && e.message ? e.message : String(e) });
  }
}

// ─── Mini static file server ─────────────────────────────────────────────
const MIME = {
  '.html': 'text/html', '.js': 'application/javascript', '.json': 'application/json',
  '.css': 'text/css', '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon',
};
function startServer() {
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      let reqPath = decodeURIComponent(req.url.split('?')[0]);
      if (reqPath === '/') reqPath = '/index.html';
      const filePath = path.join(repoRoot, reqPath);
      if (!filePath.startsWith(repoRoot)) { res.writeHead(403); res.end(); return; }
      fs.readFile(filePath, (err, data) => {
        if (err) { res.writeHead(404, { 'Content-Type': 'text/plain' }); res.end('not found'); return; }
        const ext = path.extname(filePath);
        res.writeHead(200, { 'Content-Type': MIME[ext] || 'application/octet-stream' });
        res.end(data);
      });
    });
    server.listen(0, '127.0.0.1', () => resolve(server));
  });
}

function freshSession() {
  return JSON.stringify({
    access_token: 'jwt-test-1',
    refresh_token: 'refresh-test-1',
    expires_at: Math.floor(Date.now() / 1000) + 3600,
  });
}

// Titel mit "Zqx"-Praefix, damit sie mit keinem HTML-Seed-Key kollidieren.
const HIDDEN = [
  { id: 'zs1', title: 'Zqx Serie Eins', pub: 'Netflix', mediaType: 'series', genres: ['ZqxSerienGenre'], bands: { 1: 'owned' }, status: 'owned', total: 8, nextDate: '2099-10-01', seasons: { 1: 8 }, externalIds: { tmdbId: 1399 } },
  { id: 'za1', title: 'Zqx Anime Eins', pub: 'ZqxStudio', mediaType: 'anime', genres: ['ZqxAnimeGenre'], bands: { 1: 'owned' }, status: 'owned', total: 12, nextDate: '2099-11-01', externalIds: { anilistId: 7 }, anilistAiring: { episode: 5, airingAt: 1770000000 } },
];
const MANGA = [
  { id: 'zm1', title: 'Zqx Manga Eins', pub: 'Panini', mediaType: 'manga', genres: ['Action'], bands: { 1: 'owned', 2: 'completed' }, status: 'owned', total: 5, ongoing: 'true', nextDate: '2099-09-01' },
  { id: 'zm2', title: 'Zqx Manga Zwei', pub: 'Carlsen', genres: ['Drama'], bands: { 1: 'owned' }, status: 'owned', total: 3 },
];
const TABS = ['reading', 'completed', 'owned', 'wishlist', 'buy', 'kalender', 'dashboard'];

(async function main() {
  console.log('\nNur Manga — Browser-Integrationstests (echtes src/app.js)\n');

  const server = await startServer();
  const base = `http://127.0.0.1:${server.address().port}/`;
  const browser = await chromium.launch();

  // Angemeldeter Owner ohne Cloud-Sammlung. mtMode='series' simuliert einen Browser,
  // der zuletzt im entfernten Serien-Modus stand.
  async function open(entries) {
    const context = await browser.newContext({ serviceWorkers: 'block' });
    const page = await context.newPage();
    const errors = [];
    const requests = [];
    page.on('pageerror', (e) => errors.push(e.message));
    page.on('request', (r) => requests.push(r.url()));
    await page.route((url) => url.hostname !== '127.0.0.1', (route) => route.abort());
    await page.route('**/rpc/get_my_collection_ids', (route) => route.fulfill({ status: 200, contentType: 'application/json', body: '[]' }));
    await page.addInitScript((seed) => {
      localStorage.setItem('sb-sssxiqtnkctvyghyrqff-auth-token', seed.session);
      if (!localStorage.getItem('mtDE')) localStorage.setItem('mtDE', JSON.stringify(seed.db));
      localStorage.setItem('mtMode', 'series');
    }, { session: freshSession(), db: { schemaVersion: 3, m: entries } });
    await page.goto(base, { waitUntil: 'load' });
    await page.waitForTimeout(400);
    return { context, page, errors, requests };
  }
  // Inhalt und Zaehler aller Tabs in beiden Ansichten.
  function snapshot(page) {
    return page.evaluate((tabs) => tabs.map((t) => {
      setTab(t);
      return ['series', 'volumes'].map((v) => {
        setView(v);
        const text = (sel) => Array.from(document.querySelectorAll(sel)).map((e) => e.textContent).join('|');
        return [t, v, text('#content'), text('.badge,[id^="nav-c-"],#side-vol-total'), text('#pub-filter,#genre-filter-wrap')].join('\n');
      }).join('\n');
    }).join('\n'), TABS);
  }

  try {
    await runTest('Gespeicherte Serien/Anime sind in keinem Tab sichtbar und veraendern keine Zahl', async () => {
      const mixed = await open([...MANGA, ...HIDDEN]);
      const only = await open(MANGA);
      const a = await snapshot(mixed.page);
      const b = await snapshot(only.page);
      if (!a.includes('Zqx Manga Eins') || !a.includes('Zqx Manga Zwei')) throw new Error('Manga fehlen');
      if (/Zqx Serie|Zqx Anime|ZqxStudio|ZqxSerienGenre|ZqxAnimeGenre/.test(a)) throw new Error('Serie/Anime sichtbar');
      if (a !== b) throw new Error('Anzeige unterscheidet sich von reiner Manga-Sammlung');
      if (mixed.errors.length) throw new Error(mixed.errors.join(' | '));
      await mixed.context.close(); await only.context.close();
    });

    await runTest('Serien/Anime bleiben nach Bearbeiten, Speichern, Neuladen und im Backup unveraendert', async () => {
      const { context, page, errors } = await open([...MANGA, ...HIDDEN]);
      await page.evaluate(() => { openEdit('zm1'); document.getElementById('f-notes').value = 'neu'; doSave(); });
      await page.reload({ waitUntil: 'load' });
      await page.waitForTimeout(400);
      const r = await page.evaluate(() => ({
        stored: JSON.parse(localStorage.getItem('mtDE')).m,
        pub: buildPublicCollectionData(db).m.filter((m) => /^z[sa]1$/.test(m.id)).map((m) => m.mediaType),
      }));
      for (const h of HIDDEN) {
        const s = r.stored.find((m) => m.id === h.id);
        for (const k of Object.keys(h)) {
          if (JSON.stringify(s && s[k]) !== JSON.stringify(h[k])) throw new Error(`${h.id}.${k} veraendert: ${JSON.stringify(s && s[k])}`);
        }
      }
      if (r.stored.find((m) => m.id === 'zm1').notes !== 'neu') throw new Error('Manga-Aenderung nicht gespeichert');
      if (r.pub.join() !== 'series,anime') throw new Error('Projektion: ' + r.pub.join());
      if (errors.length) throw new Error(errors.join(' | '));
      await context.close();
    });

    await runTest('Neuer Eintrag ist Manga; gleichnamiger ausgeblendeter Anime loest keine Dublettenwarnung aus', async () => {
      const { context, page, errors } = await open([...MANGA, ...HIDDEN]);
      const dialogs = [];
      page.on('dialog', (d) => { dialogs.push(d.message()); d.dismiss(); });
      await page.click('.tab[data-tab="owned"]');
      await page.evaluate(() => openAdd());
      const title = await page.textContent('#modal-title');
      if (title !== 'Manga hinzufügen') throw new Error('Titel: ' + title);
      await page.fill('#f-title', 'Zqx Anime Eins');
      await page.click('[data-action="do-save"]');
      await page.waitForTimeout(200);
      const types = await page.evaluate(() => db.m.filter((m) => m.title === 'Zqx Anime Eins').map((m) => m.mediaType).sort());
      if (dialogs.length) throw new Error('Unerwarteter Dialog: ' + dialogs[0]);
      if (types.join() !== 'anime,manga') throw new Error('Typen: ' + types.join());
      if (errors.length) throw new Error(errors.join(' | '));
      await context.close();
    });

    await runTest('Keine Bedienelemente und keine Anfragen fuer AniList/TMDB', async () => {
      const { context, page, requests } = await open(MANGA);
      await page.evaluate(() => openAdd());
      const n = await page.evaluate(() => document.querySelectorAll('#mode-switch,#media-filter,#f-mediatype,[id*="anilist"],[id*="tmdb"]').length);
      if (n) throw new Error(n + ' Element(e) uebrig');
      const bad = requests.filter((u) => /anilist|tmdb/i.test(u));
      if (bad.length) throw new Error(bad.join(', '));
      await context.close();
    });

    await runTest('Manga-Ansicht vollstaendig: Kaufen-Tab, Kaufvorschau, Kalenderzeile "Band N · Verlag"', async () => {
      const { context, page } = await open(MANGA);
      if (!(await page.isVisible('#tabs .tab[data-tab="buy"]'))) throw new Error('Kaufen-Tab fehlt');
      const r = await page.evaluate(() => {
        setTab('dashboard'); const dash = document.getElementById('content').textContent;
        setTab('kalender'); const sub = Array.from(document.querySelectorAll('.kal-row')).filter((x) => x.textContent.includes('Zqx Manga Eins')).map((x) => x.querySelector('.kal-sub').textContent);
        return { dash, sub };
      });
      if (!r.dash.includes('Nächste Käufe') || !r.dash.includes('Zu kaufen')) throw new Error('Dashboard unvollstaendig');
      if (r.sub.join() !== 'Band 3 · Panini') throw new Error('Kalenderzeile: ' + r.sub.join());
      await context.close();
    });

    await runTest('XSS: Titel, Genre und Verlag mit HTML werden in allen Tabs nur als Text gerendert', async () => {
      const evil = '<img src=x onerror="window.__xss=1">';
      const entries = Array.from({ length: 15 }, (_, i) => ({ ...MANGA[0], id: 'zx' + i, title: evil + i, pub: evil, genres: [evil] }));
      const { context, page } = await open(entries);
      const seen = await snapshot(page);
      const injected = await page.evaluate((tabs) => tabs.some((t) => { setTab(t); return !!document.querySelector('img[src="x"]'); }), TABS);
      await page.waitForTimeout(200);
      if (!seen.includes(evil)) throw new Error('Testdaten nicht sichtbar');
      if (injected || await page.evaluate(() => window.__xss)) throw new Error('HTML wurde ausgefuehrt');
      await context.close();
    });
  } finally {
    await browser.close();
    server.close();
  }

  console.log('');
  console.log(`${_passed + _failed} Tests — ${_passed} bestanden, ${_failed} fehlgeschlagen`);
  if (_failed) {
    failures.forEach((f) => console.log(`  - ${f.name}: ${f.error}`));
    process.exit(1);
  }
})();
