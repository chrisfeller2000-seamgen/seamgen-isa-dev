import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import test from 'node:test';
import { renderMarkdown } from '../workspace/scripts/rfp-report.mjs';
import { applyRescore, pathWithHomebrew, prepareRescoreEmail, pursueRecipients, sendRescoreEmail, uploadRescoreDocuments, weeklyJobRunning } from '../workspace/scripts/rfp-rescore.mjs';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const fixture = pathToFileURL(path.join(repoRoot, 'devtools', 'fixtures', 'weekly-run.mjs')).href;

// One offline process: the weekly job or the rescore script, with the recorded judge and a
// fetch that fails any request the fixture doesn't serve.
function run(script, workspaceDir, args = [], env = {}) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, ['--import', fixture, path.join(repoRoot, 'workspace', 'scripts', script), ...args], {
      cwd: repoRoot,
      env: {
        WORKSPACE_DIR: workspaceDir, HIGHERGOV_API_KEY: 'fixture-key', RFP_RUN_DATE: '2026-10-16',
        RFP_INTAKE_REPLAY: '2026-10-08:2026-10-08', RFP_DOCUMENT_FETCH_ENABLED: '1', RFP_DELIVERY: 'preview',
        NO_TELEGRAM: '1', RFP_EMAIL_TO: 'fixture@example.test', TELEGRAM_TARGET: 'fixture',
        PATH: path.dirname(process.execPath),
        ...(process.env.SYSTEMROOT ? { SYSTEMROOT: process.env.SYSTEMROOT } : {}),
        ...env,
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', chunk => { stdout += chunk.toString(); });
    child.stderr.on('data', chunk => { stderr += chunk.toString(); });
    child.on('close', code => resolve({ code, stdout, stderr }));
  });
}

async function fridayWeek() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'isa-rescore-'));
  const pipeline = path.join(root, 'RFP-pipeline');
  await fs.mkdir(path.join(root, 'tools'), { recursive: true });
  await fs.mkdir(path.join(pipeline, 'candidates'), { recursive: true });
  await fs.writeFile(path.join(root, 'tools', 'highergov-config.json'), JSON.stringify({ searchId: 'fixture-search', sourceType: 'sled', pageSize: 25, safetyLagDays: 1, seamgenProfile: {} }));
  await fs.writeFile(path.join(pipeline, 'state.json'), `${JSON.stringify({ schemaVersion: 1, searchId: 'fixture-search', highWaterCapturedDate: '2026-10-08', quota: {}, days: {} }, null, 2)}\n`);
  await fs.writeFile(path.join(pipeline, 'seen.csv'), 'version_key,opp_key,captured_date,seen_utc\n');
  const friday = await run('weekly-rfp-pursue-decision.mjs', root);
  assert.equal(friday.code, 0, friday.stderr);
  return root;
}

const reports = root => path.join(root, 'reports', 'new-rfp-qualification');
const readJson = async file => JSON.parse(await fs.readFile(file, 'utf8'));
const snapshot = async root => Object.fromEntries(await Promise.all(['2026-10-16.json', 'latest.json', 'latest.md', 'audit/2026-10-16.jsonl']
  .map(async name => [name, await fs.readFile(path.join(reports(root), name), 'utf8')])));
const DRIVE = 'https://drive.google.com/drive/folders/1hH_TYhu_INlFE9Xa3kruKi6OtscQSZOR';

