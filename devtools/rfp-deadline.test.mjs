import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import test from 'node:test';
import { assessDeadline, createAssessmentContext, parseDeadlineDate, timelinePoints } from '../workspace/scripts/rfp-deadline.mjs';
import { buildSecondaryReport, resolveRunConfig } from '../workspace/scripts/secondary-fulltext-score.mjs';
import { finalizeRfpScore, unscoredRfp } from '../workspace/scripts/rfp-scoring-policy.mjs';
import { companySources, recordedJudgment } from './fixtures/rfp-recorded-judgments.mjs';

const assessment = createAssessmentContext({ runDate: '2026-09-28' });
const document = text => ({ name: 'synthetic-solicitation.txt', text });
const assess = (text, metadataDueDate = '2026-10-26', options = {}) => assessDeadline({ metadataDueDate, documents: [document(text)], assessment, ...options });
const mdrText = 'Approved 5/7/75\nRevised 3/18/2008\nProposals shall be received no later than Monday, October 26, 2026, at 4:30 p.m. Atlantic Standard Time.';
const businessText = 'Custom build a data warehouse on Azure with AI support and security. Incumbent and local vendor preference.';
const candidate = { frontmatter: { title: 'Synthetic Analytics Platform', agency_name: 'State of Example', due_date: '2026-10-26', val_est_low: '180000' }, body: businessText };
const score = text => {
  const input = { candidate, documents: [document(text)], assessment, companySources, phase: 'full-text' };
  return finalizeRfpScore(input, recordedJudgment(input));
};

test('MDR regression: actual submission deadline, 28 days, four points, and unchanged other categories', () => {
  const result = assess(mdrText);
  assert.equal(result.status, 'verified');
  assert.equal(result.due, '2026-10-26');
  assert.equal(result.days, 28);
  assert.equal(result.score, 4);
  assert.equal(result.pass, true);
  assert.equal(result.time, '16:30');
  assert.equal(result.timeZone, '-04:00');
  assert.equal(result.source.section, 'line 3');
  const scored = score(mdrText);
  const plain = score('Proposal due date: 2026-10-26');
  assert.deepEqual(scored.categories, plain.categories);
  assert.equal(scored.categories.timeline, 4);
  assert.equal(scored.total, Object.values(scored.categories).reduce((a, b) => a + b, 0));
  assert.equal(scored.recommendation, 'Strong Pursue');
  assert.equal(scored.gate.gate1Days, scored.timeline.days);
  assert.equal(scored.gate.gate1Due, scored.timeline.due);
});

test('stored deadline is not overwritten or falsely verified by an approval date', () => {
  const result = assess('Approved 5/7/75\nRevised 11/9/2020');
  assert.equal(result.due, '2026-10-26');
  assert.equal(result.status, 'metadata-only');
  assert.equal(result.score, 0);
  assert.equal(result.pass, null);
  assert.equal(result.source.type, 'highergov-metadata');
});

test('ignore revision, publication, contract, meeting, questions, and availability dates', () => {
  const result = assess('Approved 5/7/75\nRevised 12/17/2025\nPublished September 25, 2026\nContract start: 2026-11-01\nPre-bid meeting: October 2, 2026\nQuestions deadline: October 5, 2026\nSupport 24/7/365', '');
  assert.equal(result.status, 'missing');
  assert.equal(result.due, null);
  assert.equal(result.pass, null);
  assert.deepEqual(result.evidence, []);
});

test('question and proposal dates remain separate even on the same line', () => {
  for (const text of ['Questions due: October 5, 2026; Proposal due date: October 26, 2026', 'Proposal due date: October 26, 2026; Questions due: October 5, 2026']) {
    assert.equal(assess(text).due, '2026-10-26');
    assert.equal(assess(text).evidence.length, 1);
  }
});

test('availability wording cannot become a deadline, including under a deadline label', () => {
  assert.equal(assess('Support must be available 24/7/365.', '').status, 'missing');
  const result = assess('Proposal due date: 24/7/365', '');
  assert.equal(result.status, 'invalid');
  assert.equal(result.days, null);
  assert.equal(result.pass, null);
  assert.equal(result.score, 0);
});

test('two-digit years require corroboration, never a blind 20 prefix', () => {
  assert.equal(parseDeadlineDate('5/7/75').status, 'ambiguous');
  assert.equal(assess('Proposal due date: 5/7/75', '').status, 'invalid');
  assert.equal(assess('Proposal due date: 10/26/26').due, '2026-10-26');
  assert.equal(parseDeadlineDate('5/7/75', { corroboratingDates: ['1975-05-07'] }).date, '1975-05-07');
});

