import { assessDeadline, createAssessmentContext, parseDeadlineDate, timelinePoints } from './rfp-deadline.mjs';
import { classifyDocumentRecord, evaluateDocumentCompleteness } from './highergov-document-flow.mjs';
import { COMPANY_FACTS_SOURCE_ID, factCurrency, factFromQuote, notHeldCurrency } from './rfp-company-facts.mjs';

export const CATEGORY_BANDS = {
  caseStudy: { clone: [25, 25], sameCapability: [18, 24], adjacent: [12, 17], remote: [6, 11], none: [0, 5] },
  agencyTypeScore: { icp: [15, 15], adjacent: [10, 13], privateProof: [5, 9], none: [0, 4] },
  tech: { proven: [15, 15], mostlyKnown: [10, 14], halfNew: [5, 9], unfamiliar: [0, 4], agnostic: [13, 15] },
  ai: { central: [10, 10], component: [6, 9], potential: [3, 5], none: [0, 2] },
  deal: { sweetSpot: [10, 10], viable: [7, 9], large: [4, 6], veryLarge: [1, 3], uncertain: [0, 0] },
  compliance: { demonstrated: [10, 10], adjacent: [6, 9], standard: [3, 5], unfamiliar: [0, 2] },
  competitive: { favorable: [10, 10], someAdvantages: [7, 9], neutral: [4, 6], unfavorable: [1, 3], closed: [0, 0] },
};
const keys = Object.keys(CATEGORY_BANDS);
// Preliminary score at which ISA fetches the documents and scores the full text. Jake
// fetched only at 75+ because his browser-driven fetch was slow and manual; the HigherGov
// API makes it cheap, and listing-only scores of good software RFPs land around 60-70.
// The decision bands are unchanged: 75+ Strong Pursue, 50-74 Worth a look, below 50 No-bid.
export const DOCUMENT_FETCH_THRESHOLD = 50;
const money = value => {
  if (value === '' || value === null || value === undefined || !/^[\d,.\s$]+$/.test(String(value))) return null;
  const result = Number(String(value).replace(/[,$\s]/g, ''));
  return Number.isFinite(result) && result >= 0 ? result : null;
};
const norm = value => String(value ?? '').replace(/\s+/g, ' ').trim();
const VALUE_CLAUSE = /(?:total project value|project budget|estimated project (?:size|value|cost)|contract value|budget(?: amount)?|not.to.exceed)\s*(?:is|of|:|=)?\s*\$\s*([\d,]+(?:\.\d+)?)\s*(million|thousand|[mk]\b)?/i;
const dollars = (digits, unit = '') => Number(digits.replaceAll(',', '')) * (/^(m|million)$/i.test(unit) ? 1e6 : /^(k|thousand)$/i.test(unit) ? 1e3 : 1);
const PRE_SOLICITATION = /request\s+for\s+information|\bRFI\b|sources?\s+sought|pre-?solicitation|market\s+research/i;

// Completeness of the supplied documents alone, using the shared document check.
export function documentEvidence(documents = []) {
  const manifest = documents.map((doc, i) => {
    const file = doc.file || doc.name || `document-${i + 1}`;
    return { ...classifyDocumentRecord({ file_name: file, text: doc.text }), local_file_name: file, source_file_name: file,
      downloaded: Boolean(doc.text), extracted: Boolean(norm(doc.text)), document_status: doc.text ? 'downloaded and extracted' : 'failed' };
  });
  return evaluateDocumentCompleteness({ manifest });
}

