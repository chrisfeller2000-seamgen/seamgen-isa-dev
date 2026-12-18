import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  MAIL_SYNC_PURSUE_SUBJECT, buildResults, checkPursueSentences, checkTelegramDraft, needOf, plainOutcome, pursueFacts, pursueSentencesFallback,
  renderMarkdown, renderPursueEmail, renderTelegramFallback, reportEntry, telegramFacts, vibeFrom, writePursueEmail, writeTelegramMessage,
} from '../workspace/scripts/rfp-report.mjs';
import { deliverPursueUpdate, driveFolderUrl, readPortalCandidate, reportWeek } from '../workspace/scripts/weekly-rfp-pursue-decision.mjs';

// Invented RFPs shaped like the weekly job's real inputs. No real opportunity data.
const GATES = ['gate1', 'gate2', 'gate3', 'gate4', 'gate5', 'gate6'];
const confirmed = { status: 'verified', due: '2026-11-02', time: '15:00', timeZone: 'America/Denver', days: 27, assessmentDate: '2026-10-06' };
const listingOnly = { status: 'metadata-only', due: '2026-10-28', time: null, timeZone: null, days: 22, assessmentDate: '2026-10-06' };
const listingValue = (low, high) => ({ status: 'listing', low, high, estimate: null });
const SILENT = 'RFP is silent on any incumbent — to be confirmed in Q&A.';
const cited = [{ sourceId: 'doc-1', quote: 'The City will replace its paper permit forms.' }];

function candidate(slug, { title = `Permit portal ${slug}`, issuer = 'City of Example', state = 'CA', rfpNumber = 'unknown' } = {}) {
  return {
    slug, title, issuer,
    sourceUrl: `https://www.highergov.com/sl/contract-opportunity/${slug}`,
    portalUrl: `https://bids.example.gov/${slug}`,
    frontmatter: { pop_state: state, rfp_number: rfpNumber },
    body: `# ${title}\n\n## HigherGov AI summary\nBackground The city wants an online permit portal for residents and staff. It replaces paper forms.\n\n## Opportunity description\nText.`,
  };
}

function result({ recommendation, total = null, potential, gates = {}, timeline = confirmed, value = listingValue(250000, 900000),
  caseStudy = 'Our permit portal for the City of Sample is a close match.', judgment = {}, extra = {} }) {
  // An open gate is null, so `??` would wrongly turn it into a pass.
  const gate = Object.fromEntries(GATES.map(key => [key, gates[key] && 'pass' in gates[key] ? gates[key].pass : true]));
  return {
    gate,
    gateReasons: GATES.map(key => ({ gate: `Gate ${key.slice(4)}`, pass: gate[key], reason: gates[key]?.reason || 'Official proposal submission deadline verified.' })),
    recommendation, total, potential_total: potential === undefined ? total : potential, timeline, value, flags: [],
    judgments: { ...judgment, categories: { caseStudy: { reason: caseStudy }, ...judgment.categories } },
    qualification_status: recommendation === 'Strong Pursue' ? 'qualified' : 'provisional',
    ...extra,
  };
}

const preliminary = (total, extra = {}) => ({ status: 'preliminary-below-threshold', score: total,
  preview: result({ recommendation: total >= 50 ? 'Worth a look' : 'No-bid', total, timeline: listingOnly, ...extra }) });

const strongPick = (slug = 'strong', judgment = { buyer: { currentSolution: null, objective: 'Residents want to apply for permits online instead of on paper.', evidence: cited } }, total = 82, rfpNumber, { timeline = confirmed } = {}) =>
  reportEntry({ candidate: candidate(slug, { rfpNumber }), preliminary: preliminary(70), final: result({ recommendation: 'Strong Pursue', total, judgment, timeline }),
    documentStatus: 'full-text', documentsLink: `https://drive.example.test/${slug}` });

function weekEntries() {
  return [
    strongPick(),
    reportEntry({ candidate: candidate('utility', { title: 'Utility management software', issuer: 'State Office of Energy' }), preliminary: preliminary(69),
      final: result({ recommendation: 'Needs review', potential: 75,
        gates: { gate6: { pass: null, reason: 'Eligibility needs verification: the solicitation requires utility-management experience at comparable scale.' } } }) }),
    reportEntry({ candidate: candidate('giving', { title: 'Online giving platform', issuer: 'State Public TV' }), preliminary: preliminary(62),
      final: result({ recommendation: 'Needs review', potential: 62, value: listingValue(75000, 250000), caseStudy: null,
        gates: { gate4: { pass: null, reason: 'Submission requires a portal account.' },
          gate6: { pass: null, reason: 'The RFP requires a completed SOC 2 Type 2 audit and three recent related projects.' } } }) }),
    reportEntry({ candidate: candidate('erp', { title: 'ERP system', issuer: 'City of Sample' }), preliminary: preliminary(60),
      final: result({ recommendation: 'No-bid', value: listingValue(2500000, 9000000),
        gates: { gate2: { pass: false, reason: 'FAIL — the city is buying the rights to an existing ERP product.' } } }) }),
    reportEntry({ candidate: candidate('lms'), preliminary: preliminary(68),
      final: result({ recommendation: 'No-bid', value: listingValue(100000, 300000), gates: { gate2: { pass: false, reason: 'A hosted subscription product.' } } }) }),
    reportEntry({ candidate: candidate('radios'), preliminary: preliminary(20, { gates: { gate3: { pass: false, reason: 'Radios and towers.' } } }) }),
    reportEntry({ candidate: candidate('cameras'), preliminary: preliminary(15, { gates: { gate3: { pass: false, reason: 'Camera hardware.' } } }) }),
    reportEntry({ candidate: candidate('weak'), preliminary: preliminary(38) }),
    reportEntry({ candidate: candidate('nodocs'), preliminary: preliminary(64), documentStatus: 'document-list-empty' }),
    reportEntry({ candidate: candidate('thin'), preliminary: { status: 'insufficient-metadata', score: null, preview: result({ recommendation: 'Needs review', timeline: listingOnly }) } }),
  ];
}

const weekResults = (entries = weekEntries()) => buildResults({ runDate: '2026-10-06', week: '41', entries, intake: { fetched: 14, pass: 10, daysFetched: ['a', 'b'] } });