test('strict calendar validation rejects rollover, trailing junk, and partial dates', () => {
  for (const date of ['2026-02-30', '2026-13-01', '2025-02-29', '2026-10-26junk', '10/26/2026junk', '24/7/365', '10/26/202', 'October 32, 2026']) assert.equal(parseDeadlineDate(date).status, 'invalid', date);
  assert.equal(parseDeadlineDate('2028-02-29').date, '2028-02-29');
  assert.equal(parseDeadlineDate('26 October 2026').date, '2026-10-26');
  assert.equal(parseDeadlineDate('Oct. 26th, 2026').date, '2026-10-26');
});

test('written dates, deadline tables, and multiline submission labels are supported', () => {
  for (const text of ['Submission date\nMonday, October 26, 2026', 'October 26, 2026 Due Date for Proposals', 'Proposals are due October 26, 2026', 'Bids must be received by 2026-10-26']) {
    assert.equal(assess(text).status, 'verified', text);
    assert.equal(assess(text).due, '2026-10-26', text);
  }
});

// Shapes taken from the October 9 RFPs, where 7 of 8 deadlines went unread.
test('common real-world deadline wordings are read as the proposal deadline', () => {
  for (const text of [
    'Submit Proposals Vendor October 26, 2026 NO LATER THAN 2:00 PM ET',
    'Responses must be submitted through the Bid Office E-Procurement Platform\nno later than 3:30 P.M. on Monday, October 26, 2026 to the link below:',
    'Proposal Due Date and Time October 26th, 2026 by 5:00 PM EST',
    'Proposal Due Date and Time\n\nOctober 26, 2026 at 3:00 PM',
    'Proposals must be submitted through the portal at https://procurement.example.test/portal/city, no later than 5:00 pm on Monday, October 26, 2026.',
    'Deadline for RFP Submissions October 26, 2026',
    'Deadline to Submit Proposals: 10/26/2026, 2:00PM PST',
    'Sealed Proposals will be received until 2:30pm on Monday, October 26, 2026, EST',
    'Sealed proposals must be received on or before October 26, 2026, 11:00',
    'Qualifications will be accepted at the Procurement Office or electronically no later than 2:00 P.M., Monday, October 26, 2026.',
    'Submittal Deadline 3:00 PM Central Prevailing Time, Monday -\n(ref. Section 2.1) October 26, 2026',
    'Submittal Deadline:\n\n3:00 PM – Central Prevailing Time –\nMonday – October 26, 2026',
    'Deadline to Submit Proposals: 10/26/2026, 2:00PM PST\nEstimated Short-Listing Notification for Interviews : 11/16/2026',
  ]) {
    const result = assess(text);
    assert.deepEqual([result.status, result.due], ['verified', '2026-10-26'], text);
  }
});

test('question, invoice, and reference cutoffs are not the proposal deadline', () => {
  for (const text of [
    'Questions regarding this RFP must be submitted in writing no later than 4:30 p.m., Monday, October 19, 2026.',
    'Question Submission Deadline October 19, 2026, 2:00pm',
    'Question Response Deadline October 19, 2026, 2:00pm',
    'Invoices must be submitted no later than October 19, 2026.',
    'Deadline for references no later than 5:00 pm on October 19, 2026',
    'Questions about this solicitation\nmust be emailed to the procurement officer at\ncontact@agency.example.test and submitted no later than 12:00 P.M. on October 19, 2026.',
  ]) assert.equal(assess(text, '').status, 'missing', text);
  const both = assess('Question Submission Deadline October 14, 2026, 2:00pm\nProposal Submission Deadline October 26, 2026, 2:00pm');
  assert.deepEqual([both.status, both.due], ['verified', '2026-10-26']);
});

test('one cutoff written with and without its time zone is not a conflict', () => {
  const result = assess('Proposal Due Date and Time October 26, 2026, 5:00pm\nProposal Submission Deadline October 26, 2026, 5:00 p.m. PDT');
  assert.deepEqual([result.status, result.time, result.timeZone], ['verified', '17:00', '-07:00']);
  assert.equal(assess('Proposal deadline: October 26, 2026 at 3:00 pm\nProposal deadline: October 26, 2026 at 4:00 pm PT').status, 'conflicting');
  assert.equal(assess('Submittal Deadline: 3:00 PM Central Prevailing Time, October 26, 2026').timeZone, 'America/Chicago');
});

