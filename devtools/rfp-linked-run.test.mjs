import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import test from 'node:test';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

// A whole Friday run in preview mode where HigherGov's set for the portal listing is complete
// and also has a PDF linking to two requirement files and a certification form
// (ISA_RFP_LINKED_SCENARIO in devtools/fixtures/weekly-run.mjs).
async function runLinked(scenario, { enabled }) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'isa-linked-run-'));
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
          ISA_RFP_LINKED_SCENARIO: scenario, ...(enabled ? { RFP_LINKED_FETCH_ENABLED: '1' } : {}),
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
    const markdown = await fs.readFile(path.join(reports, '2026-10-16.md'), 'utf8');
    const audit = (await fs.readFile(path.join(reports, 'audit', '2026-10-16.jsonl'), 'utf8')).trim().split('\n').map(line => JSON.parse(line));
    const entry = results.entries.find(item => item.title === 'Synthetic Case Management Portal');
    const resources = path.join(root, 'RFPs', '1-pre-submission', entry.slug, 'resources');
    const manifestText = await fs.readFile(path.join(resources, '_document-manifest.json'), 'utf8');
    return { stderr, markdown, entry, manifestText, line: audit.find(item => item.rfp.slug === entry.slug), auditText: JSON.stringify(audit),
      requests: [...stderr.matchAll(/\[fixture\] linked request (\S+)/g)].map(match => match[1]) };
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
}

test('Friday run: the requirement files the RFP links to are fetched, read and scored with the set', async () => {
  const { entry, line, requests, manifestText, auditText, stderr } = await runLinked('1', { enabled: true });
  assert.equal(entry.scoredFrom, 'documents');
  assert.equal(line.documents.status, 'full-text');
  assert.deepEqual(line.documents.files.filter(file => file.source === 'linked').map(file => [file.name, file.read]),
    [['Synthetic_Security_Requirements.txt', true], ['Responsible_AI_Requirements.txt', true]]);
  assert.deepEqual(line.documents.linked.files.map(file => file.outcome), ['downloaded', 'downloaded']);
  assert.deepEqual(line.documents.linked.skipped.map(item => [item.name, item.reason]),
    [['Byrd_Anti-Lobbying_Certification-_Solicitation_OpenGov.pdf', 'not-requirements']]);
  // robots.txt and the two files, nothing else: the form was never requested.
  assert.deepEqual(requests.sort(), [
    'example.test/files/Synthetic_Security_Requirements.txt', 'example.test/robots.txt',
    'government-project.s3.us-west-2.amazonaws.com/1/Responsible_AI_Requirements.txt', 'government-project.s3.us-west-2.amazonaws.com/robots.txt',
  ]);
  assert.doesNotMatch(manifestText + auditText, /fixture-token/);
  assert.equal(entry.linkedNote, null);
  assert.match(stderr, /\[rfp-linked\] \S+ links=3 chosen=2 saved=2/);
});

test('Friday run: a dead linked file leaves the RFP scored, and the report says which file to get', async () => {
  const { entry, line, markdown } = await runLinked('dead', { enabled: true });
  assert.equal(entry.scoredFrom, 'documents');
  assert.equal(line.documents.status, 'full-text');
  assert.deepEqual(line.documents.linked.files.map(file => [file.name, file.outcome]),
    [['Synthetic_Security_Requirements.txt', 'downloaded'], ['Responsible_AI_Requirements.txt', 'failed']]);
  assert.equal(entry.linkedNote, "The RFP links a requirements file (Responsible AI Requirements) that couldn't be downloaded; get it from the agency posting.");
  assert.ok(['strong', 'worth'].includes(entry.tier), entry.tier);
  assert.match(markdown, /- Not read: The RFP links a requirements file \(Responsible AI Requirements\)/);
});

test('Friday run with the flag off: no linked file is requested, and the audit lists what would have been', async () => {
  const { entry, line, requests, stderr } = await runLinked('1', { enabled: false });
  assert.deepEqual(requests, []);
  assert.equal(entry.scoredFrom, 'documents');
  assert.ok(!line.documents.files.some(file => file.source === 'linked'));
  assert.deepEqual(line.documents.linked.files.map(file => file.outcome), ['not-attempted', 'not-attempted']);
  assert.equal(entry.linkedNote, null);
  assert.doesNotMatch(stderr, /\[rfp-linked\]/);
});