// The opportunity facts in a candidate.md body: HigherGov's summary and description.
// The rest of the body is not about the RFP. The intake's note to the old chat scorer
// says no attachment text was read, even when the full documents are now attached,
// and people wrote scores into the file (Jake's "KILL GATES … PASS" screens, as HTML
// comments or extra sections). A body without sections is a plain description and is kept.
const INTAKE_SECTIONS = ['## HigherGov AI summary', '## Opportunity description'];
export function intakeText(body) {
  const sections = String(body || '').replace(/<!--[\s\S]*?-->/g, '').split(/^(?=## )/m);
  if (sections.length === 1) return sections[0].trim();
  return sections.filter(section => INTAKE_SECTIONS.some(heading => section.startsWith(heading))).join('').trim();
}

export function scoringSources(input) {
  const frontmatter = input.candidate?.frontmatter || {};
  // Do not feed a prior run's scores, judgments, or auth-bearing document URLs
  // back to the judge as if they were current opportunity facts.
  const metadataKeys = ['title', 'agency_name', 'agency_type', 'due_date', 'captured_date',
    'val_est_low', 'val_est_high', 'description_text', 'ai_summary', 'opp_type', 'set_aside',
    'naics_code', 'version_key', 'opp_key', 'primary_contact_name', 'primary_contact_email'];
  const metadata = Object.fromEntries(metadataKeys.filter(key => frontmatter[key] !== undefined).map(key => [key, frontmatter[key]]));
  return [
    { id: 'metadata', kind: 'metadata', text: `${JSON.stringify(metadata)}\n${intakeText(input.candidate?.body)}` },
    ...(input.documents || []).map((doc, i) => ({ id: `doc-${i + 1}`, kind: 'document',
      file: doc.file || doc.name || `document-${i + 1}`, text: String(doc.text || '') })),
    ...(input.companySources || []),
    ...(input.landscapeSources || []),
  ];
}

// `at` is the answer field being checked. Its path goes into the error, because a rejected
// answer is sent back to the model with this message (previousAnswerRejected) and kept in
// the audit. Until November 3, "Missing scoring evidence." came from about 25 checks with
// no field named, so the retry could only guess what to fix: on October 23 and 30, 21 of
// 45 retried answers were rejected again.
function cite(evidence, sources, { required = true, kind, at = 'evidence' } = {}) {
  if (!Array.isArray(evidence) || (required && !evidence.length)) throw new Error(`Missing scoring evidence at ${at}.`);
  evidence.forEach((item, i) => citeOne(item, sources, { kind, at: `${at}[${i}]` }));
}

function citeOne(item, sources, { kind, at }) {
  const kinds = kind ? (Array.isArray(kind) ? kind : [kind]) : null;
  const source = sources.get(item?.sourceId);
  const problem = !source ? 'unknown source'
    : kinds && !kinds.includes(source.kind) ? `needs a ${kinds.join(' or ')} excerpt, cites ${source.kind}`
      : !norm(item.quote) || !norm(source.text).includes(norm(item.quote)) ? 'quote is not in the source' : null;
  if (problem) throw new Error(`Scoring citation does not match the supplied evidence at ${at}: ${problem}.`);
}

export function assessProjectValue(frontmatter = {}, documents = []) {
  const estimates = [];
  for (const doc of documents) {
    // Match a project-value clause, never an arbitrary first dollar amount.
    for (const clause of String(doc.text || '').split(/[\n;]+/)) {
      if (/no (?:project )?budget (?:is )?stated|insurance|bond|coverage|previous award|prior award/i.test(clause)) continue;
      const match = clause.match(VALUE_CLAUSE);
      if (!match) continue;
      const amount = dollars(match[1], match[2]);
      const range = clause.slice(match.index + match[0].length).match(/^\s*(?:-|–|—|to)\s*\$?\s*([\d,]+(?:\.\d+)?)\s*(million|thousand|[mk]\b)?/i);
      const high = range ? dollars(range[1], range[2] || match[2]) : null;
      estimates.push({ amount, high, ceiling: /not.to.exceed/i.test(match[0]), evidence: match[0] + (range?.[0] || '') });
    }
  }
  const unique = [...new Set(estimates.map(item => `${item.amount}:${item.high ?? ''}:${item.ceiling}`))];
  if (unique.length > 1) return { status: 'conflicting', below: false, estimate: null, reason: 'Official project values conflict; do not pick the most favorable amount.' };
  if (unique.length === 1) {
    const { amount, high, ceiling, evidence } = estimates[0];
    if (high !== null && high < amount) return { status: 'conflicting', below: false, estimate: null, reason: 'Official project-value bounds are inconsistent.' };
    return { status: ceiling ? 'ceiling' : high !== null ? 'range' : 'stated', below: (high ?? amount) < 100000,
      estimate: high === null ? amount : null, low: high === null ? null : amount, high: high ?? (ceiling ? amount : null), reason: evidence };
  }
  const low = money(frontmatter.val_est_low), high = money(frontmatter.val_est_high);
  if (low !== null && high !== null && high < low) return { status: 'conflicting', below: false, estimate: null, reason: 'Listing value bounds are inconsistent.' };
  const below = high !== null && high < 100000;
  return { status: low === null && high === null ? 'unstated' : 'listing',
    below, estimate: low !== null && high === low ? low : null, low, high,
    reason: below ? `The HigherGov listing estimate tops out at $${high.toLocaleString('en-US')}, below the $100,000 minimum.`
      : 'HigherGov estimate, not a confirmed buyer budget. A low-only estimate is not an upper bound.' };
}

function timelineFor(input) {
  const phase = input.phase || 'full-text';
  const timeline = assessDeadline({ metadataDueDate: input.candidate?.frontmatter?.due_date,
    documents: phase === 'preliminary' ? [] : (input.documents || []).map(doc => ({ ...doc, name: doc.name || doc.file })), assessment: input.assessment || createAssessmentContext() });
  // Jake used the listing date when nothing else gave one. Before documents it passes;
  // when the documents don't state a deadline, Gate 1 stays open (a blocker to confirm)
  // but still earns its timeline points. A listing date under 10 days or past fails.
  if (timeline.status === 'metadata-only' && Number.isFinite(timeline.days)) {
    const ok = timeline.days >= 10 && !timeline.expired;
    const confirm = phase === 'preliminary' ? 'the solicitation must confirm it' : "the documents don't state one, so confirm it";
    const note = timeline.expired ? 'The listing deadline has passed.'
      : `The listing deadline is ${timeline.days} days away${ok ? `; ${confirm}` : ', below the 10-day minimum'}.`;
    return { ...timeline, pass: ok ? (phase === 'preliminary' || null) : false, score: timelinePoints(timeline.days), note };
  }
  return timeline;
}

// A result without a validated judgment. Only deterministic facts (deadline, known
// sub-$100K value) are recorded, and a known failure still wins; no category is scored.
export function unscoredRfp(input, reason = 'AI scoring is unavailable.', recommendation = null) {
  const timeline = timelineFor(input);
  const value = assessProjectValue(input.candidate?.frontmatter, input.documents);
  const failed = value.below || timeline.pass === false;
  return {
    gate: { gate1: timeline.pass, gate2: null, gate3: null, gate4: null, gate5: value.below ? false : null, gate6: null,
      gate1Due: timeline.due, gate1Days: timeline.days },
    categories: null, cp: null, timeline, value, total: null,
    qualification_status: failed ? 'failed-gate' : 'provisional',
    recommendation: failed ? 'No-bid' : recommendation || (timeline.pass === null ? 'Deadline needs review' : 'Needs review'),
    scoring_confidence: input.phase === 'preliminary' || !input.documents?.length ? 'metadata-only' : 'partial-documents',
    reasons: [reason], flags: [], judgments: null,
  };
}

const GATE_NAMES = ['gate1', 'gate2', 'gate3', 'gate4', 'gate5', 'gate6'];
// Gate 6a standing company fact (rfp-scoring-skill.md): Seamgen has one clean
// government reference, Florida DEP. It is not re-proven per RFP, unless the
// company-facts record is supplied; then that record's confirmations replace it.
const GOVERNMENT_REFERENCES = 1;

// How many public-sector references Seamgen can field today. Without the company-facts
// record this is Jake's standing fact. With it, only references confirmed available
// within the last year count; a listed but unconfirmed one leaves Gate 6 open to
// reconfirm rather than failing it, because the client may well still agree.
// A record that lists no public-sector reference at all (one still being filled in,
// say) says nothing about references, so the standing fact applies as if it were
// absent. Listing Florida DEP as unavailable is what retires the standing fact.
function referenceCeiling(sources, assessmentDate) {
  const record = sources.get(COMPANY_FACTS_SOURCE_ID);
  const standing = { government: GOVERNMENT_REFERENCES, public: Infinity, listed: 0, toConfirm: [] };
  if (!Array.isArray(record?.facts)) return standing;
  if (!record.facts.some(fact => fact.type === 'reference' && fact.clientType !== 'commercial')) return standing;
  const publicRefs = record.facts.filter(fact => fact.type === 'reference' && fact.clientType !== 'commercial' && fact.status !== 'unavailable');
  const current = publicRefs.filter(fact => factCurrency(fact, assessmentDate).current);
  return { government: current.filter(fact => fact.clientType === 'government').length, public: current.length,
    listed: publicRefs.length, toConfirm: publicRefs.filter(fact => !current.includes(fact)).map(fact => factCurrency(fact, assessmentDate).reason) };
}

// Only the company-facts record shows a credential is held today; Assets and the case
// studies are historical proposal text. A cited entry that has lapsed or is over a year
// old keeps Gate 6 open with the reason, so someone reconfirms it instead of guessing.
function heldCredentialRecord(claim, sources, assessmentDate) {
  const facts = claim.companyEvidence.map(item => factFromQuote(sources.get(item.sourceId), item.quote))
    .filter(fact => fact && fact.type !== 'reference' && fact.status === 'held'
      && norm(fact.holder) === norm(claim.holder) && fact.verifiedDate === claim.verifiedDate);
  if (!facts.length) throw new Error('A held credential must cite its held entry in the company facts record.');
  const checks = facts.map(fact => factCurrency(fact, assessmentDate));
  return checks.some(check => check.current) ? null : checks[0].reason;
}

// "Seamgen doesn't hold this" fails Gate 6 only when the claim cites a not-held entry
// in the company facts record, confirmed within the last year, for the same credential
// by name. Unconfirmed insurance, an Esri partnership nobody has checked, or a not-held
// entry for a different credential (an individual Esri certification is not a company
// Esri partnership) leave the gate open with what to confirm. Returns null when the
// record settles it, otherwise the note for the report.
function notHeldCredentialRecord(claim, sources, assessmentDate, at) {
  const evidence = Array.isArray(claim.companyEvidence) ? claim.companyEvidence : [];
  if (evidence.length) cite(evidence, sources, { kind: 'company', at: `${at}.companyEvidence` });
  const name = norm(claim.name).toLowerCase();
  const facts = evidence.map(item => factFromQuote(sources.get(item.sourceId), item.quote))
    .filter(fact => fact && fact.type !== 'reference' && fact.status === 'not-held' && norm(fact.name).toLowerCase() === name);
  const checks = facts.map(fact => notHeldCurrency(fact, assessmentDate));
  if (checks.some(check => check.current)) return null;
  return checks.length ? `Reconfirm ${checks[0].reason}.`
    : `Confirm whether Seamgen holds ${norm(claim.name)}; the company facts record doesn't confirm it is not held.`;
}

const BID_STATUS = { open: null, closed: 'Not an open bid', watch: 'Watch item' };

function sourceMap(input) {
  const list = scoringSources(input);
  if (new Set(list.map(source => source.id)).size !== list.length) throw new Error('Duplicate scoring source IDs.');
  return new Map(list.map(source => [source.id, source]));
}

// Judgments are persisted with the decision. Validate even non-decisive
// citations so a no-bid route cannot retain invented supporting evidence.
function validateAllCitations(judgment, sources) {
  const pending = [[judgment, '']], visited = new Set();
  while (pending.length) {
    const [value, at] = pending.pop();
    if (!value || typeof value !== 'object' || visited.has(value)) continue;
    visited.add(value);
    if (Object.hasOwn(value, 'sourceId') || Object.hasOwn(value, 'quote')) citeOne(value, sources, { at });
    for (const [key, item] of Object.entries(value)) pending.push([item, Array.isArray(value) ? `${at}[${key}]` : at ? `${at}.${key}` : key]);
  }
}

function requireNamedPartner(partner, sources, label, at) {
  cite(partner.evidence, sources, { kind: 'company', at: `${at}.evidence` });
  if (!partner.evidence.some(item => norm(item.quote).includes(norm(partner.name)))) throw new Error(`${label} partner is not named in the cited record.`);
}

// Subrules are explicit model judgments, not guesses made by scanning keywords.
// Every assertion must be grounded in the supplied company and buyer records.
function applySubrules(gate, judgment, sources, timeline, notes = []) {
  if (!judgment.subrules) throw new Error('Missing mandatory subrule assessments.');
  const { product, eligibility, submission } = judgment.subrules;
  if (!product || !eligibility || !submission) throw new Error('Missing Gate 2a, 4, or 6a assessment.');
  // A definite assessment needs evidence. "Unknown" has nothing to cite and never passes a gate.
  cite(product.evidence, sources, { required: product.hardProductObligations !== null, at: 'subrules.product.evidence' });
  cite(submission.evidence, sources, { required: submission.status !== 'unknown', at: 'subrules.submission.evidence' });
  // Eligibility is unknown when neither the qualification answer nor the reference count is
  // given; Gate 6 then stays open below. The prompt has always said an unknown answer may
  // have empty evidence, but until November 3 this check demanded evidence anyway, so a
  // model that followed the prompt was rejected. Listings rarely state qualifications:
  // on October 30, 127 of 165 listing-stage answers left eligibility unknown.
  cite(eligibility.evidence, sources, { required: eligibility.meetsMandatoryQualifications !== null || eligibility.publicReferences !== null,
    at: 'subrules.eligibility.evidence' });

  // Gate 2a: existing installs or mandatory demos need a real integrator partner or a conditional question.
  if (![true, false, null].includes(product.hardProductObligations)) throw new Error('Invalid product obligations.');
  if (product.partner) {
    if (!norm(product.partner.name) || product.partner.verified !== true || product.partner.sellsThroughIntegrators !== true) {
      throw new Error('Product partner is not verified for integrator delivery.');
    }
    requireNamedPartner(product.partner, sources, 'Product', 'subrules.product.partner');
  }
  if (product.hardProductObligations === true && !product.partner && !judgment.conditional) gate.gate2 = false;
  if (product.hardProductObligations === null && gate.gate2 !== false) gate.gate2 = null;

  // Gate 4: a buyer's contact email is not an allowed submission method.
  if (!['feasible', 'blocked', 'unknown'].includes(submission.status)) throw new Error('Invalid submission assessment.');
  if (submission.status === 'blocked') gate.gate4 = false;
  if (submission.status === 'unknown') gate.gate4 = null;
  if (submission.status === 'feasible' && !['existing-account', 'feasible-registration', 'allowed-method'].includes(submission.basis)) {
    throw new Error('A contact email alone does not establish submission access.');
  }

  // Gates 6/6a: actual mandatory qualifications and the public-sector reference ceiling.
  // `failed` records a Gate 6 failure one of these rules settles. The judge's own
  // "fail" on Gate 6 stands only when one does (see the end of this function).
  let failed = false;
  if (eligibility.publicReferences !== null && (!Number.isInteger(eligibility.publicReferences) || eligibility.publicReferences < 0)) {
    throw new Error('Invalid public-sector reference count.');
  }
  if (eligibility.partner) {
    if (!norm(eligibility.partner.name) || eligibility.partner.verified !== true || !Number.isInteger(eligibility.partner.governmentReferences)) {
      throw new Error('Unverified reference partner.');
    }
    requireNamedPartner(eligibility.partner, sources, 'Reference', 'subrules.eligibility.partner');
  }
  if (eligibility.publicReferences >= 3 && (!eligibility.partner || eligibility.partner.governmentReferences < eligibility.publicReferences)) {
    gate.gate6 = false;
    failed = true;
  }
  if (eligibility.publicReferences > 0 && eligibility.publicReferences < 3 && !eligibility.partner) {
    cite(eligibility.companyEvidence, sources, { kind: ['company', 'case-study'], at: 'subrules.eligibility.companyEvidence' });
    // Jake's standing fact covers one; a second needs the model to confirm the RFP accepts it.
    // The model's count can never exceed what the company-facts record confirms.
    const ceiling = referenceCeiling(sources, timeline.assessmentDate);
    const claimed = eligibility.availableGovernmentReferences;
    const available = Number.isInteger(claimed) ? Math.min(claimed, ceiling.public) : claimed ?? ceiling.government;
    if (!Number.isInteger(available) || available < eligibility.publicReferences) {
      const reconfirm = eligibility.publicReferences <= ceiling.listed;
      gate.gate6 = claimed === null || reconfirm ? null : false;
      if (gate.gate6 === false) failed = true;
      if (reconfirm && ceiling.toConfirm.length) notes.push(`Public-sector references to reconfirm: ${ceiling.toConfirm.join('; ')}.`);
    }
  }
  const qualifications = eligibility.meetsMandatoryQualifications;
  if (![true, false, null].includes(qualifications)) throw new Error('Invalid qualification assessment.');
  if (eligibility.publicReferences === null) gate.gate6 = gate.gate6 === false ? false : null;
  // The real case-study library is company evidence for past delivery and
  // references. Named/current credentials and partners still need their
  // separate company-record checks, not a project keyword.
  if (qualifications === true && eligibility.requiresCompanyProof) {
    cite(eligibility.companyEvidence, sources, { kind: ['company', 'case-study'], at: 'subrules.eligibility.companyEvidence' });
  }
  const credentials = eligibility.credentials ?? [];
  if (!Array.isArray(credentials)) throw new Error('Invalid credential evidence.');
  for (const [i, claim] of credentials.entries()) {
    const at = `subrules.eligibility.credentials[${i}]`;
    cite(claim.requirementEvidence, sources, { at: `${at}.requirementEvidence` });
    if (!norm(claim.name) || ![true, false, null].includes(claim.held)) throw new Error('Invalid credential claim.');
    if (claim.held === null) {
      gate.gate6 = gate.gate6 === false ? false : null;
      continue;
    }
    if (claim.held === false) {
      const open = notHeldCredentialRecord(claim, sources, timeline.assessmentDate, at);
      if (open) {
        gate.gate6 = gate.gate6 === false ? false : null;
        notes.push(open);
      } else {
        gate.gate6 = false;
        failed = true;
      }
      continue;
    }
    if (!norm(claim.holder) || parseDeadlineDate(claim.verifiedDate).status !== 'valid' || claim.verifiedDate > timeline.assessmentDate) {
      throw new Error('Held credentials require a named holder and dated company evidence.');
    }
    cite(claim.companyEvidence, sources, { kind: 'company', at: `${at}.companyEvidence` });
    if (!claim.companyEvidence.some(item => [claim.holder, claim.name, claim.verifiedDate].every(value => norm(item.quote).includes(norm(value))))) {
      throw new Error('Credential holder, credential, or verification date is not in the cited record.');
    }
    const lapsed = heldCredentialRecord(claim, sources, timeline.assessmentDate);
    if (lapsed) {
      gate.gate6 = gate.gate6 === false ? false : null;
      notes.push(`Reconfirm ${lapsed}.`);
    }
  }

  // "Seamgen can't meet the mandatory qualifications" fails Gate 6 only on a basis that
  // doesn't rest on an unconfirmed fact: a credential the record confirms is not held
  // (settled above), an award limited to set-aside categories Seamgen isn't in (it is
  // Other Than Small Business), or work Seamgen has never delivered.
  if (qualifications === null) gate.gate6 = gate.gate6 === false ? false : null;
  const basis = qualifications === false ? eligibility.failureBasis ?? null : null;
  if (['set-aside', 'never-delivered'].includes(basis)) {
    gate.gate6 = false;
    failed = true;
  }

  // Anything else that says "fail" (the judge's Gate 6 answer, or a shortfall resting on
  // insurance, a partnership or a registration nobody has confirmed) leaves the gate
  // open: the RFP is still scored, and the report lists what to confirm.
  if (gate.gate6 === false && !failed) {
    gate.gate6 = null;
    // An unconfirmed credential has already named itself above.
    if (!credentials.some(claim => claim.held === false)) {
      notes.push("Judged short of a mandatory qualification, but not on a confirmed company fact, a set-aside Seamgen isn't in, or work Seamgen has never delivered; confirm it before ruling the RFP out.");
    }
  }
}

// The judge's six gate answers, overridden by deterministic facts (deadline, value)
// and by the documented subrules. Gate reasons are kept in step with the final gates.
function resolveGates(judgment, sources, timeline, value) {
  if (!judgment.gates || Object.keys(judgment.gates).sort().join() !== GATE_NAMES.join()) throw new Error('Expected exactly six gates.');
  const gate = {}, gateReasons = [];
  for (const name of GATE_NAMES) {
    const item = judgment.gates[name];
    if (!item || ![true, false, null].includes(item.pass) || !norm(item.reason)) throw new Error(`Invalid gate judgment at gates.${name}.`);
    // An unknown gate still needs a reason, but has nothing to cite and never passes.
    cite(item.evidence, sources, { required: item.pass !== null, at: `gates.${name}.evidence` });
    gate[name] = item.pass;
    gateReasons.push({ gate: name.replace('gate', 'Gate '), pass: item.pass, reason: item.reason });
  }
  gate.gate1 = timeline.pass; gate.gate1Due = timeline.due; gate.gate1Days = timeline.days;
  gateReasons[0] = { gate: 'Gate 1', pass: timeline.pass, reason: timeline.note };
  if (value.below) { gate.gate5 = false; gateReasons[4] = { gate: 'Gate 5', pass: false, reason: value.reason }; }
  const estimate = judgment.value?.estimate;
  if (judgment.value?.kind === 'inferred' && Number.isFinite(estimate) && estimate >= 0 && estimate < 100000) {
    if ((value.status === 'stated' && value.estimate !== estimate)
        || (['range', 'ceiling'].includes(value.status) && (estimate > value.high || (value.low !== null && estimate < value.low)))) {
      throw new Error('Tiny-scope inference contradicts the official project value.');
    }
    cite(judgment.value.evidence, sources, { at: 'value.evidence' });
    if (!norm(judgment.value.reason)) throw new Error('A tiny-scope estimate needs its basis.');
    gate.gate5 = false; gateReasons[4] = { gate: 'Gate 5', pass: false, reason: judgment.value.reason };
  }
  const recordNotes = [];
  applySubrules(gate, judgment, sources, timeline, recordNotes);
  if (judgment.conditional && gate.gate2 === false) gate.gate2 = null;
  if (judgment.conditional?.qaStatus === 'closed' || judgment.conditional?.commercialOnly === true) gate.gate2 = false;
  for (let i = 1; i < gateReasons.length; i++) {
    if (gateReasons[i].pass !== gate[GATE_NAMES[i]]) {
      // A company-facts reconfirmation is the actual blocker; say which fact to check.
      const reason = i === 5 && recordNotes.length ? recordNotes.join(' ')
        : `Gate ${i + 1} is unresolved or not met under its documented subrule; see the recorded evidence.`;
      gateReasons[i] = { ...gateReasons[i], pass: gate[GATE_NAMES[i]], reason };
    } else if (i === 5 && gate.gate6 === null && recordNotes.length) {
      gateReasons[i] = { ...gateReasons[i], reason: `${gateReasons[i].reason} ${recordNotes.join(' ')}` };
    }
  }
  return { gate, gateReasons };
}

// Closed notices and Jake's light-screen watch items are not open bids.
function closedOrWatch(judgment, sources) {
  if (!Object.hasOwn(BID_STATUS, judgment.bidStatus)) throw new Error('Unknown bid eligibility.');
  if (judgment.bidStatus === 'open') return null;
  cite(judgment.bidEvidence, sources, { at: 'bidEvidence' });
  // Watch is Jake's light screen for pre-solicitation notices, not a way to park a live bid.
  if (judgment.bidStatus === 'watch' && !judgment.bidEvidence.some(item => PRE_SOLICITATION.test(item.quote))) {
    throw new Error('A watch item needs evidence of an RFI, Sources Sought, or pre-solicitation notice.');
  }
  return BID_STATUS[judgment.bidStatus];
}

function requiredDocuments(judgment, sources, phase) {
  const missing = judgment.requiredDocuments;
  if (!Array.isArray(missing)) throw new Error('Expected a required-document check.');
  // Before documents are fetched, the judge may name documents to retrieve from the
  // listing. They are notes for the fetch step and never block preliminary selection.
  for (const [i, requirement] of missing.entries()) {
    const at = `requiredDocuments[${i}]`;
    if (!norm(requirement.name) || !Array.isArray(requirement.documentIds) || requirement.documentIds.some(id => sources.get(id)?.kind !== 'document')) {
      throw new Error(`Invalid required-document evidence at ${at}.`);
    }
    // After the documents are read, a missing document may be known only from the HigherGov
    // listing ("see Attachment B, Statement of Work"), so it may cite the listing; a missing
    // scope document still makes the result Needs documents below. Until November 3 only a
    // buyer-document citation was accepted, while the prompt said listing-only facts cite
    // the listing, so the answer was rejected whatever the model did and the RFP was left
    // unscored. A document we have is still cited from the buyer documents.
    const kind = phase === 'preliminary' ? 'metadata' : requirement.documentIds.length ? 'document' : ['document', 'metadata'];
    cite(requirement.evidence, sources, { kind, at: `${at}.evidence` });
    // After the documents are read, the judge says whether each one defines the scope
    // (a specification, statement of work or requirements list) or is a form or addendum.
    if (phase !== 'preliminary' && typeof requirement.scope !== 'boolean') throw new Error(`Required document must say whether it defines the scope at ${at}.scope.`);
  }
  return phase === 'preliminary' ? missing : missing.map(requirement => ({ ...requirement, scope: definesScope(requirement) }));
}

// A requirements document by its name. December 18: Dorchester County's website RFP was
// listed twice and scored twice from the same PDFs, both missing Technical_Response_Matrix.xlsx.
// One answer called the matrix scope ("part of the scope wasn't read", a blocker), the other
// a referenced document (a note), so only one copy carried the warning. The name now decides
// it: a requirements or response matrix, statement or scope of work, specification or
// technical requirements is scope whatever the model said. Only a matrix of requirements or
// responses counts: an evaluation, scoring or RACI matrix says how bids are judged or who
// does what, not the work. A bare "Technical Response" is OpenGov's upload slot for the
// bidder's own proposal, so it is not scope either. Forms, pricing, insurance, policies,
// standards, amendments and diagrams are never made scope by name (the November 13 cases),
// and a model's "true" is never taken away. OpenGov's "Response required" marker is not
// used: it sits on every upload, including the bidder's own proposal and pricing table.
const NOT_SCOPE_NAME = /\b(insurance|pric(e|es|ing)|cost|fees?|rate sheet|certificat\w*|affidavit|questionnaire|bond|w ?9|references?|addend(um|a)|amendments?|q ?& ?a|questions and answers|diagrams?|polic(y|ies)|manual|standards?|guidelines?|ordinance|survey|forms?|evaluation|scoring|raci|responsibilit(y|ies))\b/i;
const SCOPE_NAME = /\b((requirements?|response|functional|technical|specifications?)( (traceability|compliance))? matri(x|ces)|statement of work|scope of (work|services)|sow|specifications?|(functional|technical|business|system|software|solution|minimum|project|service) requirements)\b/i;

/** True when a required document defines (part of) the work: the model said so, or its name does. */
export function definesScope(requirement) {
  if (requirement?.scope === true) return true;
  // File names come as Technical_Response_Matrix.xlsx, Statement-of-Work.pdf or
  // TechnicalResponseMatrix.xlsx: separators become spaces and run-together words are split.
  const name = norm(String(requirement?.name ?? '').replace(/([a-z])([A-Z])/g, '$1 $2').replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
    .replace(/[-_.]+/g, ' '));
  return Boolean(name) && SCOPE_NAME.test(name) && !NOT_SCOPE_NAME.test(name);
}

// After the documents are read, the judge says whether they describe the work well enough
// to judge Gate 2, Gate 3 and the categories. Only "no" stops the score. Until November 13
// any missing document the judge called scope stopped it, and the judge called amendments,
// Q&A answers, state IT policies, diagrams and requirement matrices scope: that week 7 RFPs
// whose solicitation had been read were left at Needs documents. A "yes" must quote a
// supplied buyer document, so a listing or nothing at all can't vouch for the scope.
function scopeRead(judgment, sources, phase) {
  if (phase === 'preliminary') return null;
  const scope = judgment.scopeRead;
  if (!scope || typeof scope !== 'object' || typeof scope.read !== 'boolean') throw new Error('Full-text answers must say whether the scope was read at scopeRead.read.');
  if (!norm(scope.reason)) throw new Error('Missing reason at scopeRead.reason.');
  cite(scope.evidence, sources, { required: scope.read, kind: 'document', at: 'scopeRead.evidence' });
  return scope;
}

// Validates each category's band and grounding; returns their points.
function categoryPoints(categories, sources) {
  if (!categories || Object.keys(categories).sort().join() !== [...keys, 'timeline'].sort().join()) throw new Error('Expected exactly eight scoring categories.');
  const points = {};
  for (const key of keys) {
    const item = categories[key], band = CATEGORY_BANDS[key][item?.band];
    if (!item || !band || !Number.isInteger(item.points) || item.points < band[0] || item.points > band[1] || !norm(item.reason)) {
      throw new Error(`Invalid ${key} category or rubric band.`);
    }
    cite(item.evidence, sources, { at: `categories.${key}.evidence` });
    points[key] = item.points;
  }
  if (points.caseStudy > 5) {
    const match = categories.caseStudy;
    if (!norm(match.project)) throw new Error('A case-study match must name a real project.');
    // A bridge can cite the buyer's ask alongside our actual past work. Only
    // library evidence can establish the named project, never buyer text.
    const libraryEvidence = match.evidence.filter(item => sources.get(item.sourceId)?.kind === 'case-study');
    if (!libraryEvidence.length) throw new Error('Case-study citation needs actual library evidence.');
    cite(libraryEvidence, sources, { kind: 'case-study', at: 'categories.caseStudy.evidence' });
    if (!libraryEvidence.some(item => norm(item.quote).includes(norm(match.project)))) throw new Error('Case-study project is not in the cited library evidence.');
  }
  for (const [key, bandsNeedingProof] of [['tech', ['proven', 'mostlyKnown', 'agnostic']], ['compliance', ['demonstrated', 'adjacent']]]) {
    if (bandsNeedingProof.includes(categories[key].band) && !categories[key].evidence.some(item => ['case-study', 'company'].includes(sources.get(item.sourceId)?.kind))) {
      throw new Error(`${key} needs actual delivery evidence, not a buyer requirement alone.`);
    }
  }
  if (!categories.timeline || !Number.isInteger(categories.timeline.points)) throw new Error('Missing timeline category.');
  return points;
}

// The judged project size must agree with official value evidence and the deal band.
function validateDealSize(deal, dealBand, points, value, sources, phase, reasons) {
  if (!deal || !['stated', 'inferred', 'uncertain'].includes(deal.kind)) throw new Error('Missing project-value judgment.');
  cite(deal.evidence, sources, { at: 'value.evidence' });
  if (phase === 'full-text' && deal.kind === 'stated') cite(deal.evidence, sources, { kind: 'document', at: 'value.evidence' });
  if (deal.kind === 'uncertain') {
    if (points !== 0) throw new Error('Uncertain possibly-tiny scope earns zero deal points.');
    reasons.push('Project value is uncertain; Peter review.');
    return;
  }
  if (!Number.isFinite(deal.estimate) || deal.estimate < 100000 || (value.status === 'stated' && value.estimate !== deal.estimate)
      || (['ceiling', 'range'].includes(value.status) && (deal.estimate > value.high || (value.low !== null && deal.estimate < value.low)))) {
    throw new Error('Project estimate contradicts the value evidence.');
  }
  if (value.low !== null && value.low !== undefined && deal.kind === 'stated' && deal.estimate < value.low) throw new Error('Estimate contradicts listing lower bound.');
  // For overlapping size-band endpoints, the highest applicable band wins. A value range
  // that crosses a band edge may be scored in any band it touches: Jake gave 8–9 to ranges
  // straddling the sweet spot, where this check used to demand the estimate's own band.
  const bandOf = amount => (amount >= 250000 && amount <= 3000000 ? 'sweetSpot'
    : amount <= 5000000 ? 'viable' : amount <= 10000000 ? 'large' : 'veryLarge');
  const allowed = new Set([bandOf(deal.estimate)]);
  if (Number.isFinite(value.low) && Number.isFinite(value.high) && value.low < value.high) {
    const edges = [250000, 3000000, 5000000, 10000000].filter(edge => edge > value.low && edge < value.high);
    for (const amount of [Math.max(value.low, 100000), value.high, ...edges, ...edges.map(edge => edge + 1)]) allowed.add(bandOf(amount));
  }
  if (!allowed.has(dealBand)) throw new Error('Deal category does not match estimated size.');
  if (deal.kind === 'inferred' && !norm(deal.reason)) throw new Error('Inferred value needs a scope/comparable explanation.');
}

// Category 7: bounded effort/structural and wired-RFP deductions, applied once.
function competitivePosition(position, basePoints, sources, phase, reasons) {
  if (!position || !['Open', 'Leaning wired', 'Wired', 'Insufficient evidence'].includes(position.verdict)) throw new Error('Missing landscape verdict.');
  if (!Number.isInteger(position.effortDeduction) || ![0, -2, -3, -4].includes(position.effortDeduction)) throw new Error('Invalid effort/structural deduction.');
  const wiredBounds = position.verdict === 'Leaning wired' ? [-4, -2] : position.verdict === 'Wired' ? [-8, -5] : [0, 0];
  if (!Number.isInteger(position.wiredDeduction) || position.wiredDeduction < wiredBounds[0] || position.wiredDeduction > wiredBounds[1]) {
    throw new Error('Invalid wired deduction.');
  }
  if (phase === 'preliminary' && (position.verdict !== 'Insufficient evidence' || position.wiredDeduction)) throw new Error('Do not derive a wired verdict from metadata.');
  if (position.verdict !== 'Insufficient evidence') {
    if (!Array.isArray(position.counterEvidence) || !position.counterEvidence.length) throw new Error('A landscape verdict requires counter-evidence checks.');
    cite(position.counterEvidence, sources, { at: 'competitive.counterEvidence' });
    if (position.verdict !== 'Open') cite(position.tells, sources, { at: 'competitive.tells' });
  } else reasons.push('Landscape research insufficient; competitive score remains provisional on this point.');
  if (position.effortDeduction) cite(position.evidence, sources, { at: 'competitive.evidence' });
  const score = Math.max(0, basePoints + position.effortDeduction + position.wiredDeduction);
  return { score, base: basePoints, ...position, signals: [position.verdict] };
}

function reviewFlags(flags = [], sources) {
  return flags.map((flag, i) => {
    if (!['sensitive-industry', 'ceo-connection'].includes(flag.type) || !norm(flag.reason)) throw new Error(`Invalid review flag at flags[${i}].`);
    cite(flag.evidence, sources, { at: `flags[${i}].evidence` });
    return flag;
  });
}

// One sum for the final total, the conditional route's check, and the potential total.
const categoryTotal = categories => Object.values(categories).reduce((a, b) => a + b, 0);

// Gates 2/2a "Conditional — Ask the Agency": product framing must be the sole
// unresolved blocker and the question window must still be open.
function conditionalOutcome(base, judged, { sources, runDate, phase, deal, value }) {
  // The output contract shows the rule as 2|2a, and models answer 2 as a number.
  const conditional = { ...judged, rule: String(judged.rule ?? '') };
  cite(conditional.evidence, sources, { at: 'conditional.evidence' });
  if (!norm(conditional.question) || !['2', '2a'].includes(conditional.rule)) throw new Error('Invalid conditional route.');
  const noBid = { ...base, recommendation: 'No-bid', qualification_status: 'failed-gate', gate: { ...base.gate, gate2: false } };
  if (conditional.qaStatus === 'closed' || conditional.commercialOnly === true) return noBid;
  // Jake's listing pass carries a close Gate 2 call forward. Before the documents are read
  // the route is just an open gate: scored, so a 50+ listing gets its documents fetched and
  // the full-text pass decides the route. Until October 14 it stopped at Needs review with
  // no score, so it never reached the documents.
  if (phase === 'preliminary') return null;
  if (conditional.qaStatus !== 'open') return { ...base, recommendation: 'Needs review' };
  const review = { ...base, recommendation: 'Needs review', conditional };
  // Not a shortcut around unknown submission access, eligibility, or project size.
  if (GATE_NAMES.some(name => name !== 'gate2' && base.gate[name] === null) || deal.kind === 'uncertain' || value.status === 'conflicting') return review;
  if (conditional.qaBasis !== 'confirmed-none-posted') {
    const qa = parseDeadlineDate(conditional.qaDueDate);
    if (qa.status !== 'valid') return review;
    if (qa.date < runDate) return noBid;
    // A date-only assessment cannot prove that today's question cutoff is open.
    if (qa.date === runDate) return review;
  }
  const hypothetical = categoryTotal(base.categories);
  if (conditional.rule === '2' && (hypothetical < 50 || base.categories.caseStudy <= 5)) return noBid;
  return { ...base, recommendation: 'Conditional — Ask the Agency', conditional };
}

export function finalizeRfpScore(input, judgment) {
  if (!judgment || typeof judgment !== 'object' || Array.isArray(judgment)) throw new Error('Expected a structured scoring judgment.');
  const phase = input.phase || 'full-text';
  const sources = sourceMap(input);
  validateAllCitations(judgment, sources);
  const timeline = timelineFor(input);
  const value = assessProjectValue(input.candidate?.frontmatter, input.documents);
  const { gate, gateReasons } = resolveGates(judgment, sources, timeline, value);
  const base = { gate, gateReasons, timeline, value, reasons: gateReasons.map(item => item.reason),
    flags: [], judgments: judgment, cp: null, categories: null, total: null,
    scoring_confidence: phase === 'preliminary' ? 'metadata-only' : 'partial-documents', qualification_status: 'provisional' };

  // A known hard failure wins even when a separate deadline/document is unknown.
  if (GATE_NAMES.some(name => gate[name] === false)) return { ...base, recommendation: 'No-bid', qualification_status: 'failed-gate' };
  const notOpen = closedOrWatch(judgment, sources);
  if (notOpen) return { ...base, recommendation: notOpen };
  // An unconfirmed deadline never passes Gate 1 or earns timeline points, but the rest
  // of the RFP is still scored below, so the team sees what it would score once the
  // date is confirmed. Older answers may have omitted categories on this route.
  if (timeline.pass === null && !judgment.categories) return { ...base, recommendation: 'Deadline needs review' };
  // An incomplete evidence package cannot support weighted scoring. Check this
  // route before demanding categories the model rightly left unscored. A caller
  // can only make completeness stricter than the supplied documents show.
  const missing = requiredDocuments(judgment, sources, phase);
  const scope = scopeRead(judgment, sources, phase);
  const completeness = input.completeness?.complete === false ? input.completeness : documentEvidence(input.documents);
  if (phase === 'full-text' && !completeness.complete) return { ...base, recommendation: 'Needs documents', document_status: 'partial-documents' };
  // The solicitation was read, but it refers to a document we don't have (an exhibit, a
  // form). Like Jake, score what we have and list the document as a blocker, unless the
  // model couldn't score the categories without it.
  const unread = phase === 'full-text' ? missing.filter(item => !item.documentIds.length) : [];
  if (unread.length && !judgment.categories) return { ...base, recommendation: 'Needs documents', document_status: 'partial-documents' };
  // A score needs the scope to have been read. October 23: HigherGov served only Rhode
  // Island's bid-board cover sheet for its PDMP RFP, the specification sat on the state
  // portal, and the cover sheet scored Strong Pursue. The specification asked for an
  // out-of-the-box product. A cover sheet is scopeRead.read false, so it stops here.
  const unreadScope = unread.filter(item => item.scope);
  const unreadOther = unread.filter(item => !item.scope);
  if (scope && !scope.read) {
    base.reasons.push(`Scope not read: ${norm(scope.reason)}`);
    if (unreadScope.length) base.reasons.push(`Missing scope document: ${unreadScope.map(item => item.name).join('; ')}.`);
    return { ...base, recommendation: 'Needs documents', document_status: 'partial-documents' };
  }
  // The scope was read, but a document that is part of it wasn't (a requirements matrix,
  // an appendix). The RFP is scored as usual, Strong Pursue included, and the report lists
  // it as a blocker to confirm before bidding. Chosen on November 13 over capping it at
  // Worth a look, so a real pursue missing one appendix still reaches the team.
  if (unreadScope.length) {
    base.missing_scope = unreadScope.map(item => item.name);
    base.reasons.push(`Part of the scope wasn't read: ${base.missing_scope.join('; ')}. Confirm it before bidding.`);
  }
  if (unreadOther.length) base.reasons.push(`Missing referenced document: ${unreadOther.map(item => item.name).join('; ')}.`);
  if (phase === 'preliminary' && missing.length) base.reasons.push(`Documents to retrieve: ${missing.map(item => item.name).join('; ')}.`);

  const categories = categoryPoints(judgment.categories, sources);
  validateDealSize(judgment.value, judgment.categories.deal.band, categories.deal, value, sources, phase, base.reasons);
  if (value.status === 'conflicting') base.reasons.push(value.reason);
  const cp = competitivePosition(judgment.competitive, categories.competitive, sources, phase, base.reasons);
  const scoredCategories = { ...categories, competitive: cp.score, timeline: timeline.score };
  // What the categories add up to before an open gate is settled. A Needs review or
  // conditional result has no total; the weekly update shows this as the score if the
  // team confirms the open question. It never changes a decision.
  const scored = { ...base, cp, categories: scoredCategories, potential_total: categoryTotal(scoredCategories), flags: reviewFlags(judgment.flags, sources) };
  // A listing-only deadline is scored as an open gate; missing or conflicting dates are not.
  if (timeline.pass === null && timeline.status !== 'metadata-only') return { ...scored, recommendation: 'Deadline needs review' };
  if (judgment.conditional) {
    const runDate = input.assessment?.runDate || timeline.assessmentDate;
    const outcome = conditionalOutcome(scored, judgment.conditional, { sources, runDate, phase, deal: judgment.value, value });
    if (outcome) return outcome;
  }
  // An open gate (null) doesn't stop the score. Jake passed what he couldn't confirm
  // "with a note"; ISA keeps the gate open and the report lists its reason as a blocker.
  // An uncertain or conflicting project value still needs review.
  if ((phase === 'full-text' && judgment.value.kind === 'uncertain') || value.status === 'conflicting') {
    return { ...scored, recommendation: 'Needs review' };
  }
  const total = scored.potential_total;
  return { ...scored, total, recommendation: total >= 75 ? 'Strong Pursue' : total >= 50 ? 'Worth a look' : 'No-bid',
    qualification_status: phase === 'preliminary' ? 'provisional' : total >= 75 ? 'qualified' : 'rejected',
    scoring_confidence: phase === 'preliminary' ? 'metadata-only' : 'full-text',
    document_status: phase === 'preliminary' ? 'metadata-only' : 'full-text' };
}
