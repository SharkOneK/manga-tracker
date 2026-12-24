#!/usr/bin/env node
'use strict';

/**
 * Phase 46a — Einheitlicher Validierungs-Runner.
 *
 * Führt alle Pflicht-Checks des Manga-Trackers in einem Lauf aus, damit lokal
 * und in CI exakt dieselbe Abdeckung gilt. Verhindert Drift, bei der ein neues
 * Test-/Validator-Script in CI oder lokal vergessen wird.
 *
 * Verhalten:
 *  - Default: Fail-fast. Der erste rote Check bricht den Lauf mit dessen
 *    Exit-Code ab (unverändert gegenüber vor Phase 82 — CI verlässt sich
 *    darauf).
 *  - Optional (`--no-fail-fast`): Sammelmodus. Alle Steps laufen durch, am
 *    Ende steht ein Sammel-Report aller roten Steps; Exit-Code ist ungleich 0,
 *    sobald mindestens ein Step rot war (auch wenn der letzte Step grün war).
 *  - Vollständig offline: kein Netzwerk, kein Supabase, keine Secrets nötig.
 *  - Idempotent: schreibt höchstens nach artifacts/ (gitignored) und – falls
 *    GITHUB_STEP_SUMMARY gesetzt ist – in die GitHub-Actions-Summary.
 *
 * Bewusst NICHT ausgeführt (nur Syntax-geprüft), weil sie Argumente, Netzwerk
 * oder Secrets benötigen: die Auto-Merge-Gates, die Pipeline-/Intake-/Snapshot-
 * Runner, der Live-Smoke, die Status-Mail-Writer und die Playwright-Browser-
 * Suiten (kein Browser in CI installiert).
 *
 * Nutzung (kanonisch, funktioniert auf Windows, macOS, Linux/CI):
 *   node scripts/run-all-checks.js                  # alles, fail-fast (Default)
 *   node scripts/run-all-checks.js --no-fail-fast    # alles, Sammelmodus
 *   node scripts/run-all-checks.js --syntax-only
 *   node scripts/run-all-checks.js --run-only
 *
 *   --no-fail-fast ist mit --syntax-only und --run-only kombinierbar und wirkt
 *   dann nur auf die jeweils gewählte Phase. --syntax-only und --run-only sind
 *   NICHT gleichzeitig erlaubt (das liefe sonst still mit 0 Steps durch).
 *   Unbekannte Flags brechen den Lauf mit Exit ≠ 0 ab.
 *
 *   npm run validate / npm test           # bequemer Alias
 *   npm run coverage                      # c8 + --no-fail-fast (siehe package.json)
 *
 * Windows-Hinweis: Einige Checks (Coverage-Report, Coverage-Gap-Validator,
 * Auto-Merge-Gate-Test) starten intern eigene Node-Unterprozesse. Über den
 * zusätzlichen `npm`-Prozess-Layer kann das unter Windows/libuv in sehr tiefen
 * Spawn-Ketten "EBADF" werfen. Auf Windows daher bevorzugt direkt
 * `node scripts/run-all-checks.js` aufrufen. CI (Linux) ist nicht betroffen.
 */

const { execFileSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const repoRoot = path.resolve(__dirname, '..');
const args = process.argv.slice(2);

const KNOWN_FLAGS = ['--syntax-only', '--run-only', '--no-fail-fast'];
const unknownFlags = args.filter(a => !KNOWN_FLAGS.includes(a));
if (unknownFlags.length) {
  console.error('✖ Unbekannte(s) Flag(s): ' + unknownFlags.join(', '));
  console.error('  Bekannte Flags: ' + KNOWN_FLAGS.join(', '));
  process.exit(1);
}

const syntaxOnly = args.includes('--syntax-only');
const runOnly = args.includes('--run-only');
const failFast = !args.includes('--no-fail-fast');

if (syntaxOnly && runOnly) {
  console.error("✖ --syntax-only und --run-only sind nicht gleichzeitig erlaubt (laeuft sonst still mit 0 Steps durch).");
  process.exit(1);
}

// ── Phase 1: Syntax-Checks (node --check) ────────────────────────────────────
// Superset der heutigen CI-Syntax-Checks plus alle Lauf-/Gate-Scripts.
const SYNTAX_FILES = [
  'src/app.js',
  'src/utils.js',
  'src/supabase.js',
  'src/release-utils.js',
  'src/anilist-utils.js',
  'src/sync-merge.js',
  'scripts/run-all-checks.js',
  'scripts/validate-release-cache.js',
  'scripts/update-release-cache.js',
  'scripts/run-release-cache-pipeline.js',
  'scripts/smoke-test-static.js',
  'scripts/check-secrets.js',
  'scripts/security-audit-static.js',
  'scripts/test-stats.js',
  'scripts/test-data-integrity.js',
  'scripts/test-public-projection.js',
  'scripts/test-public-private-diff.js',
  'scripts/test-automerge-gate.js',
  'scripts/test-intake-automerge-gate.js',
  'scripts/test-release-volume-counts.js',
  'scripts/test-manga-passion-backfill.js',
  'scripts/test-release-cache-volume-counts-bridge.js',
  'scripts/test-release-volume-counts-total-bridge.js',
  'scripts/live-smoke-pages.js',
  'scripts/write-release-cache-coverage-report.js',
  'scripts/write-release-cache-coverage-summary.js',
  'scripts/write-release-cache-status-mail.js',
  'scripts/write-release-volume-counts-status-mail.js',
  'scripts/validate-release-cache-coverage-gaps.js',
  'scripts/validate-release-watchlist.js',
  'scripts/validate-release-source-review-queue.js',
  'scripts/validate-release-cache-pipeline-report.js',
  'scripts/validate-release-cache-automerge-gate.js',
  'scripts/validate-release-intake-automerge-gate.js',
  'scripts/run-release-volume-counts.js',
  'scripts/validate-release-volume-counts.js',
  'scripts/validate-release-volume-counts-automerge-gate.js',
  'scripts/validate-bot-data-automerge-gate.js',
  'scripts/test-bot-data-automerge-gate.js',
  // sync-vendor-jszip.js schreibt Dateien (vendor/, index.html) und laeuft
  // deshalb bewusst NICHT in RUN_CHECKS — nur Syntax-geprueft. Der Drift-Check
  // dazu ist scripts/validate-vendor-jszip.js (read-only).
  'scripts/sync-vendor-jszip.js',
  'scripts/validate-vendor-jszip.js',
  'scripts/validate-release-cache-volume-counts-consistency.js',
  'scripts/run-series-publication-status.js',
  'scripts/validate-series-publication-status.js',
  'scripts/test-series-publication-status.js',
  'scripts/apply-release-intake-candidates.js',
  'scripts/report-catalog-lifecycle.js',
  'scripts/update-vault-frontmatter.js',
  'scripts/sync-release-coverage-gap-docs.js',
  'scripts/audit-release-cache-coverage.js',
  'scripts/test-audit-json-contract.js',
  'scripts/test-audit-json-pipe-truncation.js',
  'scripts/lookup-isbn13.js',
  'scripts/test-isbn13-lookup.js',
  'scripts/validate-isbn-lookup-cache.js',
  'scripts/test-release-confidence-isbn.js',
  'scripts/test-filter-phase67.js',
  'scripts/test-owner-token-cleanup-phase84.js',
  'scripts/test-phase86-self-service-collection.js',
  'scripts/test-rpc-contracts.js',
  'scripts/test-ci-race-volume-count-fix.js',
  'scripts/test-consistency-grace-window.js',
  'scripts/test-anilist-provider.js',
  'scripts/tmdb-provider.js',
  'scripts/update-tmdb-catalog.js',
  'scripts/validate-tmdb-watchlist.js',
  'scripts/validate-tmdb-series-catalog.js',
  'scripts/test-tmdb-provider.js',
  'scripts/test-publisher-providers.js',
  'scripts/validate-supabase-catalog-snapshot.js',
  // Playwright-Suiten laufen mangels Browser nicht in RUN_CHECKS. Sie werden hier
  // aber syntax-geprueft — sonst rottet genau der Code still vor sich hin, den in
  // CI nie etwas ausfuehrt. Alle nutzen echtes Playwright-Chromium
  // (require('playwright'), chromium.launch()) statt eines DOM-Stubs; in CI ist
  // kein Browser installiert (playwright steht nur als devDependency, kein
  // Workflow ruft `playwright install`), dort wuerde chromium.launch() hart
  // scheitern. Phase 72 gehoert aus demselben Grund in denselben Block.
  'scripts/test-phase72-browser-integration.js',
  'scripts/test-sync-browser-integration.js',
  'scripts/test-sync-merge.js',
  'scripts/test-phase73-browser-integration.js',
  'scripts/test-phase73-tester-xss-followup.js',
  'scripts/test-phase74-browser-integration.js',
  'scripts/test-phase75-browser-integration.js',
  'scripts/test-phase78-browser-integration.js',
  'scripts/test-phase76-browser-integration.js',
  'scripts/test-phase77-browser-integration.js',
  'scripts/test-phase87-browser-integration.js',
  'scripts/test-phase88-a11y-browser-integration.js',
  'scripts/test-phase89-a11y-dialogs-browser-integration.js',
  'sw.js',
  'src/sw-register.js',
];

// ── Phase 2: Ausgeführte Checks (deckt CI ab + ergänzt fehlende Validatoren) ──
// { label, cmd, cmdArgs }
const RUN_CHECKS = [
  { label: 'Validate release cache',                cmd: 'node', cmdArgs: ['scripts/validate-release-cache.js'] },
  { label: 'Validate Supabase catalog snapshot (Phase 39d)', cmd: 'node', cmdArgs: ['scripts/validate-supabase-catalog-snapshot.js'] },
  { label: 'Write release-cache coverage report',   cmd: 'node', cmdArgs: ['scripts/write-release-cache-coverage-report.js'] },
  { label: 'Write release-cache coverage summary',  cmd: 'node', cmdArgs: ['scripts/write-release-cache-coverage-summary.js'] },
  { label: 'Validate release-cache coverage gaps',  cmd: 'node', cmdArgs: ['scripts/validate-release-cache-coverage-gaps.js'] },
  { label: 'Validate release watchlist',            cmd: 'node', cmdArgs: ['scripts/validate-release-watchlist.js'] },
  { label: 'Validate release source review queue',  cmd: 'node', cmdArgs: ['scripts/validate-release-source-review-queue.js'] },
  { label: 'Validate release-cache pipeline report',cmd: 'node', cmdArgs: ['scripts/validate-release-cache-pipeline-report.js'] },
  { label: 'Validate release volume counts',        cmd: 'node', cmdArgs: ['scripts/validate-release-volume-counts.js'] },
  { label: 'Validate release-cache/volume-count consistency', cmd: 'node', cmdArgs: ['scripts/validate-release-cache-volume-counts-consistency.js'] },
  { label: 'Smoke test — statische Struktur',       cmd: 'node', cmdArgs: ['scripts/smoke-test-static.js'] },
  { label: 'Secret check',                          cmd: 'node', cmdArgs: ['scripts/check-secrets.js'] },
  { label: 'Stats tests',                           cmd: 'node', cmdArgs: ['scripts/test-stats.js'] },
  { label: 'Data integrity tests',                  cmd: 'node', cmdArgs: ['scripts/test-data-integrity.js'] },
  { label: 'Public projection tests',               cmd: 'node', cmdArgs: ['scripts/test-public-projection.js'] },
  { label: 'Public/Private diff tests',             cmd: 'node', cmdArgs: ['scripts/test-public-private-diff.js'] },
  { label: 'Release volume count tests',            cmd: 'node', cmdArgs: ['scripts/test-release-volume-counts.js'] },
  { label: 'Validate series publication status',     cmd: 'node', cmdArgs: ['scripts/validate-series-publication-status.js'] },
  { label: 'Series publication status tests (Phase 57)', cmd: 'node', cmdArgs: ['scripts/test-series-publication-status.js'] },
  { label: 'Manga Passion backfill tests (Phase 48)', cmd: 'node', cmdArgs: ['scripts/test-manga-passion-backfill.js'] },
  { label: 'Volume-Counts-Bruecke tests',              cmd: 'node', cmdArgs: ['scripts/test-release-cache-volume-counts-bridge.js'] },
  { label: 'Volume-Counts-Total-Bruecke tests (Phase 80)', cmd: 'node', cmdArgs: ['scripts/test-release-volume-counts-total-bridge.js'] },
  { label: 'Audit JSON-Output contract (Phase 49)',   cmd: 'node', cmdArgs: ['scripts/test-audit-json-contract.js'] },
  { label: 'Audit JSON pipe-truncation guard (Phase 54b)', cmd: 'node', cmdArgs: ['scripts/test-audit-json-pipe-truncation.js'] },
  { label: 'ISBN-13 lookup tests (Backlog 3.1)',     cmd: 'node', cmdArgs: ['scripts/test-isbn13-lookup.js'] },
  { label: 'Validate ISBN lookup cache',             cmd: 'node', cmdArgs: ['scripts/validate-isbn-lookup-cache.js'] },
  { label: 'Release-confidence ISBN tests',          cmd: 'node', cmdArgs: ['scripts/test-release-confidence-isbn.js'] },
  { label: 'Filter/Suche tests (Phase 67)',          cmd: 'node', cmdArgs: ['scripts/test-filter-phase67.js'] },
  { label: 'Owner-Token-Cleanup tests (Phase 84)',   cmd: 'node', cmdArgs: ['scripts/test-owner-token-cleanup-phase84.js'] },
  { label: 'Cloud-Abgleich: Zusammenführung',        cmd: 'node', cmdArgs: ['scripts/test-sync-merge.js'] },
  { label: 'Self-Service-Collection tests (Phase 86)', cmd: 'node', cmdArgs: ['scripts/test-phase86-self-service-collection.js'] },
  { label: 'RPC contract tests (Phase 68)',          cmd: 'node', cmdArgs: ['scripts/test-rpc-contracts.js'] },
  { label: 'CI-Race volume-count fix tests (Phase 70)', cmd: 'node', cmdArgs: ['scripts/test-ci-race-volume-count-fix.js'] },
  { label: 'Consistency grace-window tests (Phase 71)', cmd: 'node', cmdArgs: ['scripts/test-consistency-grace-window.js'] },
  { label: 'AniList provider tests (Phase 73)',     cmd: 'node', cmdArgs: ['scripts/test-anilist-provider.js'] },
  { label: 'Publisher-Provider tests (Fixtures)',   cmd: 'node', cmdArgs: ['scripts/test-publisher-providers.js'] },
  { label: 'Validate TMDB watchlist',               cmd: 'node', cmdArgs: ['scripts/validate-tmdb-watchlist.js'] },
  { label: 'Validate TMDB series catalog',          cmd: 'node', cmdArgs: ['scripts/validate-tmdb-series-catalog.js'] },
  { label: 'TMDB provider tests (Phase 75)',        cmd: 'node', cmdArgs: ['scripts/test-tmdb-provider.js'] },
  { label: 'Auto-merge gate tests',                 cmd: 'node', cmdArgs: ['scripts/test-automerge-gate.js'] },
  { label: 'Intake auto-merge gate tests',          cmd: 'node', cmdArgs: ['scripts/test-intake-automerge-gate.js'] },
  { label: 'Bot-Data auto-merge gate tests (Phase 83)', cmd: 'node', cmdArgs: ['scripts/test-bot-data-automerge-gate.js'] },
  { label: 'Validate vendor jszip (Phase 83)',      cmd: 'node', cmdArgs: ['scripts/validate-vendor-jszip.js'] },
  { label: 'Security audit (static)',               cmd: 'node', cmdArgs: ['scripts/security-audit-static.js'] },
  { label: 'git diff --check (whitespace/conflict)',cmd: 'git',  cmdArgs: ['diff', '--check'] },
];

// Reporting eines roten Steps. Im Default (fail-fast) beendet der Prozess hier
// sofort mit dem Exit-Code des Steps — unverändertes Verhalten. Im Sammelmodus
// (--no-fail-fast) wird nur gemeldet; step() gibt den Status zurück, die
// Aufrufer sammeln ihn in `failures` fürs Ende.
function fail(label, cmd, cmdArgs, status) {
  console.error('');
  console.error(`✖ FAILED: ${label}`);
  console.error(`  command: ${cmd} ${cmdArgs.join(' ')}`);
  if (failFast) {
    process.exit(typeof status === 'number' && status ? status : 1);
  }
}

// Kind-Ausgabe wird über echte Datei-Deskriptoren geleitet (nicht über Pipes
// und nicht 'inherit'). Grund: tief verschachtelte synchrone Spawns
// (npm → Runner → Writer → Audit) lassen unter Windows/libuv Pipe-Handles mit
// "EBADF: bad file descriptor, write" brechen. Datei-fds sind robust dagegen.
function step(label, cmd, cmdArgs) {
  process.stdout.write(`\n▶ ${label}\n`);
  const logPath = path.join(os.tmpdir(), `mt-check-${process.pid}-${stepCount}.log`);
  const fd = fs.openSync(logPath, 'w');
  let status = 0;
  try {
    execFileSync(cmd, cmdArgs, {
      cwd: repoRoot,
      stdio: ['ignore', fd, fd],
      windowsHide: true,
    });
  } catch (e) {
    status = (typeof e.status === 'number' && e.status) ? e.status : 1;
  } finally {
    fs.closeSync(fd);
  }
  let out = '';
  try { out = fs.readFileSync(logPath, 'utf8'); } catch (_) { /* ignore */ }
  try { fs.unlinkSync(logPath); } catch (_) { /* ignore */ }
  if (out && out.trim()) process.stdout.write(out.endsWith('\n') ? out : out + '\n');
  if (status) fail(label, cmd, cmdArgs, status);
  return status;
}

const startedAt = Date.now();
let stepCount = 0;
// Sammelt rote Steps im Sammelmodus (--no-fail-fast). Im Default (fail-fast)
// bleibt das Array leer, weil fail() den Prozess beim ersten roten Step schon
// beendet hat.
const failures = [];

if (!runOnly) {
  console.log('────────────────────────────────────────────────────────');
  console.log(' Phase 1 — Syntax checks (node --check)');
  console.log('────────────────────────────────────────────────────────');
  for (const file of SYNTAX_FILES) {
    const label = `syntax: ${file}`;
    const cmdArgs = ['--check', file];
    const status = step(label, 'node', cmdArgs);
    if (status) failures.push({ label, cmd: 'node', cmdArgs, status });
    stepCount += 1;
  }
}

if (!syntaxOnly) {
  console.log('\n────────────────────────────────────────────────────────');
  console.log(' Phase 2 — Validators & tests');
  console.log('────────────────────────────────────────────────────────');
  for (const check of RUN_CHECKS) {
    const status = step(check.label, check.cmd, check.cmdArgs);
    if (status) failures.push({ label: check.label, cmd: check.cmd, cmdArgs: check.cmdArgs, status });
    stepCount += 1;
  }
}

const seconds = ((Date.now() - startedAt) / 1000).toFixed(1);

// Sammel-Report: nur erreichbar im Sammelmodus, da fail-fast oben schon
// beendet hätte. Exit-Code: der des ersten roten Steps, sonst 1.
if (failures.length) {
  console.error('\n────────────────────────────────────────────────────────');
  console.error(`✖ SAMMEL-REPORT — ${failures.length} von ${stepCount} Steps rot`);
  console.error('────────────────────────────────────────────────────────');
  for (const f of failures) {
    console.error(`  ✖ ${f.label}`);
    console.error(`    command: ${f.cmd} ${f.cmdArgs.join(' ')}`);
    console.error(`    exit code: ${f.status}`);
  }
  console.error('────────────────────────────────────────────────────────');
  process.exit((failures[0] && failures[0].status) || 1);
}

console.log('\n────────────────────────────────────────────────────────');
console.log(`✓ ALL CHECKS PASSED — ${stepCount} steps in ${seconds}s`);
console.log('────────────────────────────────────────────────────────');
