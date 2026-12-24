#!/usr/bin/env node
'use strict';

/**
 * Sichert die GitHub-Abläufe ab (offline):
 *  1. Fremde Aktionen sind auf einen vollständigen Commit festgelegt.
 *  2. Bot-PRs werden nur über scripts/merge-bot-pr.js gemerged.
 *  3. merge-bot-pr.js merged ausschließlich nach grünen Prüfungen.
 */

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { parseArgs, run, REQUIRED_WORKFLOWS } = require('./merge-bot-pr.js');

const workflowDir = path.resolve(__dirname, '..', '.github', 'workflows');
const workflows = fs.readdirSync(workflowDir)
  .filter(name => /\.ya?ml$/.test(name))
  .map(name => ({ name, text: fs.readFileSync(path.join(workflowDir, name), 'utf8') }));

const tests = [];
const test = (name, fn) => tests.push({ name, fn });

test('Alle Aktionen sind auf einen Commit festgelegt, mit Versionskommentar', () => {
  let count = 0;
  for (const { name, text } of workflows) {
    for (const [, ref] of text.matchAll(/^\s*(?:-\s*)?uses:\s*(.+)$/gm)) {
      if (ref.startsWith('./')) continue;
      count++;
      assert.match(ref, /^[\w.-]+\/[\w./-]+@[0-9a-f]{40} # v\d[\w.]*$/, name + ': ' + ref);
    }
  }
  assert.ok(count > 0, 'keine Aktionen gefunden');
});

test('Kein Ablauf merged an merge-bot-pr.js vorbei oder pusht auf main', () => {
  for (const { name, text } of workflows) {
    assert.ok(!/gh pr merge|git push|pulls\/[^\s]*\/merge/.test(text), name);
  }
});

test('Abläufe mit merge-bot-pr.js dürfen Prüfungen starten', () => {
  const users = workflows.filter(w => w.text.includes('node scripts/merge-bot-pr.js'));
  assert.strictEqual(users.length, 6);
  for (const { name, text } of users) assert.match(text, /^ {2}actions: write$/m, name);
});

test('Jeder Bot-PR bekommt Prüfungen', () => {
  for (const { name, text } of workflows) {
    const created = (text.match(/uses: peter-evans\/create-pull-request@/g) || []).length;
    const checked = (text.match(/node scripts\/merge-bot-pr\.js/g) || []).length;
    assert.strictEqual(checked, created, name);
  }
});

test('Pflicht-Prüfungen lassen sich per workflow_dispatch starten', () => {
  for (const required of REQUIRED_WORKFLOWS) {
    const wf = workflows.find(w => w.name === required);
    assert.ok(wf && /^ {2}workflow_dispatch:/m.test(wf.text), required);
  }
});

const SHA = 'a'.repeat(40);
const REPO = 'Owner/repo';

function scenario({ ci = 'success', codeql = 'success', headSha = SHA, headRepo = REPO, stale = null, appear = true, mergeErrors = 0 } = {}) {
  const calls = [];
  const started = new Set();
  let clock = 0;
  const conclusions = { 'ci.yml': ci, 'codeql.yml': codeql };
  const api = async (method, apiPath, body) => {
    calls.push({ method, apiPath, body });
    if (method === 'GET' && apiPath === '/pulls/7') {
      return { state: 'open', base: { ref: 'main' }, head: { ref: 'automated/x', sha: headSha, repo: { full_name: headRepo } } };
    }
    const wf = (apiPath.match(/workflows\/([\w.]+)\//) || [])[1];
    if (method === 'POST') { started.add(wf); return null; }
    if (method === 'GET') {
      const runs = stale ? [{ id: 1, status: 'completed', conclusion: stale }] : [];
      if (started.has(wf) && appear) runs.unshift({ id: 2, status: 'completed', conclusion: conclusions[wf], html_url: 'u' });
      return { workflow_runs: runs };
    }
    if (method === 'PUT' && mergeErrors-- > 0) throw Object.assign(new Error('not yet'), { status: 405 });
    return null;
  };
  const deps = { api, repo: REPO, sleep: async ms => { clock += ms; }, now: () => clock, log: () => {} };
  const merges = () => calls.filter(c => c.method === 'PUT');
  return { deps, calls, merges };
}

const OPTS = { pr: '7', branch: 'automated/x', sha: SHA, deleteBranch: false, checksOnly: false };

test('Merged genau den geprüften Commit, wenn alles grün ist', async () => {
  const s = scenario();
  await run(OPTS, s.deps);
  assert.deepStrictEqual(s.merges().map(c => c.body), [{ merge_method: 'squash', sha: SHA }]);
});

test('Merged nicht bei roter oder abgebrochener Prüfung', async () => {
  for (const bad of [{ ci: 'failure' }, { codeql: 'failure' }, { ci: 'cancelled' }, { codeql: 'skipped' }]) {
    const s = scenario(bad);
    await assert.rejects(run(OPTS, s.deps), /nicht grün/);
    assert.strictEqual(s.merges().length, 0);
  }
});

test('Ein älterer grüner Lauf ersetzt keinen neuen, ausbleibender Lauf endet mit Fehler', async () => {
  const s = scenario({ stale: 'success', appear: false });
  await assert.rejects(run(OPTS, s.deps), /Zeitüberschreitung/);
  assert.strictEqual(s.merges().length, 0);
});

test('Merged nicht bei verändertem PR oder fremdem Repository', async () => {
  for (const bad of [{ headSha: 'b'.repeat(40) }, { headRepo: 'evil/repo' }]) {
    const s = scenario(bad);
    await assert.rejects(run(OPTS, s.deps));
    assert.ok(s.calls.every(c => c.method === 'GET'));
  }
});

test('Wiederholt den Merge kurz, gibt aber irgendwann auf', async () => {
  const ok = scenario({ mergeErrors: 2 });
  await run(OPTS, ok.deps);
  assert.strictEqual(ok.merges().length, 3);
  const bad = scenario({ mergeErrors: 99 });
  await assert.rejects(run(OPTS, bad.deps), /not yet/);
  assert.strictEqual(bad.merges().length, 5);
});

test('--checks-only startet Prüfungen, merged aber nie', async () => {
  const s = scenario();
  await run({ ...OPTS, sha: null, checksOnly: true }, s.deps);
  assert.strictEqual(s.calls.filter(c => c.method === 'POST').length, REQUIRED_WORKFLOWS.length);
  assert.strictEqual(s.merges().length, 0);
});

test('Argumente: Merge ohne geprüften Commit oder auf fremdem Branch wird abgelehnt', () => {
  assert.throws(() => parseArgs(['--pr', '7', '--branch', 'automated/x']), /--sha/);
  assert.throws(() => parseArgs(['--pr', '7', '--branch', 'main', '--sha', SHA]), /--branch/);
  assert.strictEqual(parseArgs(['--pr', '7', '--branch', 'automated/x', '--checks-only']).checksOnly, true);
});

(async () => {
  let failed = 0;
  for (const { name, fn } of tests) {
    try { await fn(); console.log('✓ ' + name); }
    catch (err) { failed++; console.error('✗ ' + name + '\n  ' + err.message); }
  }
  console.log('\n' + (tests.length - failed) + '/' + tests.length + ' Tests bestanden');
  process.exit(failed ? 1 : 0);
})();
