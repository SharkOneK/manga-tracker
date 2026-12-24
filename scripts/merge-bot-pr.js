#!/usr/bin/env node
'use strict';

/**
 * Merged einen Bot-PR erst, wenn alle Prüfungen auf genau diesem Commit grün sind.
 *
 * Hintergrund: Für PRs, die mit dem GITHUB_TOKEN erstellt werden, führt GitHub die
 * `pull_request`-Workflows nicht aus (Endlosschleifen-Schutz). `workflow_dispatch` ist
 * davon ausgenommen. Dieses Skript startet die Pflicht-Workflows deshalb selbst auf dem
 * PR-Branch, wartet auf das Ergebnis und merged danach genau den geprüften Commit.
 *
 * Fail-closed: roter, abgebrochener oder ausbleibender Lauf, Zeitüberschreitung oder ein
 * zwischenzeitlich veränderter PR → Exit 1, kein Merge.
 *
 * Nutzung (in GitHub Actions, benötigt contents/pull-requests/actions: write):
 *   node scripts/merge-bot-pr.js --pr 12 --branch automated/x --sha <sha> [--delete-branch]
 *   node scripts/merge-bot-pr.js --pr 12 --branch automated/x --checks-only
 *
 * --checks-only startet nur die Prüfungen (für PRs, die ein Mensch merged).
 */

const REQUIRED_WORKFLOWS = ['ci.yml', 'codeql.yml'];
const POLL_MS = 15 * 1000;
const TIMEOUT_MS = 20 * 60 * 1000;
const MERGE_ATTEMPTS = 5;

function parseArgs(argv) {
  const opts = { pr: null, branch: null, sha: null, deleteBranch: false, checksOnly: false };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--delete-branch') opts.deleteBranch = true;
    else if (arg === '--checks-only') opts.checksOnly = true;
    else if (arg === '--pr' || arg === '--branch' || arg === '--sha') {
      const value = argv[++i];
      if (!value || value.startsWith('--')) throw new Error(arg + ' braucht einen Wert');
      opts[arg.slice(2)] = value;
    } else throw new Error('Unbekanntes Argument: ' + arg);
  }
  if (!/^\d+$/.test(opts.pr || '')) throw new Error('--pr muss eine PR-Nummer sein');
  if (!/^automated\/[\w.-]+$/.test(opts.branch || '')) throw new Error('--branch muss ein automated/-Branch sein');
  if (!opts.checksOnly && !/^[0-9a-f]{40}$/.test(opts.sha || '')) {
    throw new Error('--sha (vom Gate geprüfter Commit) ist für den Merge Pflicht');
  }
  return opts;
}

function createApi({ repo, token, fetchImpl = fetch, baseUrl = 'https://api.github.com' }) {
  return async function api(method, apiPath, body) {
    const res = await fetchImpl(baseUrl + '/repos/' + repo + apiPath, {
      method,
      headers: {
        Accept: 'application/vnd.github+json',
        Authorization: 'Bearer ' + token,
        'X-GitHub-Api-Version': '2022-11-28',
      },
      body: body ? JSON.stringify(body) : undefined,
    });
    const text = await res.text();
    let data = null;
    try { data = text ? JSON.parse(text) : null; } catch { /* keine JSON-Antwort */ }
    if (!res.ok) {
      const err = new Error(method + ' ' + apiPath + ' → HTTP ' + res.status + ': ' + ((data && data.message) || ''));
      err.status = res.status;
      throw err;
    }
    return data;
  };
}

async function run(opts, { api, repo, sleep, now, log }) {
  const pr = await api('GET', '/pulls/' + opts.pr);
  const headRepo = pr.head.repo && pr.head.repo.full_name;
  if (pr.state !== 'open') throw new Error('PR ist nicht offen');
  if (pr.base.ref !== 'main') throw new Error('PR zielt nicht auf main');
  if (pr.head.ref !== opts.branch || !headRepo || headRepo.toLowerCase() !== repo.toLowerCase()) {
    throw new Error('PR gehört nicht zum erwarteten Branch ' + opts.branch);
  }
  const sha = opts.sha || pr.head.sha;
  if (pr.head.sha !== sha) throw new Error('PR-Stand weicht vom geprüften Commit ab');

  const listRuns = async workflow => {
    const query = '?event=workflow_dispatch&per_page=50&head_sha=' + sha;
    return (await api('GET', '/actions/workflows/' + workflow + '/runs' + query)).workflow_runs || [];
  };

  // Frühere Läufe merken, damit nur das Ergebnis des hier gestarteten Laufs zählt.
  const known = new Map();
  for (const workflow of REQUIRED_WORKFLOWS) {
    known.set(workflow, new Set((await listRuns(workflow)).map(r => r.id)));
    await api('POST', '/actions/workflows/' + workflow + '/dispatches', { ref: opts.branch });
    log('Prüfung gestartet: ' + workflow + ' auf ' + sha.slice(0, 7));
  }
  if (opts.checksOnly) return { merged: false };

  const deadline = now() + TIMEOUT_MS;
  const pending = new Set(REQUIRED_WORKFLOWS);
  while (pending.size) {
    if (now() > deadline) throw new Error('Zeitüberschreitung, offen: ' + [...pending].join(', '));
    await sleep(POLL_MS);
    for (const workflow of [...pending]) {
      let runs;
      try {
        runs = await listRuns(workflow);
      } catch (err) {
        // Kurzer Netz- oder Serverfehler beim Abfragen: weiter warten, die Frist bleibt.
        if (err.status && err.status < 500) throw err;
        log('Abfrage fehlgeschlagen, neuer Versuch: ' + err.message);
        continue;
      }
      const own = runs.find(r => !known.get(workflow).has(r.id));
      if (!own || own.status !== 'completed') continue;
      if (own.conclusion !== 'success') {
        throw new Error('Prüfung ' + workflow + ' ist nicht grün (' + own.conclusion + '): ' + own.html_url);
      }
      log('Prüfung grün: ' + workflow);
      pending.delete(workflow);
    }
  }

  // 405 = GitHub hat Mergefähigkeit/Checks noch nicht fertig ausgewertet → kurz erneut versuchen.
  // `sha` stellt sicher, dass nur der geprüfte Commit gemerged wird (sonst 409).
  for (let attempt = 1; ; attempt++) {
    try {
      await api('PUT', '/pulls/' + opts.pr + '/merge', { merge_method: 'squash', sha });
      break;
    } catch (err) {
      if (err.status !== 405 || attempt >= MERGE_ATTEMPTS) throw err;
      log('Merge noch nicht möglich (' + err.message + '), neuer Versuch');
      await sleep(POLL_MS);
    }
  }
  log('PR #' + opts.pr + ' gemerged');

  if (opts.deleteBranch) {
    try {
      await api('DELETE', '/git/refs/heads/' + opts.branch);
    } catch (err) {
      log('::warning::Branch nicht gelöscht: ' + err.message);
    }
  }
  return { merged: true };
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const repo = process.env.GITHUB_REPOSITORY;
  const token = process.env.GH_TOKEN;
  if (!repo || !token) throw new Error('GITHUB_REPOSITORY und GH_TOKEN werden benötigt');
  await run(opts, {
    api: createApi({ repo, token }),
    repo,
    sleep: ms => new Promise(resolve => setTimeout(resolve, ms)),
    now: Date.now,
    log: msg => console.log(msg),
  });
}

if (require.main === module) {
  main().catch(err => {
    console.error('::error::' + err.message);
    process.exit(1);
  });
}

module.exports = { parseArgs, run, REQUIRED_WORKFLOWS };