test('an addendum extending "the deadline for submission of proposals" replaces the old date', () => {
  const documents = [document('RFA responses must be received by October 12, 2026, at 3:00 PM Eastern'),
    { name: 'addendum.txt', text: 'Solicitation Addendum Form (001)\nThe deadline for submission of proposals is hereby extended from 10/12/2026 03:00 PM to 10/26/2026 10:00 AM.' }];
  const result = assessDeadline({ metadataDueDate: '2026-10-26', documents, assessment });
  assert.deepEqual([result.status, result.due, result.time, result.supersessions.length], ['verified', '2026-10-26', '10:00', 1]);
});

test('ambiguous numeric formats require metadata or an explicit source format', () => {
  assert.equal(assess('Proposal due date: 10/05/2026', '').status, 'invalid');
  assert.equal(assess('Proposal due date: 10/05/2026', '2026-10-05').due, '2026-10-05');
  assert.equal(assess('Date format MM/DD/YYYY\nProposal due date: 10/05/2026', '').due, '2026-10-05');
  assert.equal(assess('Date format DD/MM/YYYY\nProposal due date: 05/10/2026', '').due, '2026-10-05');
});

test('an explicit numbered amendment resolves an old deadline, not a question deadline', () => {
  const documents = [document('Proposal deadline: October 10, 2026'), { name: 'addendum-1.txt', text: 'Addendum No. 1\nProposal deadline extended from October 10, 2026 to October 26, 2026.' }];
  const result = assessDeadline({ metadataDueDate: '2026-10-10', documents, assessment });
  assert.equal(result.status, 'verified');
  assert.equal(result.due, '2026-10-26');
  assert.equal(result.source.file, 'addendum-1.txt');
  assert.equal(result.supersessions.length, 1);
  const questions = { name: 'addendum-2.txt', text: 'Addendum No. 2\nQuestions deadline extended from October 10, 2026 to October 26, 2026.' };
  assert.equal(assessDeadline({ documents: [documents[0], questions], assessment }).due, '2026-10-10');
  assert.equal(assessDeadline({ documents: [documents[0], { ...documents[1], applicable: false }], assessment }).due, '2026-10-10');
});

test('contradictory or cyclic amendments do not select the most favorable date', () => {
  const original = document('Proposal deadline: October 10, 2026');
  const amendment = (number, from, to) => ({ name: `addendum-${number}.txt`, text: `Addendum No. ${number}\nProposal deadline extended from October ${from}, 2026 to October ${to}, 2026.` });
  assert.equal(assessDeadline({ documents: [original, amendment(1, 10, 20), amendment(2, 10, 26)], assessment }).status, 'conflicting');
  assert.equal(assessDeadline({ documents: [original, amendment(1, 10, 20), amendment(2, 20, 10)], assessment }).status, 'conflicting');
  assert.equal(assessDeadline({ documents: [original, amendment(1, 10, 20), amendment(2, 20, 26)], assessment }).due, '2026-10-26');
});

test('unresolved official/metadata dates and contradictory cutoff times need review', () => {
  for (const result of [assess('Proposal deadline: October 25, 2026'), assess('Proposal deadline: October 25, 2026\nProposal deadline: October 26, 2026', ''), assess('Proposal deadline: October 26, 2026 at 3:00 pm PT\nProposal deadline: October 26, 2026 at 4:00 pm PT')]) {
    assert.equal(result.status, 'conflicting');
    assert.equal(result.pass, null);
    assert.equal(result.score, 0);
  }
});

test('normal assessment uses current clock, not September 22 or capture date', () => {
  const current = createAssessmentContext({ now: new Date('2026-09-28T12:00:00Z') });
  const result = assess('Proposal due date: October 5, 2026', '2026-10-05', { assessment: current });
  assert.equal(result.days, 7);
  assert.equal(result.pass, false);
  assert.equal(current.runDate, '2026-09-28');
  assert.equal(current.overrideUsed, false);
});