test('each RFP lands in one tier, from the scorer outcome and the document state', () => {
  const byslug = Object.fromEntries(weekEntries().map(entry => [entry.slug, entry]));
  assert.equal(byslug.strong.tier, 'strong');
  assert.deepEqual([byslug.utility.tier, byslug.utility.rankFrom, byslug.utility.scoreIfYes], ['worth', 'potential', 75]);
  assert.deepEqual(byslug.utility.questions, ['The solicitation requires utility-management experience at comparable scale.']);
  assert.deepEqual([byslug.giving.tier, byslug.giving.rankFrom, byslug.giving.longShot], ['worth', 'potential', true]);
  // October 9: RFPs with an unconfirmed deadline were picked on their listing score.
  // They wait for the date, whatever they score; the document score is shown when there is one.
  const nodate = reportEntry({ candidate: candidate('nodate'), preliminary: preliminary(68),
    final: result({ recommendation: 'Deadline needs review', potential: 66, timeline: listingOnly, gates: { gate1: { pass: null } } }) });
  assert.deepEqual([nodate.tier, nodate.reason, nodate.rankFrom, nodate.rankScore], ['check', 'noDeadline', 'potential', 66]);
  const older = reportEntry({ candidate: candidate('older'), preliminary: preliminary(68),
    final: result({ recommendation: 'Deadline needs review', potential: null, timeline: listingOnly, gates: { gate1: { pass: null } } }) });
  assert.deepEqual([older.tier, older.reason, older.rankFrom], ['check', 'noDeadline', 'preliminary']);
  const noScore = reportEntry({ candidate: candidate('noscore'), preliminary: preliminary(70), final: result({ recommendation: 'Needs review', potential: null }) });
  assert.deepEqual([noScore.tier, noScore.reason], ['check', 'unscored']);
  assert.deepEqual([byslug.erp.tier, byslug.erp.reason, byslug.erp.reasonDetail], ['screened', 'gate2', 'The city is buying the rights to an existing ERP product.']);
  assert.deepEqual([byslug.weak.tier, byslug.weak.reason], ['screened', 'weak']);
  assert.deepEqual([byslug.nodocs.tier, byslug.nodocs.reason], ['check', 'documents']);
  assert.deepEqual([byslug.thin.tier, byslug.thin.reason], ['screened', 'thin']);
  const disabled = reportEntry({ candidate: candidate('off'), preliminary: preliminary(64), documentStatus: 'fetch-disabled' });
  assert.deepEqual([disabled.tier, disabled.reason], ['check', 'disabled']);
  // October 16: a HubSpot match hid the week's only Strong Pursue. A match is now a note on
  // the pick, named in the email, so sales sees it and a wrong match costs nothing.
  const duplicate = reportEntry({ candidate: candidate('dup'), preliminary: preliminary(70), final: result({ recommendation: 'Strong Pursue', total: 80 }), hubspotDeal: 'Example City - Permit Portal' });
  assert.deepEqual([duplicate.tier, duplicate.hubspotDeal], ['strong', 'Example City - Permit Portal']);
  const dupFacts = pursueFacts(buildResults({ runDate: '2026-10-16', week: '42', entries: [duplicate] }));
  const dupEmail = renderPursueEmail(dupFacts, pursueSentencesFallback(dupFacts));
  assert.match(dupEmail.text, /\nAlready in HubSpot as "Example City - Permit Portal"\.\n/);
  assert.match(dupEmail.html, /<p style="margin:0 0 12px;">Already in HubSpot as &quot;Example City - Permit Portal&quot;\.<\/p>/);
  // October 16: the Drive link was "<id>\t<url>", so the email linked the agency posting.
  const withFolder = reportEntry({ candidate: candidate('drive'), preliminary: preliminary(70), final: result({ recommendation: 'Strong Pursue', total: 80 }), documentsLink: driveFolderUrl('1_Abc-xyz') });
  assert.deepEqual(pursueFacts(buildResults({ runDate: '2026-10-16', week: '42', entries: [withFolder] })).picks[0].link,
    { label: 'Drive folder', url: 'https://drive.google.com/drive/folders/1_Abc-xyz' });
  // A failed AI call is "check", but a deadline the code already ruled out stays a No-bid.
  const failed = reportEntry({ candidate: candidate('err'), preliminary: preliminary(70), final: result({ recommendation: 'Needs review', extra: { scoring_error: 'model-unavailable' } }) });
  assert.deepEqual([failed.tier, failed.reason], ['check', 'unscored']);
  const late = reportEntry({ candidate: candidate('late'), preliminary: preliminary(70),
    final: result({ recommendation: 'No-bid', gates: { gate1: { pass: false, reason: 'Due in 6 days.' } }, extra: { scoring_error: 'model-unavailable' } }) });
  assert.deepEqual([late.tier, late.reason], ['screened', 'gate1']);
});

