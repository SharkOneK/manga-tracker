#!/usr/bin/env node
'use strict';

/**
 * Browser-Integrationstests für den Schalter „Sammlung privat" gegen eine nachgebaute
 * Cloud. Kein Zugriff auf Supabase. Läuft wie die anderen Browser-Suiten NICHT über
 * run-all-checks.js. Aufruf: node scripts/test-visibility-browser-integration.js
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
const collection = (title) => ({ schemaVersion: 3, m: [{
  id: 'a', title, pub: 'Carlsen Manga', mediaType: 'manga', bands: { 1: 'reading' }, bandCovers: {},
  status: 'reading', total: null, ongoing: 'true', nextDate: null, genres: ['Action'],
}] });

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

async function openPage(browser, base, cloud, query) {
  const context = await browser.newContext({ serviceWorkers: 'block', viewport: { width: 390, height: 844 } });
  const headers = { 'access-control-allow-origin': '*', 'access-control-allow-headers': '*', 'access-control-allow-methods': '*' };
  await context.route((url) => !url.href.startsWith(base), (route) => {
    const req = route.request();
    const url = new URL(req.url());
    const json = (body) => route.fulfill({ status: 200, headers, contentType: 'application/json', body: JSON.stringify(body) });
    if (req.method() === 'OPTIONS') return route.fulfill({ status: 200, headers });
    if (!url.hostname.endsWith('.supabase.co') || !cloud.online) return route.abort();
    if (url.pathname.endsWith('/get_owner_collection_for_user')) return json(collection('Eigener Manga'));
    if (url.pathname.endsWith('/collection_public_projection')) {
      return json(cloud.visibility === 'public' ? [{ public_data: collection('Geteilter Manga') }] : []);
    }
    if (url.pathname.endsWith('/collections') && url.searchParams.get('select') === 'visibility') {
      if (req.method() === 'PATCH') {
        cloud.patches.push(req.postDataJSON());
        cloud.visibility = req.postDataJSON().visibility;
        if (cloud.loseResponse) { cloud.loseResponse = false; return route.abort(); }
      }
      return json([{ visibility: cloud.visibility }]);
    }
    if (url.pathname.endsWith('/collections') && req.method() === 'GET') return json([{ updated_at: 'v1' }]);
    return route.abort();
  });
  await context.addInitScript(([coll, local]) => {
    localStorage.setItem('sb-sssxiqtnkctvyghyrqff-auth-token', JSON.stringify({
      access_token: 'x', refresh_token: 'y', expires_at: Math.floor(Date.now() / 1000) + 36000,
    }));
    localStorage.setItem('mtCollId', coll);
    if (!localStorage.getItem('mtDE')) localStorage.setItem('mtDE', JSON.stringify(local));
    window.shared = [];
    navigator.share = (data) => { window.shared.push(data.url); return Promise.resolve(); };
  }, [COLL, collection('Eigener Manga')]);
  const page = await context.newPage();
  page.errors = [];
  page.on('pageerror', (e) => page.errors.push(String(e)));
  await page.goto(base + (query || ''), { waitUntil: 'load' });
  await page.waitForTimeout(500);
  return page;
}

const dialog = (page) => page.evaluate(() => ({
  open: getComputedStyle(document.getElementById('share-overlay')).display !== 'none',
  private: document.getElementById('visibility-private').checked,
  locked: document.getElementById('visibility-private').disabled,
  canShare: !document.getElementById('btn-share-link').disabled,
  status: document.getElementById('visibility-status').textContent,
}));

(async function main() {
  const server = await startServer();
  const base = `http://127.0.0.1:${server.address().port}/`;
  const browser = await chromium.launch();
  let passed = 0, failed = 0;

  async function test(name, visibility, query, fn) {
    const cloud = { visibility, online: true, loseResponse: false, patches: [] };
    let page;
    try {
      page = await openPage(browser, base, cloud, query);
      await fn(page, cloud);
      assert.deepStrictEqual(page.errors, [], 'Seitenfehler');
      console.log('  ✓ ' + name); passed++;
    } catch (e) {
      console.error('  ✗ ' + name + '\n    ' + (e && e.message)); failed++;
    } finally { if (page) await page.context().close(); }
  }
  const open = async (page) => { await page.click('#btn-share-profile'); await page.waitForTimeout(250); };

  await test('Privat stellen, Teilen gesperrt, nach erneutem Öffnen noch privat', 'public', '', async (page, cloud) => {
    await open(page);
    let d = await dialog(page);
    assert.ok(d.open && !d.private && !d.locked && d.canShare, JSON.stringify(d));
    await page.click('label[for="visibility-private"]');
    await page.waitForTimeout(250);
    assert.deepStrictEqual(cloud.patches, [{ visibility: 'private' }]);
    d = await dialog(page);
    assert.ok(d.private && !d.locked && !d.canShare && /Nur du/.test(d.status), JSON.stringify(d));
    await page.keyboard.press('Escape');
    await page.waitForTimeout(100);
    assert.strictEqual((await dialog(page)).open, false);
    await open(page);
    assert.strictEqual((await dialog(page)).private, true);
  });

  await test('Wieder öffentlich stellen und Link teilen', 'private', '', async (page, cloud) => {
    await open(page);
    assert.strictEqual((await dialog(page)).private, true);
    await page.click('#visibility-private');
    await page.waitForTimeout(250);
    assert.strictEqual(cloud.visibility, 'public');
    await page.click('#btn-share-link');
    assert.deepStrictEqual(await page.evaluate(() => window.shared), [base + '?view=' + COLL]);
  });

  await test('Offline: Stand unbekannt, Schalter gesperrt, nichts behauptet', 'public', '', async (page, cloud) => {
    cloud.online = false;
    await open(page);
    const d = await dialog(page);
    assert.ok(d.locked && !d.canShare && /konnte nicht geladen/.test(d.status), JSON.stringify(d));
  });

  await test('Verbindung bricht beim Umstellen ab: keine falsche Erfolgsmeldung', 'public', '', async (page, cloud) => {
    await open(page);
    cloud.online = false;
    await page.click('#visibility-private');
    await page.waitForTimeout(300);
    const d = await dialog(page);
    assert.ok(d.locked && /konnte nicht geladen/.test(d.status), JSON.stringify(d));
    assert.strictEqual(cloud.visibility, 'public');
  });

  await test('Antwort verloren: Schalter zeigt den echten Stand der Cloud', 'public', '', async (page, cloud) => {
    await open(page);
    cloud.loseResponse = true;
    await page.click('#visibility-private');
    await page.waitForTimeout(300);
    const d = await dialog(page);
    assert.ok(d.private && !d.locked, JSON.stringify(d));
  });

  await test('Öffentlicher Link zeigt die geteilte Sammlung', 'public', '?view=' + COLL, async (page) => {
    assert.deepStrictEqual(await page.evaluate(() => db.m.map((m) => m.title)), ['Geteilter Manga']);
  });

  await test('Privater Link zeigt nichts, auch nicht die eigene lokale Sammlung', 'private', '?view=' + COLL, async (page) => {
    assert.deepStrictEqual(await page.evaluate(() => db.m), []);
    assert.ok(/privat oder existiert nicht/.test(await page.textContent('#readonly-banner')));
    assert.ok(!(await page.textContent('#main')).includes('Eigener Manga'));
    assert.ok((await page.evaluate(() => localStorage.getItem('mtDE'))).includes('Eigener Manga'), 'Lokaler Stand wurde verändert');
  });

  await browser.close();
  server.close();
  console.log(`\n${passed + failed} Tests — ${passed} bestanden, ${failed} fehlgeschlagen`);
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
