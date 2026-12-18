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
async function runCrossListed(scenario) {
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
          ISA_RFP_CROSS_LISTED: scenario,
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
    return { stderr, audit, scored: results.entries.filter(entry => portalLike.test(entry.title)),
      duplicates: audit.filter(line => line.outcome.reason === 'duplicate' && line.outcome.detail === 'documents') };
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
}

test('Friday run: the same solicitation file under another listing is scored once', async () => {
  const { scored, duplicates, stderr } = await runCrossListed('file');
  assert.equal(scored.length, 1);
  assert.equal(scored[0].scoredFrom, 'documents');
  assert.equal(duplicates.length, 1);
  const [copy] = duplicates;
  assert.notEqual(copy.rfp.title, scored[0].title);
  assert.equal(copy.outcome.why, `Same RFP as "${scored[0].title}" (the same solicitation file), which was scored instead.`);
  assert.equal(copy.outcome.decision, 'Skipped before the full-text score');
  assert.match(stderr, /same RFP as ".+" \(the same solicitation file\), not scored again/);
});

test('Friday run: two solicitation files stating the same RFP number, due date and state are one RFP', async () => {
  const { scored, duplicates } = await runCrossListed('number');
  assert.equal(scored.length, 1);
  assert.equal(duplicates.length, 1);
  assert.match(duplicates[0].outcome.why, /\(RFP number 2026-77, same due date and state\)/);
});

test('Friday run: the same RFP number due on another date is a different RFP', async () => {
  const { scored, duplicates } = await runCrossListed('other-due');
  assert.equal(scored.length, 2);
  assert.equal(duplicates.length, 0);
});

test('the RFP number is read from the top of the solicitation, and a bare year is not one', () => {
  assert.equal(solicitationNumber('REQUEST FOR PROPOSAL\nNo. 2027-15\nCountywide Website Redesign'), '2027-15');
  assert.equal(solicitationNumber('Solicitation Number: ITB-115 for janitorial services'), 'ITB-115');
  assert.equal(solicitationNumber('RFP #26–0042.'), '26-0042');
  assert.equal(solicitationNumber('RFP 2027 Website Redesign. Bidders must register.'), '');
  assert.equal(solicitationNumber('Request for Proposals for a new website'), '');
  assert.equal(solicitationNumber('Solicitation: 01/15/2027. Bid No. 2027-03-B'), '2027-03-B');
  assert.equal(solicitationNumber(`${'x '.repeat(2500)}RFP No. 99-1`), '');
});

test('solicitation keys need a solicitation, and a number only counts with its state and due date', () => {
  const primary = { local_file_name: 'rfp.pdf', hash: 'abc' };
  const documents = [{ file: 'rfp.pdf', text: 'REQUEST FOR PROPOSAL\nNo. 2027-15' }];
  assert.deepEqual(solicitationKeys({ manifest: {}, documents }), []);
  assert.deepEqual(solicitationKeys({ manifest: { primary_document: primary }, documents, state: 'sc', due: '2027-02-04' }),
    ['file:abc', 'number:SC|2027-02-04|2027-15']);
  assert.deepEqual(solicitationKeys({ manifest: { primary_document: primary }, documents, state: '', due: '2027-02-04' }), ['file:abc']);
  // Long text gets its own key, so a re-saved copy of the same PDF still matches.
  const long = 'Scope of services. '.repeat(200);
  const a = solicitationKeys({ manifest: { primary_document: { local_file_name: 'a.pdf', hash: '1' } }, documents: [{ file: 'a.pdf', text: long }] });
  const b = solicitationKeys({ manifest: { primary_document: { local_file_name: 'b.pdf', hash: '2' } }, documents: [{ file: 'b.pdf', text: `  ${long.toUpperCase()}` }] });
  assert.deepEqual(solicitationMatch(b, new Map(a.map(key => [key, 'First']))), { title: 'First', how: 'the same solicitation text' });
  assert.equal(solicitationMatch(['file:zzz'], new Map([['file:abc', 'First']])), null);
});