test('deadlines are shown in Pacific time with days left, and listing-only dates say so', () => {
  const [strong] = weekEntries();
  assert.equal(strong.deadline.text, 'Nov 2 at 2pm PT (27 days)');
  const nodate = reportEntry({ candidate: candidate('nodate'), preliminary: preliminary(68),
    final: result({ recommendation: 'Deadline needs review', potential: 66, timeline: listingOnly, gates: { gate1: { pass: null } } }) });
  assert.deepEqual([nodate.deadline.confirmed, nodate.deadline.text], [false, 'the listing says Oct 28']);
  assert.match(renderMarkdown(weekResults([nodate])), /the due date couldn't be confirmed from the RFP\. Due: Not confirmed \(the listing says Oct 28\)\./);
  assert.equal(strong.budget.text, "about $250k–900k (HigherGov's guess)");
  assert.equal(reportEntry({ candidate: candidate('x'), preliminary: preliminary(70),
    final: result({ recommendation: 'Strong Pursue', total: 80, value: { status: 'stated', estimate: 400000 } }) }).budget.text, '$400k (from the RFP)');
});

test("why we fit, like Jake's: the project without its caveats, the stack when it's a strong match, and the advantage", () => {
  // Reasoning shaped like the October 13 Yonkers and SW Wisconsin answers.
  const entry = (caseStudy, tech) => reportEntry({ candidate: candidate('fit'), preliminary: preliminary(70),
    final: result({ recommendation: 'Strong Pursue', total: 80, caseStudy, judgment: { categories: { tech } } }) });
  const strong = entry('HCP demonstrates secure role-based portals, authentication, audit controls and AI referral routing. These capabilities transfer, but senior community features are not a clone. InsideOut served patients, caregivers and staff on one platform.',
    { band: 'proven', reason: 'The requested React Native, Node and AWS stack is the one we deliver on. Python AI services are also familiar.' });
  assert.equal(strong.fit, 'HCP demonstrates secure role-based portals, authentication, audit controls and AI referral routing. InsideOut served patients, caregivers and staff on one platform.');
  assert.equal(strong.stack, 'The requested React Native, Node and AWS stack is the one we deliver on.');
  assert.equal(entry('Contentstack shows website redesign work.', { band: 'halfNew', reason: 'Half of the stack is new to us.' }).stack, null);
  // The code-built version keeps all three parts, as one "Why it fits us" line.
  const facts = { count: 1, lookedAt: 1, picks: [{ number: 1, title: 'Permit portal', score: 80, fit: strong.fit, stack: strong.stack,
    advantage: 'Cost is only 5 of 100 evaluation points.', blockers: [], link: null, silent: true, objective: 'A permit portal.' }] };
  assert.equal(pursueSentencesFallback(facts).rfps[0].fit, `${strong.fit} ${strong.stack} Cost is only 5 of 100 evaluation points.`);
});

test("what the buyer uses today: named when cited, Jake's silent line when the documents name none, left out when unknown", () => {
  const buyer = value => strongPick('b', { buyer: value }).buyer;
  assert.deepEqual(buyer({ currentSolution: 'They use a 2014 Accela permit system.', objective: 'A modern portal.', advantage: 'Cost is only 10 of 100 points.', evidence: cited }),
    { currentSolution: 'They use a 2014 Accela permit system.', silent: false, objective: 'A modern portal.', advantage: 'Cost is only 10 of 100 points.' });
  assert.deepEqual(buyer({ currentSolution: null, objective: 'A modern portal.', advantage: null, evidence: cited }),
    { currentSolution: null, silent: true, objective: 'A modern portal.', advantage: null });
  // Uncited: not stated, and not "silent" either, because nobody showed the documents say nothing.
  assert.deepEqual(buyer({ currentSolution: 'A mainframe.', objective: 'A modern portal.', advantage: 'No incumbent.', evidence: [] }),
    { currentSolution: null, silent: false, objective: 'A modern portal.', advantage: null });
  assert.equal(strongPick('b', {}).buyer, null);
  const situation = value => pursueSentencesFallback(pursueFacts(weekResults([strongPick('b', { buyer: value })]))).rfps[0].situation;
  assert.equal(situation({ currentSolution: null, objective: 'A modern portal.', evidence: cited }), `${SILENT} A modern portal.`);
  // With no buyer summary, the objective is HigherGov's summary of what they want.
  assert.equal(situation(undefined), 'The city wants an online permit portal for residents and staff.');
});

test('blockers come worst first, in plain words, at most three', () => {
  const pick = strongPick('b', {
    subrules: { submission: { status: 'feasible', basis: 'feasible-registration',
      evidence: [{ sourceId: 'doc-1', quote: 'Proposals must be submitted through BidNet Direct, the Empire State Purchasing Group portal.' }] } },
    competitive: { verdict: 'Leaning wired' },
    categories: { compliance: { band: 'unfamiliar', points: 1, reason: 'Compliance: the RFP asks for SOC 2 Type II evidence, which we do not hold.' } },
  });
  assert.deepEqual(pick.blockers.map(blocker => blocker.text), ['Submitting needs a registration on BidNet Direct.',
    'It looks written with a particular vendor in mind.', 'Compliance: the RFP asks for SOC 2 Type II evidence, which we do not hold.']);
  // ISA gets the cited RFP text, so it can say "only through BidNet" instead of "a portal".
  assert.equal(pick.blockers[0].quote, 'Proposals must be submitted through BidNet Direct, the Empire State Purchasing Group portal.');
  // The policy's stock reason for a subrule-changed gate leaked into the October 9 report.
  const open = reportEntry({ candidate: candidate('open'), preliminary: preliminary(70), final: result({ recommendation: 'Strong Pursue', total: 80,
    gates: { gate6: { pass: null, reason: 'Gate 6 is unresolved or not met under its documented subrule; see the recorded evidence.' } } }) });
  assert.deepEqual(open.blockers.map(blocker => blocker.text), ['We may not meet one of its eligibility requirements.']);
  // October 12 VM preview: reasons open with what checks out, and Gate 4 and the submission
  // check both described the same portal. The blocker is the sentence saying what's missing.
  const mixed = reportEntry({ candidate: candidate('mixed'), preliminary: preliminary(70), final: result({ recommendation: 'Strong Pursue', total: 80,
    judgment: { subrules: { submission: { status: 'unknown' } } },
    gates: {
      gate6: { pass: null, reason: 'Relevant AI delivery is supported, and the reference form asks for generic references. However, current insurance and financial-capacity evidence is also needed before confirming eligibility.' },
      gate4: { pass: null, reason: 'Public Purchase submission is required. Our account access and registration timing are not established by the supplied evidence.' },
    } }) });
  assert.deepEqual(mixed.blockers.map(blocker => blocker.text), ['Current insurance and financial-capacity evidence is also needed before confirming eligibility.',
    'Our account access and registration timing are not established by the supplied evidence.']);
  // Wording from the October 12 Jake comparison: a "However" turn without the usual words,
  // and a reason the model labeled "Blocker:" itself.
  const real = reportEntry({ candidate: candidate('real'), preliminary: preliminary(70), final: result({ recommendation: 'Strong Pursue', total: 82,
    gates: {
      gate6: { pass: null, reason: 'Operational AI and government delivery are documented. However, the mandatory certification submission names no minimum credential, and no current credential or good-standing records establish compliance. Eligibility remains a blocker pending verification.' },
      gate4: { pass: null, reason: 'Blocker: six distinct applicable end-client references are required, three current and three served for five years. Relevant delivery is documented, but this exact roster is unverified.' },
    } }) });
  assert.deepEqual(real.blockers.map(blocker => blocker.text), [
    'The mandatory certification submission names no minimum credential, and no current credential or good-standing records establish compliance.',
    'Six distinct applicable end-client references are required, three current and three served for five years.']);
  // A strength joined to the gap with "but" is dropped, and a submission blocker carries the
  // excerpt that names the portal, not the first one cited (SW Wisconsin, October 13).
  const joined = reportEntry({ candidate: candidate('joined'), preliminary: preliminary(70), final: result({ recommendation: 'Strong Pursue', total: 84,
    judgment: { subrules: { submission: { status: 'feasible', basis: 'feasible-registration', evidence: [
      { quote: 'Southwest Tech will accept sealed proposals until 1:00 p.m. on August 10, 2026. Sealed proposal documents must be submitted through DemandStar.' },
      { quote: 'DemandStar.com is the automatic Supplier registration and document distribution system used by the colleges.' }] } } },
    gates: { gate6: { pass: null, reason: 'Production AI and government delivery are documented, but required security certifications are unspecified and need current proof.' } } }) });
  assert.deepEqual(joined.blockers.map(blocker => blocker.text), ['Required security certifications are unspecified and need current proof.',
    'Submitting needs a registration on DemandStar.']);
  // Worth a look RFPs get blockers too, for the Markdown record; screened-out ones don't.
  assert.deepEqual(weekEntries()[1].blockers.map(blocker => blocker.text), ['The solicitation requires utility-management experience at comparable scale.']);
  assert.deepEqual(weekEntries()[3].blockers, []);
});

test('a scored RFP missing part of its scope says so first, with the RFP text that names it', () => {
  const matrix = { name: 'Solution Requirements Matrix.xlsx', scope: true, documentIds: [],
    evidence: [{ sourceId: 'doc-1', quote: 'Complete the Solution Requirements Matrix.xlsx in Attachment C.' }] };
  const form = { name: 'Insurance Form', scope: false, documentIds: [], evidence: [{ sourceId: 'doc-1', quote: 'Submit the insurance form.' }] };
  const entry = reportEntry({ candidate: candidate('matrix'), preliminary: preliminary(70), final: result({ recommendation: 'Strong Pursue', total: 80,
    judgment: { requiredDocuments: [matrix, form], subrules: { submission: { status: 'unknown' } } },
    gates: { gate6: { pass: null, reason: 'Current references need confirming.' }, gate4: { pass: null, reason: 'The portal account is not confirmed.' } },
    extra: { missing_scope: ['Solution Requirements Matrix.xlsx'] } }) });
  assert.equal(entry.blockers.length, 3);
  assert.deepEqual(entry.blockers[0], { text: "Part of the scope wasn't read (Solution Requirements Matrix.xlsx), so confirm it before bidding.",
    quote: 'Complete the Solution Requirements Matrix.xlsx in Attachment C.' });
  // Without a missing scope document, nothing is added.
  const whole = reportEntry({ candidate: candidate('whole'), preliminary: preliminary(70), final: result({ recommendation: 'Strong Pursue', total: 80,
    judgment: { requiredDocuments: [form] } }) });
  assert.ok(whole.blockers.every(blocker => !/scope/.test(blocker.text)));
  // The quote comes from the missing entry, even when the model called it scope: false (the
  // policy decides, definesScope) and a supplied entry of the same name is listed first.
  const supplied = { ...matrix, documentIds: ['doc-2'], evidence: [{ sourceId: 'doc-2', quote: 'Solution Requirements Matrix (draft) attached.' }] };
  const named = reportEntry({ candidate: candidate('named'), preliminary: preliminary(70), final: result({ recommendation: 'Strong Pursue', total: 80,
    judgment: { requiredDocuments: [supplied, { ...matrix, scope: false }] },
    extra: { missing_scope: ['Solution Requirements Matrix.xlsx'] } }) });
  assert.equal(named.blockers[0].quote, 'Complete the Solution Requirements Matrix.xlsx in Attachment C.');
});

test('a blocker keeps the requirement when the gap only points back to it', () => {
  const blockerFor = reason => reportEntry({ candidate: candidate('subject'), preliminary: preliminary(70),
    final: result({ recommendation: 'Strong Pursue', total: 85, gates: { gate6: { pass: null, reason } } }) }).blockers[0].text;
  // November 13 re-score of the MA DHE Student Portal: the blocker was "No current company record establishes it."
  assert.equal(blockerFor('ITS81 Category 3 membership is mandatory, but no current company record establishes it. Confirm membership and prior delivery.'),
    'ITS81 Category 3 membership is mandatory, but no current company record establishes it.');
  // Shapes from the October and November audits: the first half names what is required.
  assert.equal(blockerFor('K-12 references are required, but their minimum count and whether commercial educational work qualifies are unspecified.'),
    'K-12 references are required, but their minimum count and whether commercial educational work qualifies are unspecified.');
  assert.equal(blockerFor('Respondents should demonstrate authorization to supply ALLTAX, but no current company record confirms that authorization.'),
    'Respondents should demonstrate authorization to supply ALLTAX, but no current company record confirms that authorization.');
  // A gap that points back to a strength is kept whole too, so "its" still has a subject.
  assert.equal(blockerFor('The summary mentions SOC 2 certification, but its precise applicability and Seamgen\'s current status are unverified.'),
    'The summary mentions SOC 2 certification, but its precise applicability and Seamgen\'s current status are unverified.');
  // A strength followed by a self-contained gap is still trimmed to the gap.
  assert.equal(blockerFor('Relevant delivery is documented, but mandatory qualifications and the governmental-reference count are unknown.'),
    'Mandatory qualifications and the governmental-reference count are unknown.');
});

test("the pursue email covers only Strong Pursue RFPs, in Jake's format, with links and titles from the facts", () => {
  const results = weekResults([...weekEntries(), strongPick('grants', {
    buyer: { currentSolution: 'They track grants in spreadsheets today.', objective: 'One system for applicants and reviewers.',
      advantage: 'Cost is only 5 of 100 evaluation points.', evidence: cited },
    subrules: { submission: { status: 'unknown' } },
    questions: { due: '2026-10-20', time: '2:00 PM MT', evidence: cited },
  }, 78, '2026-114')]);
  const facts = pursueFacts(results);
  assert.deepEqual(facts.picks.map(pick => pick.title), ['Permit portal strong', 'Permit portal grants']);
  const sentences = pursueSentencesFallback(facts);
  assert.deepEqual(checkPursueSentences(sentences, facts), { ok: true, reason: null });
  const email = renderPursueEmail(facts, sentences);
  assert.equal(email.subject, 'Permit portal strong and Permit portal grants — pursuing');
  assert.equal(email.text, [
    "2 RFPs worth pursuing from this week's HigherGov search, scored on the full RFP documents.",
    '1. Permit portal strong — scored 82',
    'RFP Opportunity through HigherGov: City of Example — Permit portal strong — Drive folder: https://drive.example.test/strong',
    'Key dates: proposals due Nov 2 at 2pm PT (27 days)',
    `Current solution & hopeful objective: ${SILENT} Residents want to apply for permits online instead of on paper.`,
    'Why it fits us: Our permit portal for the City of Sample is a close match.',
    'Blockers: None identified.',
    '2. Permit portal grants — scored 78',
    'RFP Opportunity through HigherGov: City of Example RFP No. 2026-114 — Permit portal grants — Drive folder: https://drive.example.test/grants',
    'Key dates: questions due Oct 20 at 2:00 PM MT (14 days); proposals due Nov 2 at 2pm PT (27 days)',
    'Current solution & hopeful objective: They track grants in spreadsheets today. One system for applicants and reviewers.',
    'Why it fits us: Our permit portal for the City of Sample is a close match. Cost is only 5 of 100 evaluation points.',
    "Blockers:\n- How to submit isn't confirmed yet.",
    'Cheers,\nISA',
  ].join('\n\n'));
  const hostile = structuredClone(facts);
  hostile.picks[1].title = 'Grants portal <script>';
  assert.match(renderPursueEmail(hostile, sentences).html, /City of Example RFP No\. 2026-114 — Grants portal &lt;script&gt;/);
  assert.match(email.html, /— <a href="https:\/\/drive\.example\.test\/strong">Drive folder<\/a>/);
  assert.match(email.html, /<li>How to submit isn&#39;t confirmed yet\.<\/li>/);
  assert.doesNotMatch(email.html, /color:|<table|<img|Strong pursue|Screened out/);
  assert.equal(renderPursueEmail(pursueFacts(weekResults()), pursueSentencesFallback(pursueFacts(weekResults()))).subject, 'Permit portal strong — pursuing');
});

test('key dates: the cited questions deadline, then proposals; listing-only and past dates say so', () => {
  const dates = (questions, timeline = confirmed) => pursueFacts(weekResults([strongPick('dates', { questions }, 80, 'unknown', { timeline })]))
    .picks.find(pick => pick.title === 'Permit portal dates').dates;
  assert.equal(dates({ due: '2026-10-07', time: 'noon Central', evidence: cited }), 'questions due Oct 7 at noon Central (1 day); proposals due Nov 2 at 2pm PT (27 days)');
  assert.equal(dates({ due: '2026-10-01', time: null, evidence: cited }), 'questions due Oct 1 (passed); proposals due Nov 2 at 2pm PT (27 days)');
  assert.equal(dates({ due: '2026-10-13', time: '2PM (EST)', evidence: cited }), 'questions due Oct 13 at 2PM EST (7 days); proposals due Nov 2 at 2pm PT (27 days)');
  // Uncited or unreadable dates are left out rather than guessed.
  assert.equal(dates({ due: '2026-10-07', time: null, evidence: [] }), 'proposals due Nov 2 at 2pm PT (27 days)');
  assert.equal(dates({ due: 'soon', time: null, evidence: cited }), 'proposals due Nov 2 at 2pm PT (27 days)');
  assert.equal(dates(null, listingOnly), 'proposals due Oct 28 (22 days) per the listing, to confirm');
});

test("the subject never matches the mail sync's pursue pattern, which would turn the email into deals", async () => {
  // Kept in step with the mail sync's own pattern, which can't be imported (it runs on load).
  const source = await fs.readFile(new URL('../workspace/scripts/daily-mail-hubspot-sync.mjs', import.meta.url), 'utf8');
  const theirs = source.match(/const RFP_PURSUE_SUBJECT_PATTERN = \/(.+)\/i;/)[1];
  assert.equal(MAIL_SYNC_PURSUE_SUBJECT.source, theirs);
  const facts = pursueFacts(weekResults());
  const sentences = pursueSentencesFallback(facts);
  assert.doesNotMatch(renderPursueEmail(facts, sentences).subject, MAIL_SYNC_PURSUE_SUBJECT);
  sentences.rfps[0].name = 'Two RFPs to pursue';
  assert.equal(renderPursueEmail(facts, sentences).subject, '1 RFP this week — pursuing');
});

test("ISA's email sentences are used only when they pass; otherwise the code-built ones go out with the reason", async () => {
  const facts = pursueFacts(weekResults());
  const good = { ...pursueSentencesFallback(facts) };
  good.rfps = [{ ...good.rfps[0], name: 'City permit portal', hook: 'the strongest fit this week',
    fit: "It's a lot like the permit portal we built for the City of Sample." }];
  let seen;
  const sent = await writePursueEmail(facts, async request => { seen = request; return { text: `\`\`\`json\n${JSON.stringify(good)}\n\`\`\`` }; }, { vibe: 'Warm, direct' });
  assert.deepEqual([sent.source, sent.sentences.rfps[0].name], ['isa', 'City permit portal']);
  assert.match(seen.systemPrompt, /Your voice: Warm, direct\./);
  assert.ok(seen.systemPrompt.includes(SILENT));
  assert.deepEqual(JSON.parse(seen.prompt), JSON.parse(JSON.stringify(facts)));

  const change = edit => { const copy = structuredClone(good); edit(copy); return copy; };
  const rejected = {
    'a changed number': change(copy => { copy.rfps[0].hook = 'scored 92'; }),
    'a link': change(copy => { copy.rfps[0].fit += ' See https://example.com.'; }),
    'a missing RFP': change(copy => { copy.rfps = []; }),
    'an added blocker': change(copy => { copy.rfps[0].blockers = ['We have never done permits.']; }),
    'a dropped silent line': change(copy => { copy.rfps[0].situation = 'Residents want to apply for permits online.'; }),
    'rubric words': change(copy => { copy.rfps[0].fit = 'Gate 6 passes on our references.'; }),
    'formatting': change(copy => { copy.rfps[0].name = '**City permit portal**'; }),
    'a long situation': change(copy => { copy.rfps[0].situation = `${SILENT} They want permits online. They also want payments. And reports.`; }),
    // October 12 VM preview: ISA wrote "9 RFPs are worth pursuing" for a one-RFP email.
    'the RFPs looked at instead of the picks': change(copy => { copy.intro = "10 RFPs are worth pursuing from this week's HigherGov search, scored on the full RFP documents."; }),
  };
  for (const [name, sentences] of Object.entries(rejected)) {
    const outcome = await writePursueEmail(facts, async () => ({ text: JSON.stringify(sentences) }));
    assert.deepEqual([outcome.source, outcome.sentences], ['fallback', pursueSentencesFallback(facts)], name);
    assert.ok(outcome.reason, name);
  }
  assert.equal((await writePursueEmail(facts, async () => ({ text: 'Here is the email!' }))).reason, 'The sentences were not valid JSON.');
  assert.equal((await writePursueEmail(facts, async () => { throw new Error('secret https://x?key=1'); })).reason, 'The writer call failed.');
  assert.equal((await writePursueEmail(facts, () => new Promise(() => {}), { timeoutMs: 20 })).reason, 'The writer timed out.');
  assert.equal((await writePursueEmail(facts, null)).reason, 'No writer was available.');
});

test('the Telegram summary says what happened: sent, failed, or nothing to pursue', () => {
  const results = weekResults();
  const pursue = pursueFacts(results);
  const sentFacts = telegramFacts(results, pursue, { status: 'sent', sentences: pursueSentencesFallback(pursue) });
  const sent = renderTelegramFallback(sentFacts);
  assert.equal(sent, "Sent this week's pursue email: 1 RFP.\n\n1. **Permit portal strong** (82). No blockers stood out. [Drive folder](https://drive.example.test/strong)\n\nI looked at 10 RFPs this week.");
  assert.deepEqual(checkTelegramDraft(sent, sentFacts), { ok: true, reason: null });
  const failed = renderTelegramFallback(telegramFacts(results, pursue, { status: 'failed' }));
  assert.match(failed, /^I couldn't send this week's pursue email, so here is the RFP it would have covered:\n\n1\. \*\*Permit portal strong\*\* \(82\)\. \[Drive folder\]/);
  assert.match(failed, /Chris, the details are in the job log\.$/);
  const quiet = weekResults(weekEntries().slice(1));
  const none = renderTelegramFallback(telegramFacts(quiet, pursueFacts(quiet)));
  assert.equal(none, 'No RFPs worth pursuing this week, so no email went out. I looked at 9; the closest was **Utility management software** at 75 (it has an open question).');
});

test("the Telegram draft checks reject changed facts, wrong links, and anything the team shouldn't see", async () => {
  const results = weekResults();
  const pursue = pursueFacts(results);
  const facts = telegramFacts(results, pursue, { status: 'sent', sentences: pursueSentencesFallback(pursue) });
  const good = renderTelegramFallback(facts);
  const rejected = {
    'changed score': good.replace('(82)', '(85)'),
    'missing link': good.replace('[Drive folder](https://drive.example.test/strong)', 'Drive folder'),
    'extra link': `${good}\nMore: https://example.com/other`,
    'file path': `${good}\nSee /home/azureuser/.openclaw/workspace/reports.`,
    'gate number': good.replace('No blockers stood out.', 'Gate 6 passed.'),
    'bullets': good.replace('1. **', '- **'),
    'emoji': `${good} 📈`,
    'too long': `${good}\n${'Extra words. '.repeat(80)}`,
    'not saying it was sent': good.replace("Sent this week's", "Here's this week's"),
    'talking about a missing link': `${good} No link provided.`,
    'a missing value': good.replace('(82)', '(null)'),
  };
  for (const [name, draft] of Object.entries(rejected)) assert.equal(checkTelegramDraft(draft, facts).ok, false, name);
  // October 12 VM preview: ISA said no blockers stood out for a pick that had one.
  const withBlocker = { ...facts, picks: facts.picks.map(pick => ({ ...pick, blocker: 'Submission is only through BidNet.' })) };
  assert.equal(checkTelegramDraft(good, withBlocker).reason, 'The draft dropped a blocker.');

  const casual = good.replace("Sent this week's pursue email: 1 RFP.", "Just sent this week's pursue email to the team, 1 RFP in it.");
  // Code adds the close calls (70+, not picked) after ISA's checked message.
  const closeCalls = 'Close calls this week: **Utility management software** (75). Reply here if you want a closer look at one.';
  assert.deepEqual(facts.closeCalls, [{ name: 'Utility management software', score: 75 }]);
  // and the offer to move the Strong Pursue to Phase 2 before them.
  const offer = "Want me to move **Permit portal strong** to Phase 2: Shortlisted? Reply here and I'll move it.";
  assert.deepEqual(await writeTelegramMessage(facts, async () => ({ text: casual })), { text: `${casual}\n\n${offer}\n\n${closeCalls}`, source: 'isa', reason: null });
  // Failed and quiet weeks never ask the model.
  const quietFacts = telegramFacts(results, pursue, { status: 'failed' });
  assert.deepEqual(await writeTelegramMessage(quietFacts, async () => { throw new Error('should not be called'); }),
    { text: `${renderTelegramFallback(quietFacts)}\n\n${offer}\n\n${closeCalls}`, source: 'code', reason: null });
  // A quiet week already names its closest RFP, so the close calls leave it out.
  const quiet = telegramFacts(results, { picks: [] }, { status: 'none' });
  assert.equal(quiet.closest.name, 'Utility management software');
  assert.deepEqual(quiet.closeCalls, []);
});

test('the Telegram message offers to move each Strong Pursue to Phase 2, and nothing on a quiet week', async () => {
  const results = weekResults();
  const pursue = pursueFacts(results);
  const facts = telegramFacts(results, pursue, { status: 'sent', sentences: pursueSentencesFallback(pursue) });
  const named = names => ({ ...facts, closeCalls: [], picks: names.map((name, index) => ({ ...facts.picks[0], number: index + 1, name })) });
  const offerOf = async value => (await writeTelegramMessage(value, null)).text.split('\n\n').at(-1);
  assert.equal(await offerOf(named(['Laguna Beach website'])), "Want me to move **Laguna Beach website** to Phase 2: Shortlisted? Reply here and I'll move it.");
  assert.equal(await offerOf(named(['Laguna Beach website', 'Yonkers app'])),
    'Want me to move any of these to Phase 2: Shortlisted: **Laguna Beach website** or **Yonkers app**? Reply here with the ones to move.');
  assert.equal(await offerOf(named(['A portal', 'B app', 'C site'])),
    'Want me to move any of these to Phase 2: Shortlisted: **A portal**, **B app**, or **C site**? Reply here with the ones to move.');
  // The offer uses the name ISA gave the pick in the email, so a reply matches the message.
  const emailed = telegramFacts(results, pursue, { status: 'sent', sentences: { rfps: [{ name: 'Permit portal' }] } });
  assert.match((await writeTelegramMessage(emailed, null)).text, /Want me to move \*\*Permit portal\*\* to Phase 2/);
  // A week with nothing to pursue offers nothing.
  const quiet = weekResults(weekEntries().slice(1));
  assert.doesNotMatch((await writeTelegramMessage(telegramFacts(quiet, pursueFacts(quiet)), null)).text, /Phase 2/);
});

test('delivery: one email to the recipients, then Telegram; preview, re-runs and failures send what they should', async () => {
  const calls = [];
  const run = async (cmd, args) => { calls.push([cmd, ...args]); return 'ok'; };
  const results = weekResults();
  const to = ['marianne@example.test', 'sales@example.test'];
  const base = { results, complete: null, vibe: 'Warm', to, cc: ['dev@example.test'], noTelegram: false, run };

  const sent = await deliverPursueUpdate({ ...base, preview: false });
  assert.deepEqual(calls.map(call => call[0]), ['gog', 'openclaw']);
  const gmail = calls[0];
  assert.equal(gmail[gmail.indexOf('--to') + 1], 'marianne@example.test,sales@example.test');
  assert.equal(gmail[gmail.indexOf('--cc') + 1], 'dev@example.test');
  assert.deepEqual(sent.email.cc, ['dev@example.test']);
  assert.equal(gmail[gmail.indexOf('--subject') + 1], 'Permit portal strong — pursuing');
  assert.match(gmail[gmail.indexOf('--body-html') + 1], /Cheers,<br>ISA/);
  assert.equal(calls[1].at(-1), sent.telegram.text);
  assert.deepEqual([sent.email.status, sent.email.writtenBy, sent.email.picks, sent.telegram.status], ['sent', 'fallback', 1, 'sent']);

  calls.length = 0;
  const preview = await deliverPursueUpdate({ ...base, preview: true });
  assert.equal(calls.length, 0);
  assert.deepEqual([preview.email.status, preview.telegram.status], ['preview', 'preview']);
  assert.match(preview.emailHtml, /Permit portal strong/);

  // A re-run in the same week sends nothing new: the email goes to Marianne and Sales.
  const rerun = await deliverPursueUpdate({ ...base, preview: false, previous: { week: '41', runDate: '2026-10-09', email: sent.email } });
  assert.equal(calls.length, 0);
  assert.deepEqual([rerun.email.status, rerun.email.subject, rerun.telegram.status], ['already-sent', 'Permit portal strong — pursuing', 'skipped']);
  // A failed send doesn't count, so a re-run retries it; Telegram says the email didn't go out.
  const failing = async (cmd, args) => { calls.push([cmd, ...args]); if (cmd === 'gog') throw new Error('gmail down'); return 'ok'; };
  const failed = await deliverPursueUpdate({ ...base, preview: false, run: failing, previous: { week: '41', runDate: '2026-10-09', email: { status: 'failed' } } });
  assert.deepEqual([failed.email.status, failed.telegram.status], ['failed', 'sent']);
  assert.match(calls.at(-1).at(-1), /^I couldn't send this week's pursue email/);
  calls.length = 0;
  const unset = await deliverPursueUpdate({ ...base, preview: false, to: [] });
  assert.deepEqual([unset.email.status, unset.email.reason, calls.map(call => call[0])], ['failed', 'No recipients are set (RFP_EMAIL_TO).', ['openclaw']]);

  calls.length = 0;
  const quiet = await deliverPursueUpdate({ ...base, results: weekResults(weekEntries().slice(1)), preview: false });
  assert.deepEqual([quiet.email.status, calls.map(call => call[0])], ['none', ['openclaw']]);
  assert.match(quiet.telegram.text, /^No RFPs worth pursuing this week, so no email went out\./);
});

test('the Markdown record lists every RFP by decision, with the email blockers and links', () => {
  const markdown = renderMarkdown(weekResults());
  assert.match(markdown, /^# RFP results, week 41\n\n10 new RFPs this run: 1 strong pursue, 2 worth a look, 1 to check, 6 screened out\./);
  assert.match(markdown, /- Why Seamgen fits: Our permit portal for the City of Sample is a close match\./);
  assert.match(markdown, /## Couldn't check yet\n\n- Permit portal nodocs — City of Example, CA: couldn't get or read the RFP documents\./);
  assert.match(markdown, /\*\*Not custom software work \(2\)\*\*/);
  assert.doesNotMatch(markdown, /metadata-only|preliminary-below-threshold|failed-gate/);
});

test("ISA's voice comes from IDENTITY.md, with a default", () => {
  assert.equal(vibeFrom('- **Name:** ISA\n- **Vibe:** Warm, direct, commercially sharp\n'), 'Warm, direct, commercially sharp');
  assert.equal(vibeFrom(''), 'Warm, direct, commercially sharp');
});

test("candidate files from Jake's PowerShell tools keep their header despite the byte-order mark", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'isa-bom-'));
  try {
    const file = path.join(dir, 'candidate.md');
    await fs.writeFile(file, '\uFEFF---\ntitle: "Example AI services"\nagency_name: "Example Metroparks"\nsource_url: "https://www.highergov.com/sl/example"\n---\nBody.\n');
    const candidate = await readPortalCandidate(file);
    assert.deepEqual([candidate.title, candidate.issuer, candidate.sourceUrl], ['Example AI services', 'Example Metroparks', 'https://www.highergov.com/sl/example']);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

// October 9: the gateway was down for an OpenClaw update when the run finished.
test("a late delivery counts as the week it belongs to, so that week's Friday run still sends", async () => {
  assert.equal(reportWeek('2026-10-14', undefined), '42');
  assert.equal(reportWeek('2026-10-14', '2026-10-09'), '41');
  // Redoing October 9 on October 14 (week 41) leaves Friday October 16 (week 42) free to send.
  const lateRun = { runDate: '2026-10-14', week: reportWeek('2026-10-14', '2026-10-09'), email: { status: 'sent' } };
  const friday = { ...weekResults(), runDate: '2026-10-16', week: reportWeek('2026-10-16', undefined) };
  const calls = [];
  const sent = await deliverPursueUpdate({ results: friday, complete: null, vibe: 'Warm', to: ['marianne@example.test'], cc: [], previous: lateRun,
    preview: false, noTelegram: true, run: async cmd => { calls.push(cmd); return 'ok'; } });
  assert.deepEqual([sent.email.status, calls], ['sent', ['gog']]);
});

test('the Telegram send is retried while the gateway is down, and only then', async () => {
  const gatewayDown = 'Gateway not reachable at ws://127.0.0.1:18789 (ECONNREFUSED). Start it with `openclaw gateway run`.';
  const deliver = async (telegramErrors) => {
    const calls = [], waits = [];
    const run = async cmd => {
      calls.push(cmd);
      const error = cmd === 'openclaw' && telegramErrors.shift();
      if (error) throw new Error(error);
      return 'ok';
    };
    const result = await deliverPursueUpdate({ results: weekResults(), complete: null, vibe: 'Warm', to: ['marianne@example.test'], cc: [],
      preview: false, noTelegram: false, run, sleep: async ms => { waits.push(ms); } });
    return { result, waits, emails: calls.filter(cmd => cmd === 'gog').length, sends: calls.filter(cmd => cmd === 'openclaw').length };
  };

  const recovered = await deliver([gatewayDown, gatewayDown]);
  assert.equal(recovered.result.telegram.status, 'sent');
  assert.equal(recovered.result.telegram.attempts, 3);
  assert.equal(recovered.result.telegram.error, undefined);
  assert.deepEqual(recovered.waits, [180000, 180000]);
  assert.equal(recovered.emails, 1);

  const stillDown = await deliver(Array(9).fill(gatewayDown));
  assert.equal(stillDown.result.telegram.status, 'failed (1)');
  assert.match(stillDown.result.telegram.error, /Gateway not reachable/);
  assert.deepEqual([stillDown.sends, stillDown.waits.length, stillDown.result.telegram.attempts], [5, 4, 5]);
  assert.equal(stillDown.result.email.status, 'sent');

  // A timeout may have posted the message; sending again could post it twice.
  const unclear = await deliver(['openclaw timed out after 45000ms']);
  assert.equal(unclear.result.telegram.status, 'failed (1)');
  assert.deepEqual([unclear.sends, unclear.waits.length], [1, 0]);
});

test("what the buyer wants comes from HigherGov's summary, else its description, and isn't cut at \"No.\"", () => {
  const body = (summary, description) => `# T\r\n\r\n## HigherGov AI summary\r\n${summary}\r\n\r\n## Opportunity description (verbatim from HigherGov)\r\n${description}\r\n\r\n## Attachments\r\n_None._\r\n`;
  assert.equal(needOf({ body: body('Background The port wants a passenger app (RFP No. 26-1). It runs two years.', 'Long text.') }),
    'The port wants a passenger app (RFP No. 26-1).');
  // An empty summary used to return the next heading as what the buyer wants.
  assert.equal(needOf({ body: body('', 'The county needs a GIS program manager. Details follow.') }), 'The county needs a GIS program manager.');
  assert.equal(needOf({ body: body('', ''), frontmatter: {} }), '');
});

test("a product buy found in the documents is never a pick: it asks the agency first", () => {
  // Raleigh's fire records system, October 14: an existing-product install with current-install
  // obligations, references unconfirmed, and a could-reach score of 71. It showed as Worth a look.
  const conditional = { rule: '2a', question: 'Would a purpose-built records system without existing fire-department installs qualify?',
    qaStatus: 'open', qaDueDate: '2026-10-30', commercialOnly: false, evidence: cited };
  const raleigh = reportEntry({ candidate: candidate('fire-rms', { title: 'Fire records management system', issuer: 'City of Example' }), preliminary: preliminary(66),
    final: result({ recommendation: 'Needs review', potential: 71, judgment: { conditional },
      gates: { gate2: { pass: null, reason: 'Existing-product implementation and configuration, not a material custom build.' },
        gate6: { pass: null, reason: 'Three recent references remain unverified.' } } }), documentStatus: 'full-text' });
  assert.deepEqual([raleigh.tier, raleigh.reason], ['check', 'agency']);
  assert.deepEqual([raleigh.agencyQuestion, raleigh.agencyQuestionBy], [conditional.question, '2026-10-30']);
  const results = weekResults([strongPick(), raleigh]);
  // Gate 2a: Raleigh's obligations are product-vendor proof, so it isn't called a product buy.
  assert.equal(raleigh.agencyRule, '2a');
  assert.match(renderMarkdown(results), /- Fire records management system — City of Example, CA: asks for proof a product vendor would have \(existing installs or demos\), so it needs the agency's answer on whether a services firm qualifies\. Question for the agency \(questions due Oct 30\): Would a purpose-built/);
  assert.equal(plainOutcome(raleigh).decision, 'Ask the agency first');
  assert.match(plainOutcome(raleigh).why, /^Asks for proof a product vendor would have.*Question for the agency \(questions due Oct 30\)/);
  assert.doesNotMatch(plainOutcome(raleigh).why, /product buy/);
  // The same when the scorer already called it Conditional — Ask the Agency.
  const asked = reportEntry({ candidate: candidate('asked'), preliminary: preliminary(66),
    final: result({ recommendation: 'Conditional — Ask the Agency', potential: 71, extra: { conditional } }), documentStatus: 'full-text' });
  assert.deepEqual([asked.tier, asked.reason], ['check', 'agency']);
  // Gate 2, a product buy, keeps the blunt wording, also when the model writes the rule as a number.
  for (const rule of ['2', 2]) {
    const product = reportEntry({ candidate: candidate('erp', { title: 'ERP software', issuer: 'Village of Example' }), preliminary: preliminary(66),
      final: result({ recommendation: 'Needs review', potential: 70, judgment: { conditional: { ...conditional, rule } },
        gates: { gate2: { pass: null, reason: 'Licensed ERP implementation, not a material custom build.' } } }), documentStatus: 'full-text' });
    assert.equal(product.agencyRule, '2');
    assert.match(plainOutcome(product).why, /^Looks like a product buy, so it needs the agency's answer on a custom build first\./);
  }
  // A results file written before agencyRule existed reads as before.
  const { agencyRule, ...older } = raleigh;
  assert.match(plainOutcome(older).why, /^Looks like a product buy/);
});

// What the agency-posting attempt found, as posting-documents.mjs returns it.
const postingOf = (outcome, { portal = '', access = 'unknown' } = {}) => ({ host: 'bids.example.gov', portal, access, outcome, reason: '', listed: 0, downloaded: 0,
  skipped: { offDomain: 0, duplicate: 0, unsupported: 0, overCap: 0, unmatched: 0 } });

test("missing documents on a login portal get their own group, naming the portal; other misses say why", () => {
  const login = reportEntry({ candidate: candidate('pp'), preliminary: preliminary(74), documentStatus: 'document-list-empty',
    posting: postingOf('skipped-known-portal', { portal: 'Public Purchase', access: 'free-account' }) });
  assert.deepEqual([login.tier, login.reason, login.reasonDetail, login.portal],
    ['check', 'portal', 'Public Purchase', { name: 'Public Purchase', access: 'free-account', outcome: 'skipped-known-portal' }]);
  assert.deepEqual(plainOutcome(login), { decision: 'Needs a portal login', why: 'The documents need a free Public Purchase account to download.' });
  // A sign-in page met at an unlisted site, and a full-text "Needs documents" on a paid portal.
  const signIn = reportEntry({ candidate: candidate('signin'), preliminary: preliminary(66), documentStatus: 'document-list-empty', posting: postingOf('login-required') });
  assert.equal(plainOutcome(signIn).why, "The documents need a login on the agency's portal.");
  const partial = reportEntry({ candidate: candidate('ds'), preliminary: preliminary(79), final: result({ recommendation: 'Needs documents' }),
    documentStatus: 'partial-documents', posting: postingOf('skipped-known-portal', { portal: 'DemandStar', access: 'paid' }) });
  assert.deepEqual([partial.reason, plainOutcome(partial).why], ['portal', 'The documents need a paid DemandStar account to download.']);
  // Not a login: the reason stays "documents", with the cause in brackets.
  const botCheck = reportEntry({ candidate: candidate('emma'), preliminary: preliminary(60), documentStatus: 'document-list-empty',
    posting: postingOf('skipped-known-portal', { portal: 'eMMA (Maryland)', access: 'bot-check' }) });
  assert.deepEqual([botCheck.reason, plainOutcome(botCheck).why],
    ['documents', "Couldn't get or read the RFP documents (they are on an agency site with a bot check, so someone has to download them)."]);
  const unlisted = reportEntry({ candidate: candidate('quiet'), preliminary: preliminary(62), documentStatus: 'document-list-empty', posting: postingOf('no-documents-listed') });
  assert.equal(plainOutcome(unlisted).why, "Couldn't get or read the RFP documents (the agency posting didn't list them).");
  // With nothing known, as before.
  const plain = reportEntry({ candidate: candidate('none'), preliminary: preliminary(62), documentStatus: 'document-list-empty', posting: postingOf('not-attempted') });
  assert.deepEqual([plain.reason, plainOutcome(plain).why], ['documents', "Couldn't get or read the RFP documents."]);

  const markdown = renderMarkdown(weekResults([...weekEntries(), login, botCheck]));
  assert.match(markdown, /## Couldn't check yet\n\n\*\*Documents need a portal login \(1\)\*\*\n\n- Permit portal pp — City of Example, CA: the documents need a free Public Purchase account to download\. Listing score 74\. Due: Not confirmed \(the listing says Oct 28\)\. \[HigherGov listing\]\(https:\/\/www\.highergov\.com\/sl\/contract-opportunity\/pp\) · \[Agency posting\]\(https:\/\/bids\.example\.gov\/pp\)\n\n\*\*Other checks \(2\)\*\*\n\n- Permit portal nodocs — [^\n]+\n- Permit portal emma — City of Example, CA: couldn't get or read the RFP documents \(they are on an agency site with a bot check/);
});

test("the Telegram summary names RFPs waiting on a portal login once, after the close calls, in code's words", async () => {
  const waiting = (slug, score, portal) => reportEntry({ candidate: candidate(slug, { title: `Records system ${slug}` }), preliminary: preliminary(score),
    documentStatus: 'document-list-empty', posting: postingOf('skipped-known-portal', { portal, access: 'free-account' }) });
  const close = reportEntry({ candidate: candidate('close', { title: 'Close call portal' }), preliminary: preliminary(72), documentStatus: 'document-list-empty' });
  const results = weekResults([close, waiting('a', 79, 'Public Purchase'), waiting('b', 76, 'RAMP LA'), waiting('c', 74, 'Public Purchase'), waiting('d', 60, 'Bonfire')]);
  const facts = telegramFacts(results, pursueFacts(results));
  assert.deepEqual(facts.portalLogins, { count: 4, named: [
    { name: 'Records system a', portal: 'Public Purchase' }, { name: 'Records system b', portal: 'RAMP LA' }, { name: 'Records system c', portal: 'Public Purchase' }] });
  // A portal RFP at 70+ is not also a close call.
  assert.deepEqual(facts.closeCalls.map(call => call.name), ['Close call portal']);
  const message = await writeTelegramMessage(facts, null);
  assert.match(message.text, /Close calls this week: \*\*Close call portal\*\* \(72\)\. Reply here if you want a closer look at one\.\n\n4 RFPs need a portal login before their documents can be read: \*\*Records system a\*\* \(Public Purchase\), \*\*Records system b\*\* \(RAMP LA\), \*\*Records system c\*\* \(Public Purchase\), and 1 more\. They're in the report\.$/);
  // None waiting: no line.
  const quiet = telegramFacts(weekResults([close]), pursueFacts(weekResults([close])));
  assert.doesNotMatch((await writeTelegramMessage(quiet, null)).text, /portal login/);
});