test('ten-calendar-day gate and all timeline scoring boundaries are preserved', () => {
  for (const [days, points] of [[-1, 0], [0, 0], [9, 0], [10, 0], [11, 2], [15, 2], [16, 3], [20, 3], [21, 4], [29, 4], [30, 5]]) {
    const due = new Date(Date.parse('2026-09-28T00:00:00Z') + days * 86_400_000).toISOString().slice(0, 10);
    const result = assess(`Proposal due date: ${due}`, due);
    assert.equal(result.days, days);
    assert.equal(result.score, points);
    assert.equal(result.pass, days >= 10);
    assert.equal(timelinePoints(days), points);
  }
});

test('known cutoff expires only when its actual time has passed', () => {
  const text = 'Proposal deadline: October 26, 2026 at 4:30 p.m. Atlantic Standard Time.';
  const before = assess(text, '2026-10-26', { assessment: createAssessmentContext({ now: new Date('2026-10-26T20:29:00Z') }) });
  const after = assess(text, '2026-10-26', { assessment: createAssessmentContext({ now: new Date('2026-10-26T20:30:00Z') }) });
  assert.equal(before.expired, false);
  assert.equal(after.expired, true);
  assert.equal(after.pass, false);
  assert.equal(assess('No submission date is posted.', '').expired, null);
  assert.equal(assess('Proposal deadline: October 26, 2026').time, null);
});

test('calendar counts follow explicit timezone near midnight and across DST', () => {
  const result = assess('Proposal deadline: October 26, 2026 at 4:30 pm PT', '2026-10-26', { assessment: createAssessmentContext({ now: new Date('2026-09-29T01:00:00Z') }) });
  assert.equal(result.assessmentDate, '2026-09-28');
  assert.equal(result.days, 28);
  const dst = assess('Proposal deadline: November 9, 2026 at 4:30 pm PT', '2026-11-09', { assessment: createAssessmentContext({ now: new Date('2026-10-31T19:00:00Z') }) });
  assert.equal(dst.days, 9);
  assert.equal(dst.pass, false);
  assert.equal(assess('Proposal deadline: November 1, 2026 at 1:30 am PT', '2026-11-01').status, 'invalid');
  assert.equal(assess('Proposal deadline: March 8, 2026 at 2:30 am PT', '2026-03-08').status, 'invalid');
});

test('host timezone cannot change deadline decisions', () => {
  const script = `import {assessDeadline,createAssessmentContext} from ${JSON.stringify(new URL('../workspace/scripts/rfp-deadline.mjs', import.meta.url).href)}; console.log(JSON.stringify(assessDeadline({metadataDueDate:'2026-10-26',documents:[{name:'synthetic.txt',text:'Proposal deadline: October 26, 2026 at 4:30 pm PT'}],assessment:createAssessmentContext({now:new Date('2026-09-29T01:00:00Z')})})));`;
  const outputs = ['UTC', 'America/Los_Angeles', 'Asia/Tokyo'].map(TZ => {
    const child = spawnSync(process.execPath, ['--input-type=module', '-e', script], { env: { TZ }, encoding: 'utf8', timeout: 10_000 });
    assert.equal(child.status, 0, child.stderr);
    return child.stdout;
  });
  assert.equal(outputs[0], outputs[1]);
  assert.equal(outputs[1], outputs[2]);
});

test('historical overrides and reporting timezone are validated and reported', () => {
  assert.equal(assessment.overrideUsed, true);
  assert.equal(assessment.assessmentTimestamp, null);
  for (const runDate of ['2026-02-30', '09/28/2026', '2026-09-28junk']) assert.throws(() => createAssessmentContext({ runDate }), /RFP_RUN_DATE/);
  assert.throws(() => createAssessmentContext({ reportingTimeZone: 'Not/AZone' }), /timezone/);
  assert.throws(() => createAssessmentContext({ now: new Date('invalid') }), /timestamp/);
});

test('input/output defaults use assessment date, with explicit older input supported', () => {
  const now = new Date('2026-09-30T12:00:00Z');
  const run = resolveRunConfig({ WORKSPACE_DIR: '/synthetic-workspace' }, { now });
  assert.match(run.reportPath, /2026-09-30\.md$/);
  assert.equal(run.outputBasename, '2026-09-30-secondary-fulltext');
  const oldInput = resolveRunConfig({ RFP_PRELIM_REPORT_PATH: '/synthetic/2026-09-22.md' }, { now });
  assert.equal(oldInput.assessment.runDate, '2026-09-30');
  assert.equal(oldInput.reportPath, '/synthetic/2026-09-22.md');
  assert.throws(() => resolveRunConfig({ RFP_SECONDARY_OUT_BASENAME: '../outside' }), /filename/);
});