test('a rescore shows the new result first, and --apply puts exactly that in the week\'s report without sending anything', async () => {
  const root = await fridayWeek();
  try {
    const friday = await readJson(path.join(reports(root), 'latest.json'));
    const portal = friday.entries.find(entry => entry.title === 'Synthetic Case Management Portal');
    const renewal = friday.entries.find(entry => entry.title === 'Synthetic License Renewal');
    assert.deepEqual([portal.tier, renewal.tier], ['strong', 'screened']);
    const fridayFiles = await snapshot(root);
    const candidateFile = path.join(root, 'RFP-pipeline', 'candidates', portal.slug, 'candidate.md');

    // Step 1: the scoring code now fails the portal at Gate 2. The new result is shown and
    // saved as pending; the report, audit and candidate file are untouched.
    const candidateBefore = await fs.readFile(candidateFile, 'utf8');
    const shown = await run('rfp-rescore.mjs', root, [portal.slug, '--date', '2026-10-20'], { ISA_RFP_FIXTURE_GATE2_FAIL: 'renewal,portal' });
    assert.equal(shown.code, 0, shown.stderr);
    assert.match(shown.stdout, /Before \(2026-10-16 report\): Strong pursue, \d+\./);
    assert.match(shown.stdout, /After: Screened out\b/);
    assert.match(shown.stdout, /Nothing has changed yet\. To put this in the report, run: node scripts\/rfp-rescore\.mjs synthetic/);
    assert.deepEqual(await snapshot(root), fridayFiles);
    assert.equal(await fs.readFile(candidateFile, 'utf8'), candidateBefore);

    // Step 2 applies the saved result with no model call.
    const applied = await run('rfp-rescore.mjs', root, [portal.slug, '--apply'], { ISA_RFP_FIXTURE_NO_MODEL: '1' });
    assert.equal(applied.code, 0, applied.stderr);
    assert.match(applied.stdout, /the 2026-10-16 report now shows Screened out/);
    assert.match(applied.stdout, /Not a Strong Pursue, so nothing was uploaded to Drive\./);
    assert.match(applied.stdout, /Nothing was emailed or posted\./);
    assert.doesNotMatch(shown.stdout, /Drive/, 'step 1 of a result below Strong Pursue says nothing about Drive');
    const after = await readJson(path.join(reports(root), 'latest.json'));
    assert.deepEqual(after, await readJson(path.join(reports(root), '2026-10-16.json')));
    assert.equal(after.entries.find(entry => entry.slug === portal.slug).tier, 'screened');
    assert.deepEqual(after.counts, { ...friday.counts, strong: friday.counts.strong - 1, screened: friday.counts.screened + 1 });
    // The Friday run's email and Telegram records, and everything else, stay as they were.
    for (const key of ['runDate', 'week', 'intake', 'email', 'telegram']) assert.deepEqual(after[key], friday[key], key);
    assert.deepEqual(after.rescores.map(item => [item.slug, item.scoredOn, item.before.decision, item.after.decision]),
      [[portal.slug, '2026-10-20', 'Strong pursue', 'Screened out']]);
    const markdown = await fs.readFile(path.join(reports(root), 'latest.md'), 'utf8');
    assert.equal(markdown, renderMarkdown(after));
    assert.match(markdown, /## Rescored after the Friday run\n\nThese were rescored after the email and Telegram message went out, so neither mentions the new result\.\n\n- Synthetic Case Management Portal, rescored 2026-10-20: Strong pursue, \d+ → Screened out/);
    // The week's audit keeps one line per listing; the rescore goes in its own file.
    assert.equal(await fs.readFile(path.join(reports(root), 'audit', '2026-10-16.jsonl'), 'utf8'), fridayFiles['audit/2026-10-16.jsonl']);
    const [line] = (await fs.readFile(path.join(reports(root), 'audit', '2026-10-16-rescores.jsonl'), 'utf8')).trim().split('\n').map(text => JSON.parse(text));
    assert.deepEqual([line.rfp.slug, line.outcome.tier, line.rescore.before.tier, line.rescore.scoredOn], [portal.slug, 'screened', 'strong', '2026-10-20']);
    // The candidate file says what the rescore found, and keeps no Friday full-text result.
    assert.match(candidateBefore, /scoring_recommendation: "?Strong Pursue/);
    const candidateAfter = await fs.readFile(candidateFile, 'utf8');
    assert.match(candidateAfter, /preliminary_recommendation: "?No-bid/);
    assert.doesNotMatch(candidateAfter, /scoring_recommendation: "?Strong Pursue/);
    await assert.rejects(fs.access(path.join(reports(root), 'rescore', `${portal.slug}.json`)));
    // Nothing is sent: no email or Telegram files appear, and the Friday preview files are unchanged.
    assert.deepEqual((await fs.readdir(reports(root))).filter(name => /email|telegram/.test(name)).sort(), ['2026-10-16-email.html', '2026-10-16-telegram.md']);

    // Rescored again with today's code, from the saved documents (any download would fail
    // the fixture), with the Drive folder someone made by hand. Deadlines count from the
    // rescore's date, so the Friday run's date gives the Friday score.
    const again = await run('rfp-rescore.mjs', root, [portal.slug, '--date', '2026-10-16', '--drive-folder', DRIVE], { ISA_RFP_FIXTURE_GATE2_FAIL: 'renewal' });
    assert.equal(again.code, 0, again.stderr);
    // An RFP that wasn't picked shows no score, only its decision.
    assert.match(again.stdout, /Before \(2026-10-16 report\): Screened out\. .*\nAfter: Strong pursue, \d+\./);
    assert.match(again.stdout, /Applying it also uploads its saved documents to the RFP's Drive folder/);
    // The fixture runs in preview mode (RFP_DELIVERY=preview), so the apply touches no Drive.
    const reapplied = await run('rfp-rescore.mjs', root, [portal.slug, '--apply'], { ISA_RFP_FIXTURE_NO_MODEL: '1' });
    assert.equal(reapplied.code, 0, reapplied.stderr);
    assert.match(reapplied.stdout, /Preview mode: no Drive folder was made and nothing was uploaded\./);
    const restored = await readJson(path.join(reports(root), 'latest.json'));
    const entry = restored.entries.find(item => item.slug === portal.slug);
    assert.deepEqual([entry.tier, entry.scoredFrom, entry.links.documents], ['strong', 'documents', DRIVE]);
    assert.equal(entry.score, portal.score);
    // One rescore record per RFP (the latest), and an audit line per apply.
    assert.deepEqual(restored.rescores.map(item => [item.slug, item.before.decision, item.after.decision]), [[portal.slug, 'Screened out', 'Strong pursue']]);
    assert.equal((await fs.readFile(path.join(reports(root), 'audit', '2026-10-16-rescores.jsonl'), 'utf8')).trim().split('\n').length, 2);
    assert.deepEqual((await fs.readdir(path.join(reports(root), 'audit'))).sort(), ['2026-10-16-rescores.jsonl', '2026-10-16.jsonl']);

    // The command line's email steps, in preview mode so nothing can be sent.
    const shownEmail = await run('rfp-rescore.mjs', root, [portal.slug, '--email'], { ISA_RFP_FIXTURE_NO_MODEL: '1' });
    assert.equal(shownEmail.code, 0, shownEmail.stderr);
    assert.match(shownEmail.stdout, /^This email is ready\. Nothing has been sent\.\nTo: fixture@example\.test\n/);
    assert.match(shownEmail.stdout, /One RFP is newly worth pursuing after a rescore/);
    assert.match(shownEmail.stdout, /--send-email\n$/);
    const previewed = await run('rfp-rescore.mjs', root, [portal.slug, '--send-email'], { ISA_RFP_FIXTURE_NO_MODEL: '1' });
    assert.equal(previewed.code, 0, previewed.stderr);
    assert.match(previewed.stdout, /^Preview mode: nothing was sent\./);
    assert.equal((await readJson(path.join(reports(root), 'latest.json'))).rescoreEmails, undefined);
    const mixed = await run('rfp-rescore.mjs', root, [portal.slug, '--apply', '--send-email']);
    assert.equal(mixed.code, 1);
    assert.match(mixed.stderr, /^Usage:/);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

// A week whose Friday email covered another RFP, with one RFP rescored to Strong Pursue after it.
async function rescoredWeek(overrides = {}) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'isa-rescore-email-'));
  const entry = { slug: 'laguna-site', title: 'Laguna Beach Website Redesign', agency: 'City of Laguna Beach', number: 'RFP 1', tier: 'strong', score: 78,
    need: 'A new city website.', fit: 'We built public portals.', blockers: [{ text: 'Three references are required.' }],
    links: { documents: 'https://drive.example.test/laguna' }, questions: [] };
  const results = { runDate: '2026-11-13', week: '46', total: 2, entries: [entry],
    email: { status: 'sent', text: 'Friday email about Another RFP', to: ['friday@example.test'] }, telegram: { status: 'sent' },
    rescores: [{ slug: entry.slug, title: entry.title }], ...overrides };
  const json = `${JSON.stringify(results, null, 2)}\n`;
  await fs.writeFile(path.join(dir, 'latest.json'), json);
  await fs.writeFile(path.join(dir, '2026-11-13.json'), json);
  return { dir, entry, friday: results };
}
const emailRecipients = async () => ({ to: ['marianne@example.test', 'sales@example.test'], cc: ['dev@example.test'] });
const prepared = (dir, slug = 'laguna-site') => prepareRescoreEmail({ slug, complete: null, vibe: 'Warm', reportDir: dir, recipients: emailRecipients });

test('a rescored Strong Pursue is emailed once, exactly as shown, and only after the send step', async () => {
  const { dir, friday } = await rescoredWeek();
  const calls = [];
  const run = async (command, args) => { calls.push([command, ...args]); return 'ok'; };
  try {
    const email = await prepared(dir);
    assert.equal(calls.length, 0, 'writing the email sends nothing');
    assert.match(email.text, /^One RFP is newly worth pursuing after a rescore/);
    assert.match(email.text, /Laguna Beach Website Redesign — Drive folder: https:\/\/drive\.example\.test\/laguna/);
    assert.deepEqual((await readJson(path.join(dir, 'latest.json'))).email, friday.email);

    const sent = await sendRescoreEmail({ slug: 'laguna-site', run, reportDir: dir, at: '2026-11-17T18:00:00.000Z' });
    assert.equal(sent.status, 'sent');
    assert.equal(calls.length, 1);
    const gog = calls[0];
    assert.equal(gog[0], 'gog');
    assert.equal(gog[gog.indexOf('--to') + 1], 'marianne@example.test,sales@example.test');
    assert.equal(gog[gog.indexOf('--cc') + 1], 'dev@example.test');
    assert.equal(gog[gog.indexOf('--subject') + 1], email.subject);
    assert.equal(gog[gog.indexOf('--body-html') + 1], email.html);

    const after = await readJson(path.join(dir, 'latest.json'));
    assert.deepEqual(after, await readJson(path.join(dir, '2026-11-13.json')));
    assert.deepEqual([after.email, after.telegram], [friday.email, friday.telegram]);
    assert.deepEqual(after.rescoreEmails.map(item => [item.slug, item.status, item.sentAt]), [['laguna-site', 'sent', '2026-11-17T18:00:00.000Z']]);
    assert.deepEqual(await fs.readdir(path.join(dir, 'rescore')), []);
    await assert.rejects(prepared(dir), /already went out/);
    await assert.rejects(sendRescoreEmail({ slug: 'laguna-site', run, reportDir: dir }), /no saved email/);
    assert.equal(calls.length, 1);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('a rescore email is refused when it is not new, not strong, or changed after it was shown', async () => {
  const cases = [
    [{ rescores: [] }, /hasn't been rescored/],
    [{ email: { status: 'sent', text: 'Laguna Beach Website Redesign was in this email' } }, /already in Friday's pursue email/],
    [{ rescoreEmails: [{ slug: 'laguna-site', status: 'sent' }] }, /already went out/],
  ];
  for (const [overrides, message] of cases) {
    const { dir } = await rescoredWeek(overrides);
    try {
      await assert.rejects(prepared(dir), message);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  }
  const { dir, friday, entry } = await rescoredWeek();
  const calls = [];
  const run = async (...call) => { calls.push(call); return 'ok'; };
  try {
    await assert.rejects(sendRescoreEmail({ slug: entry.slug, run, reportDir: dir }), /Run it with --email first/);
    await prepared(dir);
    const changed = { ...friday, entries: [{ ...entry, score: 80 }] };
    await fs.writeFile(path.join(dir, 'latest.json'), JSON.stringify(changed));
    await assert.rejects(sendRescoreEmail({ slug: entry.slug, run, reportDir: dir }), /changed since this email was written/);
    await fs.writeFile(path.join(dir, 'latest.json'), JSON.stringify({ ...friday, entries: [{ ...entry, tier: 'worth' }] }));
    await assert.rejects(sendRescoreEmail({ slug: entry.slug, run, reportDir: dir }), /isn't a Strong Pursue/);
    assert.equal(calls.length, 0);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('a failed rescore email is not sent again until someone checks and asks to retry', async () => {
  const { dir, entry } = await rescoredWeek();
  const calls = [];
  const failing = async (...call) => { calls.push(call); throw new Error('timed out'); };
  const working = async (...call) => { calls.push(call); return 'ok'; };
  try {
    await prepared(dir);
    await assert.rejects(sendRescoreEmail({ slug: entry.slug, run: failing, reportDir: dir }), /may still have gone out\. Check the Sales inbox/);
    await assert.rejects(sendRescoreEmail({ slug: entry.slug, run: working, reportDir: dir }), /may have gone out/);
    assert.equal(calls.length, 1);
    assert.equal((await readJson(path.join(dir, 'latest.json'))).rescoreEmails, undefined);
    const retried = await sendRescoreEmail({ slug: entry.slug, retry: true, run: working, reportDir: dir });
    assert.equal(retried.status, 'sent');
    assert.equal(calls.length, 2);
    assert.equal((await readJson(path.join(dir, 'latest.json'))).rescoreEmails.length, 1);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('preview mode sends nothing, and recipients come from the Friday cron wrapper', async () => {
  const { dir, entry } = await rescoredWeek();
  const calls = [];
  try {
    await prepared(dir);
    const preview = await sendRescoreEmail({ slug: entry.slug, preview: true, run: async (...call) => { calls.push(call); }, reportDir: dir });
    assert.equal(preview.status, 'preview');
    assert.equal(calls.length, 0);
    assert.equal((await readJson(path.join(dir, 'latest.json'))).rescoreEmails, undefined);
    assert.deepEqual(await pursueRecipients({ env: {} }), {
      to: ['mariannefaro@seamgen.com', 'sales@seamgen.com'], cc: ['cfeller@seamgen.com', 'jgaribay@seamgen.com'],
    });
    await assert.rejects(pursueRecipients({ env: {}, wrapper: path.join(dir, 'missing.sh') }), /No pursue email recipients/);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("only a Friday job on the rescore's own workspace stops it", async () => {
  const proc = await fs.mkdtemp(path.join(os.tmpdir(), 'isa-proc-'));
  const live = '/home/azureuser/.openclaw/workspace';
  const processWith = async (id, command, environ) => {
    await fs.mkdir(path.join(proc, id));
    await fs.writeFile(path.join(proc, id, 'cmdline'), command.join('\0'));
    if (environ !== undefined) await fs.writeFile(path.join(proc, id, 'environ'), environ.join('\0'));
  };
  try {
    const running = options => weeklyJobRunning({ proc, self: 1, ...options });
    await processWith('1', ['node', 'scripts/rfp-rescore.mjs', 'weekly-rfp-pursue-decision.mjs'], []);
    await processWith('10', ['bash'], ['WORKSPACE_DIR=/tmp/other']);
    assert.equal(await running({ workspace: live }), false);
    // A test's weekly job on its own temporary workspace (CI, November 14).
    await processWith('20', ['node', '/repo/workspace/scripts/weekly-rfp-pursue-decision.mjs'], ['WORKSPACE_DIR=/tmp/isa-weekly-audit-1', 'PATH=/bin']);
    assert.equal(await running({ workspace: live }), false);
    assert.equal(await running({ workspace: '/tmp/isa-weekly-audit-1' }), true);
    // The cron wrapper on the VM sets no WORKSPACE_DIR, so it is the live workspace.
    await processWith('30', ['/bin/bash', '/home/azureuser/.openclaw/workspace/scripts/run-new-rfp-qualification-cron.sh'], ['HOME=/home/azureuser']);
    assert.equal(await running({ workspace: live }), true);
    assert.equal(await running({ workspace: '/tmp/elsewhere' }), false);
    // A job whose environment can't be read counts as running.
    await processWith('40', ['node', 'weekly-rfp-pursue-decision.mjs']);
    assert.equal(await running({ workspace: '/tmp/elsewhere' }), true);
    // No /proc (Windows, macOS): nothing to check.
    assert.equal(await weeklyJobRunning({ proc: path.join(proc, 'missing'), workspace: live }), false);
  } finally {
    await fs.rm(proc, { recursive: true, force: true });
  }
});

test('a rescore that cannot be done changes nothing and says why', async () => {
  const root = await fridayWeek();
  try {
    const friday = await readJson(path.join(reports(root), 'latest.json'));
    const renewal = friday.entries.find(entry => entry.title === 'Synthetic License Renewal');
    const fridayFiles = await snapshot(root);
    const failed = async (args, env, message) => {
      const result = await run('rfp-rescore.mjs', root, args, env);
      assert.equal(result.code, 1);
      assert.match(result.stderr, message);
      assert.deepEqual(await snapshot(root), fridayFiles);
      await assert.rejects(fs.access(path.join(reports(root), 'rescore', `${args[0]}.json`)));
    };
    // The renewal now passes its listing, but the Friday run never saved its documents. The
    // date is fixed because a rescore defaults to today, and the listing's deadline gate would
    // screen this RFP out before the documents are checked once that deadline gets close.
    await failed([renewal.slug, '--date', '2026-10-20'], { ISA_RFP_FIXTURE_GATE2_FAIL: '' }, /has no saved documents, and a rescore doesn't download them\. Nothing changed\./);
    await failed(['not-this-week'], {}, /not-this-week isn't in the 2026-10-16 report\./);
    await failed([renewal.slug, '--apply'], {}, /There is no pending rescore for synthetic-license-renewal\. Run it without --apply first\./);
    await failed([renewal.slug, '--drive-folder', 'my folder'], {}, /isn't a Google Drive folder link or ID/);
    await failed(['../../etc'], {}, /^Usage:/);
    // A scoring failure leaves nothing pending.
    await failed([renewal.slug, '--date', '2026-10-20'], { ISA_RFP_FIXTURE_NO_MODEL: '1', ISA_RFP_FIXTURE_GATE2_FAIL: '' }, /The listing scoring failed \(.+\)\. Nothing changed; try again later\./);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

// A week's report with one RFP and a pending rescore for it, for applyRescore() on its own.
async function pendingRescore(tier, links = { highergov: 'https://www.highergov.com/sl/x', posting: 'https://procurement.example.test/nn', documents: '' }) {
  const reportDir = await fs.mkdtemp(path.join(os.tmpdir(), 'isa-rescore-drive-'));
  const before = { slug: 'newport-it', title: 'IT Professional and Technology Services', agency: 'City of Newport News', tier: 'check', reason: 'noDeadline',
    score: null, rankScore: 78, links, blockers: [], questions: [], notes: [], need: 'On-call IT services.', fit: 'Data and AI work.', stack: '',
    deadline: { date: '2027-01-11', confirmed: true, days: 28, text: 'Jan 11 (28 days)' }, questionsDue: null, budget: { low: null, high: null, text: 'unclear' } };
  const entry = { ...before, tier, reason: tier === 'screened' ? 'gate2' : null, score: tier === 'strong' ? 84 : tier === 'worth' ? 72 : null };
  const results = { runDate: '2026-12-11', week: '50', total: 1, counts: {}, entries: [before], email: { status: 'sent' }, telegram: { status: 'sent' } };
  for (const name of ['2026-12-11.json', 'latest.json']) await fs.writeFile(path.join(reportDir, name), `${JSON.stringify(results, null, 2)}\n`);
  await fs.mkdir(path.join(reportDir, 'rescore'));
  const side = item => ({ tier: item.tier, reason: item.reason, decision: item.tier, score: item.score, why: '' });
  await fs.writeFile(path.join(reportDir, 'rescore', 'newport-it.json'), JSON.stringify({ version: 1, slug: 'newport-it', resultsRunDate: '2026-12-11', week: '50',
    scoredOn: '2026-12-14', before: side(before), after: side(entry), entry, candidateUpdates: [], audit: { rfp: { slug: 'newport-it', links }, outcome: { tier } } }));
  return reportDir;
}
const applyWith = (reportDir, options) => applyRescore({ slug: 'newport-it', reportDir, candidatesDir: path.join(reportDir, 'no-candidates'), preview: false, ...options });
const FOLDER = 'https://drive.google.com/drive/folders/1NewportNewsFolderId0001';

test('applying a Strong Pursue rescore uploads its documents to Drive and links the folder; below Strong Pursue nothing goes to Drive', async () => {
  // Strong Pursue with no folder yet: Drive runs first, so the report, latest and audit carry the link.
  let dir = await pendingRescore('strong');
  try {
    const calls = [];
    const done = await applyWith(dir, { drive: async args => { calls.push(args.slug); return { folderUrl: FOLDER, uploaded: ['01-other-IT_Professional.pdf'], failed: [], reason: '' }; } });
    assert.deepEqual(calls, ['newport-it']);
    assert.deepEqual([done.drive.status, done.drive.uploaded], ['done', ['01-other-IT_Professional.pdf']]);
    const latest = await readJson(path.join(dir, 'latest.json'));
    assert.equal(latest.entries[0].links.documents, FOLDER);
    assert.equal(latest.entries[0].links.posting, 'https://procurement.example.test/nn', 'the other links stay');
    assert.deepEqual(latest, await readJson(path.join(dir, '2026-12-11.json')));
    const audit = JSON.parse(await fs.readFile(path.join(dir, 'audit', '2026-12-11-rescores.jsonl'), 'utf8'));
    assert.equal(audit.rfp.links.documents, FOLDER);
  } finally { await fs.rm(dir, { recursive: true, force: true }); }

  // Below Strong Pursue (Worth a look, Screened out): no Drive call and no link, as on Friday.
  for (const tier of ['worth', 'screened']) {
    dir = await pendingRescore(tier);
    try {
      const done = await applyWith(dir, { drive: async () => assert.fail(`a ${tier} rescore must not touch Drive`) });
      assert.equal(done.drive.status, 'not-strong');
      assert.equal((await readJson(path.join(dir, 'latest.json'))).entries[0].links.documents, '');
    } finally { await fs.rm(dir, { recursive: true, force: true }); }
  }

  // Preview mode: a Strong Pursue is applied without touching Drive.
  dir = await pendingRescore('strong');
  try {
    const done = await applyWith(dir, { preview: true, drive: async () => assert.fail('preview mode must not touch Drive') });
    assert.equal(done.drive.status, 'preview');
    assert.equal((await readJson(path.join(dir, 'latest.json'))).entries[0].tier, 'strong');
  } finally { await fs.rm(dir, { recursive: true, force: true }); }

  // A Drive failure never stops the report update; the entry just has no link.
  dir = await pendingRescore('strong');
  try {
    const done = await applyWith(dir, { drive: async () => ({ folderUrl: '', uploaded: [], failed: [], reason: "The Drive folder couldn't be found or created." }) });
    const entry = (await readJson(path.join(dir, 'latest.json'))).entries[0];
    assert.deepEqual([entry.tier, entry.score, entry.links.documents], ['strong', 84, '']);
    assert.equal(done.drive.folderUrl, '');
  } finally { await fs.rm(dir, { recursive: true, force: true }); }
});

test('the Drive step reuses a linked folder, makes one only when there is none, and reports failures instead of throwing', async () => {
  const mirrored = [];
  const mirror = async (folderId, slug) => { mirrored.push([folderId, slug]); return { uploaded: ['01-rfp.pdf'], failed: [] }; };
  // A folder already linked (Friday's, or --drive-folder) is used as is.
  const linked = await uploadRescoreDocuments({ slug: 'laguna', entry: { links: { documents: DRIVE } }, mirror,
    resolveFolder: async () => assert.fail('a linked folder needs no lookup') });
  assert.deepEqual([linked.folderUrl, mirrored.at(-1)], [DRIVE, ['1hH_TYhu_INlFE9Xa3kruKi6OtscQSZOR', 'laguna']]);
  // No link: the folder is found or made by name, as on Friday.
  const looked = [];
  const made = await uploadRescoreDocuments({ slug: 'newport-it', entry: { agency: 'City of Newport News', title: 'IT Services', links: { documents: '' } }, mirror,
    resolveFolder: async (...args) => { looked.push(args); return '1NewportNewsFolderId0001'; } });
  assert.deepEqual(looked, [['City of Newport News', 'IT Services', 'newport-it']]);
  assert.deepEqual([made.folderUrl, made.uploaded], [FOLDER, ['01-rfp.pdf']]);
  // A failed lookup or a hung upload comes back as a reason.
  const noFolder = await uploadRescoreDocuments({ slug: 'x', entry: { links: {} }, mirror, resolveFolder: async () => { throw new Error('gog: 500'); } });
  assert.deepEqual([noFolder.folderUrl, noFolder.reason], ['', "The Drive folder couldn't be found or created."]);
  const hung = await uploadRescoreDocuments({ slug: 'x', entry: { links: { documents: FOLDER } }, timeoutMs: 20, mirror: () => new Promise(() => {}) });
  assert.equal(hung.folderUrl, FOLDER);
  assert.match(hung.reason, /The upload didn't finish \(Drive upload timed out after 20ms\)/);
});

// December 14, 2026: --apply run from SSH (and ISA's gateway) had no Homebrew on PATH, so
// gog wasn't found and Newport News got no Drive folder. The cron wrappers add it; so does the rescore.
test('the rescore finds gog the way the cron wrappers do: Homebrew first on PATH, only where Homebrew exists', async () => {
  const brew = new Set(['/home/linuxbrew/.linuxbrew/bin', '/home/linuxbrew/.linuxbrew/sbin']);
  const vm = { exists: async dir => brew.has(dir) };
  const gateway = '/usr/bin:/home/azureuser/.npm-global/bin:/usr/local/bin:/bin';
  assert.equal(await pathWithHomebrew(gateway, vm), `/home/linuxbrew/.linuxbrew/bin:/home/linuxbrew/.linuxbrew/sbin:${gateway}`);
  const cron = `/home/linuxbrew/.linuxbrew/bin:/home/linuxbrew/.linuxbrew/sbin:${gateway}`;
  assert.equal(await pathWithHomebrew(cron, vm), cron, 'already there: unchanged');
  assert.equal(await pathWithHomebrew(gateway, { exists: async () => false }), gateway, 'no Homebrew: unchanged');
  assert.equal(await pathWithHomebrew('', vm), '/home/linuxbrew/.linuxbrew/bin:/home/linuxbrew/.linuxbrew/sbin');
});
