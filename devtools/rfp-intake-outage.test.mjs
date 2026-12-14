import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { higherGovRetryDelays } from '../workspace/scripts/weekly-rfp-pursue-decision.mjs';

const weekly = new URL('../workspace/scripts/weekly-rfp-pursue-decision.mjs', import.meta.url).href;

const day = (offset) => new Date(Date.now() + offset * 86400000).toISOString().slice(0, 10);
// With safetyLagDays 1 and the high-water mark four days back, the intake reads the three
// days before yesterday's: day(-3), day(-2), day(-1).
const [d1, d2, d3] = [day(-3), day(-2), day(-1)];

/**
 * Runs the real intake in a child process against a fake HigherGov. `failures` maps a
 * captured day (optionally "day#page") to how many times that request answers 502 before
 * it works; Infinity never works. Returns the intake summary, the saved state, the log,
 * and how many requests each day got.
 */
async function runIntake({ failures = {}, pages = 1 } = {}) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'isa-intake-outage-'));
  try {
    const pipeline = path.join(root, 'RFP-pipeline');
    await fs.mkdir(path.join(root, 'tools'), { recursive: true });
    await fs.mkdir(path.join(pipeline, 'candidates'), { recursive: true });
    await fs.writeFile(path.join(root, 'tools', 'highergov-config.json'), JSON.stringify({ searchId: 'fixture-search', sourceType: 'sled', pageSize: 1, safetyLagDays: 1, seamgenProfile: {} }));
    await fs.writeFile(path.join(pipeline, 'state.json'), JSON.stringify({ schemaVersion: 1, searchId: 'fixture-search', highWaterCapturedDate: day(-4), quota: {}, days: {} }));

    const script = `
      const failures = ${JSON.stringify(Object.fromEntries(Object.entries(failures).map(([key, value]) => [key, value === Infinity ? 1e9 : value])))};
      const calls = {};
      globalThis.fetch = async (input) => {
        const url = new URL(String(input));
        const day = url.searchParams.get('captured_date');
        const page = Number(url.searchParams.get('page_number') || 1);
        calls[day] = (calls[day] || 0) + 1;
        for (const key of [day + '#' + page, day]) {
          if (failures[key] > 0) { failures[key] -= 1; return new Response('<h1>502 Bad Gateway</h1>', { status: 502 }); }
        }
        const results = [{ version_key: 'v-' + day + '-' + page, opp_key: 'o-' + day + '-' + page, title: 'Synthetic ' + day + ' page ' + page, captured_date: day, due_date: '2099-12-31' }];
        return new Response(JSON.stringify({ results, meta: { pagination: { count: ${pages}, pages: ${pages} } } }), { status: 200 });
      };
      const { runHigherGovIntake } = await import(${JSON.stringify(weekly)});
      try {
        const intake = await runHigherGovIntake();
        console.log(JSON.stringify({ pass: intake.pass, skipped: intake.skippedDays.map((skip) => skip.day), calls }));
      } catch (error) {
        console.log(JSON.stringify({ error: error.message, calls }));
      }`;
    const child = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
      env: { PATH: process.env.PATH, WORKSPACE_DIR: root, HIGHERGOV_API_KEY: 'fixture-key', HIGHERGOV_RETRY_DELAYS_MS: '0,0,0,0,0' },
      encoding: 'utf8', timeout: 20000,
    });
    assert.equal(child.status, 0, child.stderr);
    const state = JSON.parse(await fs.readFile(path.join(pipeline, 'state.json'), 'utf8'));
    const seen = await fs.readFile(path.join(pipeline, 'seen.csv'), 'utf8').catch(() => '');
    return { ...JSON.parse(child.stdout.trim().split('\n').at(-1)), state, seen, log: child.stderr };
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
}

test('HigherGov retries wait about four minutes by default; tests can shorten the waits', () => {
  const delays = higherGovRetryDelays('');
  assert.equal(delays.length, 5);
  assert.ok(delays.reduce((sum, delay) => sum + delay, 0) >= 180000);
  assert.deepEqual(higherGovRetryDelays('0,10'), [0, 10]);
  assert.deepEqual(higherGovRetryDelays('soon'), delays);
});

test('a 502 that clears within the retries costs nothing: the day is read and the state moves on', async () => {
  const run = await runIntake({ failures: { [d2]: 4 } });
  assert.deepEqual(run.skipped, []);
  assert.equal(run.pass, 3);
  assert.equal(run.calls[d2], 5);
  assert.equal(run.state.highWaterCapturedDate, d3);
});

test('a day that keeps failing is skipped, later days still become candidates, and next week starts at the skipped day', async () => {
  const run = await runIntake({ failures: { [d2]: Infinity } });
  assert.equal(run.error, undefined);
  assert.deepEqual(run.skipped, [d2]);
  // One first try plus five retries, then the run moves on.
  assert.equal(run.calls[d2], 6);
  assert.equal(run.pass, 2);
  assert.match(run.log, new RegExp(`intake day ${d2} skipped after retries`));
  // The state stops at the last day before the failure, so the failed day isn't lost...
  assert.equal(run.state.highWaterCapturedDate, d1);
  assert.deepEqual(Object.keys(run.state.days), [d1]);
  // ...and the day after it is in the seen list, so re-reading it next week adds no duplicate.
  assert.match(run.seen, new RegExp(`"v-${d3}-1"`));
});

test('a page that keeps failing keeps the pages already read and leaves the day for next week', async () => {
  const run = await runIntake({ failures: { [`${d1}#2`]: Infinity }, pages: 2 });
  assert.deepEqual(run.skipped, [d1]);
  // d1 page 1, plus both pages of d2 and d3.
  assert.equal(run.pass, 5);
  assert.equal(run.state.highWaterCapturedDate, day(-4));
});

test('when every day fails the run stops, so the failure notice goes out instead of an empty report', async () => {
  const run = await runIntake({ failures: { [d1]: Infinity, [d2]: Infinity, [d3]: Infinity } });
  assert.match(run.error, /HigherGov intake failed on every day/);
  assert.equal(run.state.highWaterCapturedDate, day(-4));
});