test('a listing-only deadline is scored with Gate 1 open; conflicting dates still get no score', () => {
  const listingOnly = score('Support available 24/7/365.');
  assert.equal(listingOnly.gate.gate1, null);
  assert.equal(listingOnly.timeline.status, 'metadata-only');
  assert.equal(listingOnly.categories.timeline, 4);
  assert.ok(Number.isFinite(listingOnly.total));
  const conflict = score('Proposal deadline: October 25, 2026');
  assert.deepEqual([conflict.recommendation, conflict.total], ['Deadline needs review', null]);
  const row = (title, scored) => ({ title, agency: 'Synthetic Agency', preliminary_score: 80, fulltext_score: scored.total, ...scored, fetchStatus: 'downloaded' });
  const report = buildSecondaryReport([row('Listing only', listingOnly), row('Verified', score(mdrText)), row('Conflict', conflict)], assessment);
  assert.equal(report.summary.strongPursue, 2);
  assert.equal(report.summary.deadlineNeedsReview, 1);
  assert.equal(report.summary.gateFails, 0);
  assert.equal(report.summary.total, report.summary.strongPursue + report.summary.worthALook + report.summary.noBid + report.summary.deadlineNeedsReview);
  assert.equal(report.results.at(-1).title, 'Conflict');
  assert.match(report.markdown, /Secondary Full-Text Scoring - 2026-09-28/);
  assert.match(report.markdown, /Full-text: Not finalized/);
  assert.match(report.markdown, /Deadline status: conflicting/);
  assert.match(report.markdown, /Days remaining: 28/);
  assert.equal(report.summary.runDate, '2026-09-28');
});

test('candidate notes cannot establish an official deadline; independent no-bid reasons remain', () => {
  const notes = { ...candidate, body: `${businessText}\nProposal deadline: October 26, 2026` };
  const result = unscoredRfp({ candidate: notes, documents: [], assessment, phase: 'full-text' }, 'No validated AI judgment.');
  assert.equal(result.timeline.status, 'metadata-only');
  assert.equal(result.total, null);
  assert.equal(result.recommendation, 'Deadline needs review');
  const hardwareInput = { candidate, assessment, documents: [], companySources, phase: 'full-text' };
  const hardware = finalizeRfpScore(hardwareInput, recordedJudgment(hardwareInput, { gate3: false }));
  assert.equal(hardware.recommendation, 'No-bid');
  assert.equal(hardware.gate.gate3, false);
  assert.equal(hardware.total, null);
});

test('imports have no network or production-job side effects', () => {
  const script = `globalThis.fetch=()=>{throw new Error('Network forbidden')}; await import(${JSON.stringify(new URL('../workspace/scripts/secondary-fulltext-score.mjs', import.meta.url).href)}); console.log('safe-import');`;
  const child = spawnSync(process.execPath, ['--input-type=module', '-e', script], { env: {}, encoding: 'utf8', timeout: 10_000 });
  assert.equal(child.status, 0, child.stderr);
  assert.equal(child.stdout.trim(), 'safe-import');
  assert.equal(child.stderr, '');
});

test('date fragments and dates in unrelated subsequent sentences are not selected', () => {
  for (const text of ['Proposal due date: 2026-10-26/garbage', 'Proposal due date is not available; work begins October 26, 2026', 'Proposal due date is not set. October 26, 2026 is a contract milestone.', 'October 26, 2026 is a publication date. Submission date is unknown.', 'Proposal due date: TBD\nBid opening: October 26, 2026']) {
    const result = assess(text, '');
    assert.notEqual(result.status, 'verified', text);
    assert.equal(result.pass, null, text);
  }
  assert.equal(parseDeadlineDate('2/30/26', { corroboratingDates: ['2026-02-30'] }).status, 'ambiguous');
});

// The December 11, 2026 run held 18 RFPs as "Deadline needs review"; 12 of them were misreads.
// Excerpts below are from those agencies' documents (public solicitations).
const december11 = createAssessmentContext({ runDate: '2026-12-11' });
const assessDocs = (documents, metadataDueDate) => assessDeadline({ metadataDueDate, documents, assessment: december11 });
const deadlineOf = result => [result.status, result.due, result.time, result.timeZone];

