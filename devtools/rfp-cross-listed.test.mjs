import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import test from 'node:test';
import { solicitationKeys, solicitationMatch, solicitationNumber } from '../workspace/scripts/weekly-rfp-pursue-decision.mjs';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

// A whole Friday run in preview mode with the portal RFP listed a second time under another
// title and agency name (ISA_RFP_CROSS_LISTED in devtools/fixtures/weekly-run.mjs).
async function runCrossListed(scenario, extraEnv = {}) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'isa-cross-listed-'));
  try {
    const pipeline = path.join(root, 'RFP-pipeline');
    await fs.mkdir(path.join(root, 'tools'), { recursive: true });
    await fs.mkdir(path.join(pipeline, 'candidates'), { recursive: true });
    await fs.writeFile(path.join(root, 'tools', 'highergov-config.json'), JSON.stringify({ searchId: 'fixture-search', sourceType: 'sled', pageSize: 25, safetyLagDays: 1, seamgenProfile: {} }));
    await fs.writeFile(path.join(pipeline, 'state.json'), `${JSON.stringify({ schemaVersion: 1, searchId: 'fixture-search', highWaterCapturedDate: '2026-10-08', quota: {}, days: {} }, null, 2)}\n`);
    await fs.writeFile(path.join(pipeline, 'seen.csv'), 'version_key,opp_key,captured_date,seen_utc\n');
    const stderr = await new Promise((resolve, reject) => {
      const child = spawn(process.execPath, [
        '--import', pathToFileURL(path.join(repoRoot, 'devtools', 'fixtures', 'weekly-run.mjs')).href,
        path.join(repoRoot, 'workspace', 'scripts', 'weekly-rfp-pursue-decision.mjs'),
      ], {
        cwd: repoRoot,
        env: {
          WORKSPACE_DIR: root, HIGHERGOV_API_KEY: 'fixture-key', RFP_RUN_DATE: '2026-10-16',
          RFP_INTAKE_REPLAY: '2026-10-08:2026-10-08', RFP_DOCUMENT_FETCH_ENABLED: '1', RFP_DELIVERY: 'preview',
          NO_TELEGRAM: '1', RFP_EMAIL_TO: 'fixture@example.test', TELEGRAM_TARGET: 'fixture',
          ISA_RFP_CROSS_LISTED: scenario, ...extraEnv,
          PATH: path.dirname(process.execPath),
          ...(process.env.SYSTEMROOT ? { SYSTEMROOT: process.env.SYSTEMROOT } : {}),
        },
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      let text = '';
      child.stderr.on('data', chunk => { text += chunk.toString(); });
      child.on('error', reject);
      child.on('close', code => (code === 0 ? resolve(text) : reject(new Error(text || `weekly run exited ${code}`))));
    });
    const reports = path.join(root, 'reports', 'new-rfp-qualification');
    const results = JSON.parse(await fs.readFile(path.join(reports, '2026-10-16.json'), 'utf8'));
    const audit = (await fs.readFile(path.join(reports, 'audit', '2026-10-16.jsonl'), 'utf8')).trim().split('\n').map(line => JSON.parse(line));
    const portalLike = /Case Management Portal|Casework Portal/;
    const duplicates = audit.filter(line => line.outcome.reason === 'duplicate' && line.outcome.detail === 'documents');
    const candidates = {};
    for (const line of duplicates) {
      candidates[line.rfp.slug] = await fs.readFile(path.join(pipeline, 'candidates', line.rfp.slug, 'candidate.md'), 'utf8');
    }
    return { stderr, audit, duplicates, candidates, entries: results.entries.filter(entry => portalLike.test(entry.title)),
      scored: results.entries.filter(entry => portalLike.test(entry.title) && Number.isFinite(entry.score) && entry.scoredFrom === 'documents') };
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
}

test('Friday run: the same solicitation file under another listing is scored once', async () => {
  const { entries, scored, duplicates, candidates, stderr } = await runCrossListed('file');
  assert.equal(entries.length, 1);
  assert.equal(scored.length, 1);
  assert.equal(duplicates.length, 1);
  const [copy] = duplicates;
  assert.notEqual(copy.rfp.title, scored[0].title);
  assert.equal(copy.outcome.why, `Same RFP as "${scored[0].title}" (the same solicitation file), which was scored instead.`);
  assert.equal(copy.outcome.decision, 'Skipped before the full-text score');
  assert.match(stderr, /same RFP as ".+" \(the same solicitation file\), not scored again/);
  // The skipped copy's files were read, so the audit lists them, and candidate.md says why
  // it has no score and which RFP was scored instead.
  assert.equal(copy.documents.status, 'full-text');
  assert.deepEqual(copy.documents.files.map(file => [file.name, file.read]),
    [['Synthetic RFP Solicitation.txt', true], ['Statement of Work Requirements.txt', true]]);
  const state = candidates[copy.rfp.slug];
  assert.match(state, /^qualification_status: "?duplicate"?$/m);
  assert.match(state, new RegExp(`^duplicate_of: "?${scored[0].slug}"?$`, 'm'));
});

test('Friday run: a short file shared by two listings (a portal cover sheet) does not make them one RFP', async () => {
  const { entries, duplicates } = await runCrossListed('cover');
  assert.equal(entries.length, 2);
  assert.equal(duplicates.length, 0);
});

test('Friday run: two solicitation files stating the same RFP number, due date and state are one RFP', async () => {
  const { entries, duplicates } = await runCrossListed('number');
  assert.equal(entries.length, 1);
  assert.equal(duplicates.length, 1);
  assert.match(duplicates[0].outcome.why, /\(RFP number 2026-77, same due date and state\)/);
});

test('Friday run: the same RFP number is a different RFP on another due date, or when no state is known', async () => {
  for (const scenario of ['other-due', 'no-state']) {
    const { entries, duplicates } = await runCrossListed(scenario);
    assert.equal(entries.length, 2, scenario);
    assert.equal(duplicates.length, 0, scenario);
  }
});

test('Friday run: the same RFP number, due date and state from an unrelated agency is a different RFP', async () => {
  const { entries, duplicates } = await runCrossListed('other-agency');
  assert.equal(entries.length, 2);
  assert.equal(duplicates.length, 0);
});

test('Friday run: a copy is scored when the first listing of the same RFP ended unscored', async () => {
  // Whichever listing reaches full-text scoring first has its answer rejected; the other must
  // still be scored rather than skipped as its duplicate.
  const { entries, scored, duplicates, stderr } = await runCrossListed('file', { ISA_RFP_FIXTURE_FULLTEXT_REJECT: 'first' });
  const rejected = stderr.match(/\[fixture\] full-text answer rejected for (\S+)/)[1];
  assert.equal(duplicates.length, 0);
  assert.equal(entries.length, 2);
  assert.equal(scored.length, 1);
  assert.notEqual(scored[0].slug, rejected);
});

test('the RFP number is read from the top of the solicitation, and a bare year is not one', () => {
  assert.equal(solicitationNumber('REQUEST FOR PROPOSAL\nNo. 2027-15\nCountywide Website Redesign'), '2027-15');
  assert.equal(solicitationNumber('Solicitation Number: ITB-115 for janitorial services'), 'ITB-115');
  assert.equal(solicitationNumber('RFP #26–0042.'), '26-0042');
  assert.equal(solicitationNumber('RFP 2027 Website Redesign. Bidders must register.'), '');
  assert.equal(solicitationNumber('Request for Proposals for a new website'), '');
  assert.equal(solicitationNumber('Solicitation: 01/15/2027. Bid No. 2027-03-B'), '2027-03-B');
  assert.equal(solicitationNumber('RFP 2027-15 Countywide Website Redesign'), '2027-15');
  // A version or an amount is not a number.
  assert.equal(solicitationNumber('RFP v2.0 for website hosting'), '');
  assert.equal(solicitationNumber('Bid 1.5 million in improvements'), '');
  assert.equal(solicitationNumber('RFP V2-1 draft'), '');
  // A heading that names the acronym in brackets.
  assert.equal(solicitationNumber('REQUEST FOR PROPOSAL (RFP) No. 2027-15 Website Redesign'), '2027-15');
  assert.equal(solicitationNumber('Invitation for Bid (IFB) #26-0042'), '26-0042');
  // Ordinary phrases are not numbers.
  assert.equal(solicitationNumber('RFP 10-year managed hosting'), '');
  assert.equal(solicitationNumber('RFP 24/7 support desk'), '');
  assert.equal(solicitationNumber(`${'x '.repeat(2500)}RFP No. 99-1`), '');
});

test('solicitation keys need a solicitation, and a number only counts with a real state and a due date', () => {
  const primary = { local_file_name: 'rfp.pdf', hash: 'abc' };
  const documents = [{ file: 'rfp.pdf', text: 'REQUEST FOR PROPOSAL\nNo. 2027-15' }];
  assert.deepEqual(solicitationKeys({ manifest: {}, documents }), []);
  // Short text: neither the file nor its text identifies the RFP, only the stated number does.
  assert.deepEqual(solicitationKeys({ manifest: { primary_document: primary }, documents, state: 'sc', due: '2027-02-04' }),
    ['number:SC|2027-02-04|2027-15']);
  // candidate.md writes a missing pop_state as "unknown".
  for (const state of ['', 'unknown', 'South Carolina']) {
    assert.deepEqual(solicitationKeys({ manifest: { primary_document: primary }, documents, state, due: '2027-02-04' }), [], state);
  }
  // Long text gets a file key and a text key, so a re-saved copy of the same PDF still matches.
  const long = 'Scope of services. '.repeat(200);
  const a = solicitationKeys({ manifest: { primary_document: { local_file_name: 'a.pdf', hash: '1' } }, documents: [{ file: 'a.pdf', text: long }] });
  assert.equal(a[0], 'file:1');
  const b = solicitationKeys({ manifest: { primary_document: { local_file_name: 'b.pdf', hash: '2' } }, documents: [{ file: 'b.pdf', text: `  ${long.toUpperCase()}` }] });
  const first = { title: 'First', slug: 'first', agency: 'City of Fresno' };
  assert.deepEqual(solicitationMatch(b, new Map(a.map(key => [key, first])), { agency: 'Kern County' }),
    { ...first, how: 'the same solicitation text' });
  assert.equal(solicitationMatch(['file:zzz'], new Map([['file:abc', first]])), null);

  // A number match also needs the same agency by sameAgency() (Dorchester, Dec 18).
  const seen = new Map([['number:SC|2027-02-04|2027-15', { title: 'County Website Redesign', slug: 'a', agency: 'Dorchester County Career and Technology Center' }]]);
  assert.match(solicitationMatch(['number:SC|2027-02-04|2027-15'], seen, { agency: 'Dorchester County' }).how, /RFP number 2027-15/);
  for (const agency of ['Charleston County', 'County of Horry Department of Information Technology', '']) {
    assert.equal(solicitationMatch(['number:SC|2027-02-04|2027-15'], seen, { agency }), null, agency);
  }
});