test('a PDF\'s layout text keeps two-column tables paired, so the issue date is not a second deadline', () => {
  // Newport News: plain pdftotext puts every label first, so "Proposals Due:" met the issue date.
  const plain = 'REQUEST FOR PROPOSALS\nRFP No. 27-2371-3608\n\nTitle:\nIssue Date:\nProposals Due:\n\nIT PROFESSIONAL AND TECHNOLOGY SERVICES\nDecember 2, 2026\nJanuary 11, 2027 at 5:00 pm\n\n'
    + '1.4.\n\nQuestion Submission Deadline:\n\nDecember 31, 2026, 1:00pm\n\nProposal Submission Deadline:\n\nJanuary 11, 2027, 5:00pm';
  const layout = '              Title:     IT PROFESSIONAL AND TECHNOLOGY SERVICES\n         Issue Date:     December 2, 2026\n     Proposals Due:      January 11, 2027 at 5:00 pm\n\n'
    + '                    Question Submission Deadline:   December 31, 2026, 1:00pm\n\n                    Proposal Submission Deadline:   January 11, 2027, 5:00pm';
  assert.equal(assessDocs([{ name: 'rfp.pdf', text: plain }], '2027-01-11').status, 'conflicting', 'the December 11 misread');
  assert.deepEqual(deadlineOf(assessDocs([{ name: 'rfp.pdf', text: plain, layoutText: layout }], '2027-01-11')), ['verified', '2027-01-11', '17:00', null]);

  // Maryland's key information table: the due date sat ~20 lines below its label in plain text.
  const maryland = ' Questions Due Date and        Friday, December 18, 2026, at 10:00 AM ET\n Time:\n Proposal Due (Closing)        Tuesday, January 19, 2027, at 2:00 PM ET\n Date and Time:';
  assert.deepEqual(deadlineOf(assessDocs([{ name: 'rfp.pdf', text: 'Proposal Due (Closing)\nDate and Time:', layoutText: maryland }], '2027-01-19')),
    ['verified', '2027-01-19', '14:00', 'America/New_York']);

  // San Diego County: the questions row comes first in plain text's value block.
  const sanDiego = '         Event Description                             Date and Time (San Diego Time)\n         Questions due                                 December 18, 2026, prior to 5:00 p.m.\n         Quotes due                                     January 7, 2027, prior to 5:00 p.m.';
  assert.deepEqual(deadlineOf(assessDocs([{ name: 'rfq.pdf', text: 'x', layoutText: sanDiego }], '2027-01-07')).slice(0, 3), ['verified', '2027-01-07', '17:00']);
});

test('Word text with rows on their own lines: split dates read whole, a date-first timetable keeps each label on its row', () => {
  // Philadelphia (date, then event, one row per line). "Submit Proposals" must not take March 8.
  const philadelphia = 'January 6, 2027  \tResponse to Questions Posted \t\nJanuary 22, 2027, 5:00 PM  (Local Philadelphia Time)  \tSubmit Proposals on eContract Philly \t\n'
    + 'March 8, 2027 \tNotice of Intent to Contract  \t\nMay 10, 2027 \tProject Start  \t\n';
  assert.deepEqual(deadlineOf(assessDocs([{ name: 'rfp.docx', text: philadelphia }], '2027-01-22')).slice(0, 3), ['verified', '2027-01-22', '17:00']);
  // Miami University: the old one-line text broke "January 6, 2027" and picked the issue, questions and usability dates.
  const miami = 'Request for Proposal: Interactive Virtual Campus Tour and Engagement Platform\nIssue Date: December 9, 2026\nBidders\' Written Inquiries: December 16, 2026\n'
    + 'Proposals Due: January 6, 2027\nGoal for Usability (Date): July 1, 2027\n';
  assert.deepEqual(deadlineOf(assessDocs([{ name: 'rfp.docx', text: miami }], '2027-01-06')).slice(0, 2), ['verified', '2027-01-06']);
});

// Found while checking the new text against the 81 RFPs scored from documents on December 11.
test('answers to questions, and a row with its own value, never lend a date to the proposal deadline', () => {
  // M-NCPPC Wayfinding, layout text: the date sits between "responses to" and "questions".
  const wayfinding = '   Deadline for responses to   December 18, 2026, 4:00pm\n   questions/clarifications and approved\n\n   Proposals due:              January 8, 2027, 4:00pm';
  assert.deepEqual(deadlineOf(assessDocs([{ name: 'rfp.pdf', text: 'x', layoutText: wayfinding }], '2027-01-08')).slice(0, 3), ['verified', '2027-01-08', '16:00']);
  assert.equal(assess('Deadline for responses to this RFP: October 26, 2026').due, '2026-10-26', 'responses to the solicitation itself still count');
  // Texas DHS schedule, layout text.
  const dhs = ' RFP Publication:                                December 7, 2026\n Deadline for Submission of Written Inquiries:   December 28, 2026\n'
    + ' Deadline for Responses to Offeror Questions:    January 11, 2027\n Deadline for Proposal Submission:               January 29, 2027';
  assert.deepEqual(deadlineOf(assessDocs([{ name: 'rfp.pdf', text: 'x', layoutText: dhs }], '2027-01-29')).slice(0, 2), ['verified', '2027-01-29']);
  assert.equal(assess('Deadline for submission of proposals: October 26, 2026').due, '2026-10-26', 'submission of proposals still counts');
  // Georgia's eRFP template (Word table): the closing row points to the registry, the next row is a demo week.
  const georgia = 'Sourcing Event Closing/Deadline for Suppliers to Submit Responses \tPlease reference the Georgia Procurement Registry \t\nMandatory Demonstrations \tProbably the week of 1/4/27 \t\n';
  const result = assessDocs([{ name: 'rfp.docx', text: georgia }], '2026-12-23');
  assert.deepEqual([result.status, result.evidence], ['metadata-only', []]);
});

test('closing time, dotted dates, dot leaders, and times with seconds are read', () => {
  // University of Texas System (Bonfire): "Closing Time", with the date broken across a line.
  const texas = 'Your submission must be uploaded, submitted, and finalized prior to the Closing Time of Jan\n20, 2027 2:30 PM CST. We strongly recommend';
  // The bare abbreviation CST isn't in the time-zone list (Central Standard Time is), so no zone.
  assert.deepEqual(deadlineOf(assessDocs([document(texas)], '2027-01-20')), ['verified', '2027-01-20', '14:30', null]);
  // North Carolina DWR: dotted dates.
  assert.deepEqual(deadlineOf(assessDocs([document('ELECTRONIC OFFER SUBMITTAL\nDue Date: 1.20.2027 Time: 3:00 pm Eastern Time')], '2027-01-20')),
    ['verified', '2027-01-20', '15:00', 'America/New_York']);
  assert.equal(parseDeadlineDate('1.20.2027').date, '2027-01-20');
  assert.equal(parseDeadlineDate('20.1.2027').date, '2027-01-20');
  // Career and Technical Education bid: "2:00:00 PM" is the same cutoff as "02:00 PM", not 2 AM.
  const cte = [document('Questions Deadline: 12/15/2026 02:00 PM (CT)\nResponse Deadline: 1/5/2027 02:00 PM (CT)'), { name: 'bid.pdf', text: 'Deadline for Submittal\n\n1/5/2027 2:00:00 PM (CT)\n' }];
  assert.deepEqual(deadlineOf(assessDocs(cte, '2027-01-05')), ['verified', '2027-01-05', '14:00', 'America/Chicago']);
  // CDC BAA: dot leaders aren't sentence ends. Two submission dates (concept paper and invited full
  // proposal) are found, so it rightly stays a conflict for a person to read.
  const baa = 'Concept Paper Q&A Deadline: ......................................... 11/30/2026 - 3:00 pm Eastern\nConcept Paper Submission Date/Time: ............................ 12/14/2026 - 3:00 pm Eastern\n'
    + 'Full Proposal Q&A Deadline: ........................................... 01/25/2027 - 3:00 pm Eastern\nFull Proposal Submission Date/Time: .............................. 02/08/2027 - 3:00 pm Eastern';
  const baaResult = assessDocs([document(baa)], '2027-02-08');
  assert.equal(baaResult.status, 'conflicting');
  assert.deepEqual(baaResult.evidence.map(row => row.date), ['2026-12-14', '2027-02-08']);
});

test('time before date and explicit UTC offset are preserved', () => {
  const result = assess('Proposals must be received by 4:30 p.m. UTC-04:00 on October 26, 2026');
  assert.equal(result.time, '16:30');
  assert.equal(result.timeZone, '-04:00');
  assert.equal(result.status, 'verified');
  assert.equal(assess('Proposals must be received by Fri. October 26, 2026 at 4:30 p.m. Atlantic\nStandard Time').timeZone, '-04:00');
});
