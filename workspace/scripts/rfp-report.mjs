// The weekly RFP results, the Friday pursue email, and the Telegram summary.
// Code decides every fact here: tiers, scores, deadlines, budgets, links and counts.
// ISA's model only words the email's sentences and the Telegram summary. Its words are
// used only when they pass the checks below; otherwise the code-built version goes out.
import { deadlineTimestamp, parseDeadlineDate } from './rfp-deadline.mjs';
import { PORTAL_ACCESS_TEXT, loginPortal } from './rfp-portals.mjs';

const PACIFIC = 'America/Los_Angeles';
const MIN_PICK_SCORE = 50;
const MINIMUM_DEAL = 100000;
// Jake's pursue-email limits. This file is now the only definition of the Friday email's format.
const MAX_BLOCKERS = 3;
// One line each, like Jake's: his longest Yonkers blocker ran about 185 characters.
const BLOCKER_CHARS = 220;
const MAX_TELEGRAM_CHARS = 800;
const GATE_KEYS = ['gate1', 'gate2', 'gate3', 'gate4', 'gate5', 'gate6'];
// Eligibility is usually the real blocker, so it comes first. An unconfirmed deadline
// is stated in the due line rather than asked.
const QUESTION_GATES = ['gate6', 'gate2', 'gate5', 'gate4', 'gate3'];
const DEFAULT_VIBE = 'Warm, direct, commercially sharp';
// Jake's wording for an RFP whose documents name no system in place today.
const SILENT_LINE = 'RFP is silent on any incumbent — to be confirmed in Q&A.';
// The mail → HubSpot sync turns emails from isa@ with this kind of subject into deals,
// splitting the body at blank lines (RFP_PURSUE_SUBJECT_PATTERN in
// daily-mail-hubspot-sync.mjs). Jake's format would become junk deals, so the pursue
// email's subject must never match it.
export const MAIL_SYNC_PURSUE_SUBJECT = /\b(?:rfp'?s?\s+to\s+pursue|new\s+qualified\s+rfp'?s?\s+for\s+pursue\s+decision)\b/i;

// Plain words for each screened-out reason: `one` finishes "it …" (the closest miss in a
// quiet week's message), and `heading` labels the Markdown group.
const REASONS = {
  gate1: { one: 'is due too soon or closed', heading: 'Due too soon or closed' },
  // Jake's Gate 2 also screens out work that isn't software at all (rate studies, roadway
  // design), which "buying an existing product" misdescribed.
  gate2: { one: "isn't custom software work", heading: 'Not custom software work' },
  gate3: { one: 'is hardware or equipment', heading: 'Hardware or equipment' },
  gate4: { one: "can't be submitted", heading: "Can't be submitted" },
  gate5: { one: 'is under $100k', heading: 'Under $100k' },
  gate6: { one: "needs eligibility we can't meet", heading: "Eligibility we can't meet" },
  weak: { one: 'is a weak fit', heading: 'Weak fit (score under 50)' },
  notOpen: { one: "isn't an open bid", heading: 'Not an open bid' },
  watch: { one: 'is an early notice', heading: 'Early notice (pre-solicitation)' },
  thin: { one: 'had too little detail to judge', heading: 'Too little listing detail' },
};
const CHECK_REASONS = {
  documents: "couldn't get or read the RFP documents",
  disabled: 'document fetching is turned off',
  unscored: "the AI scoring didn't finish",
  noDeadline: "the due date couldn't be confirmed from the RFP",
  // Gate 2: the agency is buying a product. Also older results files, which have no agencyRule.
  agency: "looks like a product buy, so it needs the agency's answer on a custom build first",
  // Gate 2a: the work may be custom, but the RFP asks for proof only a product vendor has
  // (existing installs, demos of workflows already running). Until November 13 these shared
  // the product-buy wording, which misdescribed Laguna Beach's website redesign.
  agencyVendor: "asks for proof a product vendor would have (existing installs or demos), so it needs the agency's answer on whether a services firm qualifies",
  // The documents are on the agency's portal behind a vendor login (rfp-portals.mjs, or a
  // sign-in page met at the posting). checkReason() names the portal.
  portal: "the documents need a login on the agency's portal",
};
// Why the documents couldn't be got from the agency posting either, by the posting
// attempt's outcome (posting-documents.mjs). Shown after "couldn't get or read the RFP
// documents" in brackets.
const POSTING_NOTES = {
  'bot-check': 'the agency site has a bot check, so someone has to download them',
  'by-request': 'the agency sends them by email on request',
  'js-only': 'the agency site lists them only in a browser',
  'no-documents-listed': "the agency posting didn't list them",
  'posting-gone': 'the agency posting is gone',
  'posting-unavailable': "the agency site didn't answer",
  'rate-limited': "the agency site didn't answer",
  'robots-disallowed': 'the agency site asks automated tools not to read it',
  'not-a-posting': 'the posting link is a public notice, not the RFP',
};
const TIER_ORDER = { strong: 0, worth: 1, check: 2, screened: 3 };
const TIER_DECISIONS = { strong: 'Strong pursue', worth: 'Worth a look', check: "Couldn't check yet", screened: 'Screened out' };

const clean = value => String(value ?? '').replace(/\s+/g, ' ').trim();
const finite = value => (Number.isFinite(value) ? value : null);
const plural = (count, one, many) => (count === 1 ? one : many);

// Jake's "Why it fits us" named the closest projects, the stack match and any scoring
// advantage. From the scorer: the case-study reasoning without its caveats ("…but senior
// features are not a clone"), and the tech reasoning only when the stack match is strong.
const FIT_CAVEAT = /\b(?:but|however|although|though|not an?|isn't|is not|no direct|weaker|limited)\b/i;
const STRONG_TECH = new Set(['proven', 'mostlyKnown', 'agnostic']);
function fitOf(reason) {
  const sentences = clean(reason).match(/[^.!?]+[.!?]+(?=\s|$)|[^.!?]+$/g) || [];
  const kept = sentences.map(sentence => sentence.trim()).filter(sentence => !FIT_CAVEAT.test(sentence)).slice(0, 2);
  return (kept.length ? kept.map(sentence => firstSentence(sentence, 220)).join(' ') : firstSentence(reason, 220)) || null;
}
function stackOf(tech) {
  return STRONG_TECH.has(tech?.band) ? firstSentence(tech.reason, 220) || null : null;
}

// A period after a short abbreviation doesn't end the sentence: HigherGov summaries say
// "(RFP No. 26-1)", which cut the Port of Oakland's "what they want" at "(RFP No.".
const SENTENCE_END = /^.*?(?<!\b(?:No|Nos|Inc|Co|Corp|Dept|St|Mr|Ms|Dr|vs|approx))[.!?](?=\s|$)/;
export function firstSentence(text, max = 260) {
  const value = clean(text);
  if (!value) return '';
  const sentence = (value.match(SENTENCE_END) || [value])[0];
  if (sentence.length <= max) return sentence;
  return `${sentence.slice(0, max).replace(/\s+\S*$/, '')}…`;
}

function publicUrl(value) {
  const url = clean(value);
  return /^https?:\/\//i.test(url) ? url : '';
}

function money(amount, withSign = true) {
  const text = amount >= 1e6 ? `${+(amount / 1e6).toFixed(1)}M` : amount >= 1e3 ? `${Math.round(amount / 1e3)}k` : `${amount}`;
  return `${withSign ? '$' : ''}${text}`;
}

function budgetOf(value = {}) {
  const status = value?.status || 'unstated';
  const low = finite(value?.low ?? (status === 'stated' ? value?.estimate : null));
  const high = finite(value?.high ?? (status === 'stated' ? value?.estimate : null));
  if (status === 'conflicting') return { low: null, high: null, text: 'unclear (the sources disagree)' };
  if (low === null && high === null) return { low: null, high: null, text: 'not listed' };
  const amount = status === 'ceiling' ? `up to ${money(high)}`
    : low !== null && high !== null && low !== high ? `${money(low)}–${money(high, false)}`
      : low !== null && high === null ? `${money(low)}+` : money(high ?? low);
  return status === 'listing'
    ? { low, high, text: `about ${amount} (HigherGov's guess)` }
    : { low, high, text: `${amount} (from the RFP)` };
}

function formatDay(iso, timeZone) {
  return new Intl.DateTimeFormat('en-US', { month: 'short', day: 'numeric', timeZone }).format(new Date(iso));
}

function formatTime(iso, timeZone) {
  return new Intl.DateTimeFormat('en-US', { hour: 'numeric', minute: '2-digit', timeZone }).format(new Date(iso))
    .replace(':00', '').replace(/\s?([AP])M$/, (_, half) => `${half.toLowerCase()}m`);
}

// Pacific time for the team, from the cutoff the deadline module verified.
function deadlineOf(timeline = {}) {
  const date = timeline?.due || null;
  if (!date) return { date: null, confirmed: false, days: null, text: 'no deadline found' };
  const confirmed = timeline.status === 'verified';
  const days = finite(timeline.days);
  if (!confirmed) return { date, confirmed, days, text: `the listing says ${formatDay(`${date}T12:00:00Z`, 'UTC')}` };
  const cutoff = deadlineTimestamp(date, timeline.time, timeline.timeZone);
  const when = cutoff ? `${formatDay(cutoff, PACIFIC)} at ${formatTime(cutoff, PACIFIC)} PT` : formatDay(`${date}T12:00:00Z`, 'UTC');
  const left = days === null ? '' : days === 0 ? ' (today)' : ` (${days} ${plural(days, 'day', 'days')})`;
  return { date, confirmed, days, text: `${when}${left}` };
}

// The questions deadline the scorer cited, as the RFP wrote it. Never a gate or points.
function questionsOf(final) {
  const questions = final?.judgments?.questions;
  if (!questions || !Array.isArray(questions.evidence) || !questions.evidence.length) return null;
  const parsed = parseDeadlineDate(questions.due);
  if (parsed.status !== 'valid') return null;
  // As written, minus brackets: "2PM (EST)" would read "2PM (EST) (7 days)".
  const time = clean(String(questions.time ?? '').replace(/[()]/g, ' '));
  const at = time && time.length <= 30 && /\d|\bnoon\b|\bmidnight\b/i.test(time) ? ` at ${time}` : '';
  const today = final?.timeline?.assessmentDate;
  const days = today ? Math.round((Date.parse(`${parsed.date}T00:00:00Z`) - Date.parse(`${today}T00:00:00Z`)) / 86400000) : null;
  const left = !Number.isFinite(days) ? '' : days < 0 ? ' (passed)' : days === 0 ? ' (today)' : ` (${days} ${plural(days, 'day', 'days')})`;
  return { date: parsed.date, text: `${formatDay(`${parsed.date}T12:00:00Z`, 'UTC')}${at}${left}` };
}

// One code-built line, so the dates are never reworded: questions, then proposals. A
// deadline only the listing gives is labeled, as everywhere else.
function keyDates(entry) {
  const parts = entry.questionsDue?.text ? [`questions due ${entry.questionsDue.text}`] : [];
  const deadline = entry.deadline || {};
  if (deadline.confirmed) parts.push(`proposals due ${deadline.text}`);
  else if (deadline.date) {
    const left = Number.isFinite(deadline.days) ? ` (${deadline.days} ${plural(deadline.days, 'day', 'days')})` : '';
    parts.push(`proposals due ${formatDay(`${deadline.date}T12:00:00Z`, 'UTC')}${left} per the listing, to confirm`);
  }
  return parts.length ? parts.join('; ') : null;
}

// One "## " section of a candidate file, without its heading line.
function sectionText(body, heading) {
  const section = String(body || '').split(/^## /m).find(part => part.startsWith(heading));
  return section ? clean(section.slice(section.indexOf('\n') + 1)) : '';
}

// HigherGov's own summary, without its "Background" heading; its description when there is
// no summary. Until October 14 an empty summary returned the next heading, "## Opportunity
// description (verbatim from HigherGov)", as what the buyer wants (29 of 185 that week).
export function needOf(candidate = {}) {
  const text = clean(sectionText(candidate.body, 'HigherGov AI summary') || sectionText(candidate.body, 'Opportunity description')
    || candidate.frontmatter?.ai_summary || candidate.frontmatter?.description_text)
    .replace(/^(background|summary|overview|purpose)\b[\s:.\-–]*/i, '');
  return firstSentence(text, 200);
}

// The scorer sometimes opens a reason with rubric shorthand ("FAIL —", "Eligibility needs
// verification:") or names the gate ("Gate 6:"); the team sees only the plain sentence.
const RUBRIC_PREFIX = /^(?:(?:fail|pass|unknown)\s*[—–:-]\s*|(?:eligibility|deadline) needs (?:verification|review):\s*)/i;
const GATE_MENTION = /\s*\(?\bgates?\s*\d[a-z]?\)?\s*[:—–-]?\s*/gi;
// When a subrule changes a gate, the policy replaces the model's reason with a stock line
// ("Gate 2 is unresolved or not met under its documented subrule…"), which tells the team
// nothing. These plain sentences stand in for it.
const STOCK_GATE_REASON = /under its documented subrule/i;
const GATE_PLAIN = {
  gate2: 'It may be buying an existing product rather than custom work.',
  gate3: 'Part of it may be hardware or equipment.',
  gate4: "How to submit isn't confirmed yet.",
  gate5: 'The budget may be under our $100k minimum.',
  gate6: 'We may not meet one of its eligibility requirements.',
};

// The sentence of a gate reason that says what's still missing. Reasons often open with
// what checks out ("Relevant AI delivery is supported, …") and only then say what isn't.
const OPEN_ISSUE = /\b(?:unverified|unconfirmed|unspecified|pending|not (?:yet )?(?:verified|established|confirmed|met|supplied|provided)|missing|unclear|unknown|lacks?|no (?:named|current)|names no|shortfall)\b/i;
const NEEDS = /\b(?:needs?|needed|requires?|required|only)\b/i;
// "ITS81 Category 3 membership is mandatory, but no current company record establishes it":
// the first half names the requirement, not a strength, and the second half points back to
// it. Trimming to the second half sent "No current company record establishes it." as the
// MA Student Portal's top blocker in the November 13 re-score; in four weeks of audits, 19 of
// 251 trimmed gate reasons lost their subject this way, almost all on Gate 6.
const REQUIREMENT = /\b(?:mandatory|required|requires?|must|should|obligat\w*)\b/i;
const POINTS_BACK = /\b(?:it|its|they|them|their|this|these|those|such)\b/i;

function openIssue(reason, max = BLOCKER_CHARS) {
  const text = clean(reason).replace(RUBRIC_PREFIX, '');
  const sentences = text.match(/[^.!?]+[.!?]+(?=\s|$)|[^.!?]+$/g) || [text];
  // The model sometimes labels the open part itself ("Blocker: six references are required…").
  const labelled = sentences.find(sentence => /^\s*blocker:/i.test(sentence))?.replace(/^\s*blocker:\s*/i, '');
  let pick = labelled || sentences.find(sentence => OPEN_ISSUE.test(sentence)) || sentences.find(sentence => NEEDS.test(sentence)) || sentences[0];
  // "Delivery is documented, but certifications are unspecified": keep only the open part,
  // unless the first half is the requirement itself or the open part points back to it.
  const turn = pick.match(/^(.*?)[,;]\s*(?:but|however|yet),?\s+(.+)$/i);
  if (turn && !OPEN_ISSUE.test(turn[1]) && (OPEN_ISSUE.test(turn[2]) || NEEDS.test(turn[2]))
    && !REQUIREMENT.test(turn[1]) && !POINTS_BACK.test(turn[2])) pick = turn[2];
  return plainReason(pick, max);
}

function plainReason(reason, max = 260) {
  return firstSentence(clean(reason).replace(RUBRIC_PREFIX, '').replace(GATE_MENTION, ' ').trim().replace(/^(?:however|but|also|still)\b,?\s*/i, '')
    .replace(/^\w/, letter => letter.toUpperCase()), max);
}

function gateReason(result, key) {
  const reason = result?.gateReasons?.find(item => item.gate === `Gate ${key.slice(4)}`)?.reason;
  if (reason && STOCK_GATE_REASON.test(reason)) return GATE_PLAIN[key] || '';
  if (reason) return plainReason(reason);
  if (key === 'gate1') return firstSentence(result?.timeline?.note);
  if (key === 'gate5') return firstSentence(result?.value?.reason);
  return '';
}

function failedGate(result) {
  const key = GATE_KEYS.find(name => result?.gate?.[name] === false);
  return key ? { key, detail: gateReason(result, key) } : null;
}

function openGates(final) {
  if (!final?.gate) return [];
  const conditional = final.recommendation === 'Conditional — Ask the Agency';
  return QUESTION_GATES.filter(key => final.gate[key] === null && !(conditional && key === 'gate2') && gateReason(final, key)).slice(0, 2);
}

function openQuestions(final) {
  return openGates(final).map(key => gateReason(final, key));
}

// The RFP text a judgment cited, shortened, so ISA can name the actual portal or
// certification in a blocker instead of a generic line.
// The cited text the writer uses to be specific. `prefer` picks the excerpt that says the
// relevant thing; for submission, the one naming the portal (SW Wisconsin's first excerpt
// was the notice header, and "DemandStar" was in the second).
const SUBMISSION_WORDS = /\b(?:submi\w*|portal|regist\w*|upload|electronic)\b|\.com\b/i;
// Submission portals agencies name; Jake named them ("only through BidNet"). Longer names first.
const PORTALS = ['DemandStar', 'BidNet Direct', 'BidNet', 'Public Purchase', 'Beacon Bid', 'OpenGov', 'Bonfire', 'PlanetBids', 'BidSync', 'Jaggaer', 'Empire State Purchasing Group'];
function portalIn(evidence) {
  const text = (Array.isArray(evidence) ? evidence : []).map(item => clean(item?.quote)).join(' ');
  return PORTALS.find(name => new RegExp(`\\b${name.replace(/ /g, '\\s*')}\\b`, 'i').test(text)) || '';
}

function quoteOf(evidence, prefer) {
  const quotes = (Array.isArray(evidence) ? evidence : []).map(item => clean(item?.quote)).filter(Boolean);
  const quote = (prefer && quotes.find(text => prefer.test(text))) || quotes[0] || '';
  return quote.length <= 240 ? quote : `${quote.slice(0, 239).replace(/\s+\S*$/, '')}…`;
}

// What the buyer uses today and wants (Jake's "current solution & hopeful objective").
// A current solution is stated only when the scorer cited the text that names it; a null
// one means the documents were read and name nothing, so Jake's "silent" line applies.
function buyerOf(final) {
  const buyer = final?.judgments?.buyer;
  if (!buyer || typeof buyer !== 'object') return null;
  const cited = Array.isArray(buyer.evidence) && buyer.evidence.length > 0;
  return {
    currentSolution: cited ? firstSentence(buyer.currentSolution, 200) || null : null,
    silent: buyer.currentSolution === null,
    objective: firstSentence(buyer.objective, 200) || null,
    // How the evaluation favors us, which Jake added to "why it fits us" when it applied.
    advantage: cited ? firstSentence(buyer.advantage, 200) || null : null,
  };
}

// Jake's "Blockers": what could stop us winning, worst first, one line each. Open gates
// (eligibility first), then submission, a vendor-shaped RFP, and a compliance regime we
// haven't worked in. Each keeps the RFP text behind it for ISA's wording.
function blockersOf(final) {
  const judgment = final?.judgments || {};
  const open = openGates(final);
  // The scope was read but part of it wasn't (a requirements matrix, an appendix). It goes
  // first, since every other judgment rests on the scope, and is never cut by the limit.
  const missingScope = Array.isArray(final?.missing_scope) ? final.missing_scope.map(clean).filter(Boolean) : [];
  const scopeLine = missingScope.length ? [{
    text: firstSentence(`Part of the scope wasn't read (${missingScope.join('; ')}), so confirm it before bidding.`, BLOCKER_CHARS),
    // By name, and only entries with no document behind them: missing_scope holds the policy's
    // decision (definesScope), which can differ from the model's own scope flag, and a supplied
    // entry of the same name must not lend its quote to the missing one.
    quote: quoteOf((judgment.requiredDocuments || []).filter(item => missingScope.includes(clean(item?.name)) && !(item.documentIds || []).length)
      .flatMap(item => item.evidence || [])),
  }] : [];
  const lines = open.map(key => {
    const reason = final.gateReasons?.find(item => item.gate === `Gate ${key.slice(4)}`)?.reason;
    const text = !reason ? gateReason(final, key) : STOCK_GATE_REASON.test(reason) ? GATE_PLAIN[key] || '' : openIssue(reason);
    return { text: firstSentence(text, BLOCKER_CHARS), quote: quoteOf(judgment.gates?.[key]?.evidence, key === 'gate4' ? SUBMISSION_WORDS : null) };
  });
  // An open Gate 4 is already the submission blocker.
  const submission = open.includes('gate4') ? null : judgment.subrules?.submission;
  if (submission?.status === 'unknown') lines.push({ text: "How to submit isn't confirmed yet.", quote: quoteOf(submission.evidence, SUBMISSION_WORDS) });
  else if (submission?.basis === 'feasible-registration') {
    const portal = portalIn(submission.evidence);
    lines.push({ text: `Submitting needs a registration on ${portal || "the agency's portal"}.`, quote: quoteOf(submission.evidence, SUBMISSION_WORDS) });
  }
  if (['Leaning wired', 'Wired'].includes(judgment.competitive?.verdict)) {
    lines.push({ text: 'It looks written with a particular vendor in mind.', quote: quoteOf(judgment.competitive.tells) });
  }
  const compliance = judgment.categories?.compliance;
  if (compliance?.band === 'unfamiliar' && compliance.reason) lines.push({ text: plainReason(compliance.reason, BLOCKER_CHARS), quote: quoteOf(compliance.evidence) });
  return [...scopeLine, ...lines.filter(line => line.text)].slice(0, MAX_BLOCKERS);
}

// The agency's own RFP number from HigherGov (`source_id`), as Jake showed it ("RFP No. 561").
function rfpNumber(frontmatter = {}) {
  const value = clean(frontmatter.rfp_number);
  if (!value || /^(?:unknown|null|none|n\/?a)$/i.test(value)) return '';
  return /[a-z]/i.test(value) ? value : `RFP No. ${value}`;
}

function rankOf(final, preliminary) {
  if (Number.isFinite(final?.total)) return { score: final.total, from: 'final' };
  if (Number.isFinite(final?.potential_total)) return { score: final.potential_total, from: 'potential' };
  if (Number.isFinite(preliminary?.total)) return { score: preliminary.total, from: 'preliminary' };
  return { score: null, from: null };
}

// True when the posting attempt says the documents sit behind a vendor login: a portal
// listed as needing an account that wasn't (or couldn't be) read, or a sign-in page met at
// the posting.
function needsLogin(posting) {
  if (!posting) return false;
  if (posting.outcome === 'login-required') return true;
  return loginPortal(posting) && ['skipped-known-portal', 'not-attempted'].includes(posting.outcome);
}

function placement({ preliminary, final, documentStatus, posting = null }) {
  const prelim = preliminary?.preview || {};
  const screened = (key, detail = '') => ({ tier: 'screened', reason: key, detail });
  const check = key => ({ tier: 'check', reason: key, detail: '' });
  // Missing documents: a login portal gets its own group in the report.
  const missing = () => (needsLogin(posting) ? { tier: 'check', reason: 'portal', detail: posting.portal || '' } : check('documents'));
  if (preliminary?.status === 'insufficient-metadata') return screened('thin');
  const result = final || prelim;
  // A gate the code decided (deadline, value) stays a No-bid even if the AI call failed.
  const failed = failedGate(result);
  if (failed) return screened(failed.key, failed.detail);
  if (result.recommendation === 'Not an open bid') return screened('notOpen');
  if (result.recommendation === 'Watch item') return screened('watch');
  if (result.scoring_error) return check('unscored');
  if (!final) {
    if (prelim.recommendation === 'Conditional — Ask the Agency') return check('agency');
    if (prelim.recommendation === 'Deadline needs review') return check('noDeadline');
    if (!Number.isFinite(prelim.total)) return check('unscored');
    if (prelim.total < MIN_PICK_SCORE) return screened('weak');
    return documentStatus === 'fetch-disabled' ? check('disabled') : missing();
  }
  if (final.recommendation === 'Needs documents') return missing();
  // A product buy is never a pick (Jake's Gates 2 and 2a). When the documents show one, the
  // scorer takes the ask-the-agency route, and that question is the next step. October 14:
  // Raleigh's fire records system, an existing-product install, showed as Worth a look at 71
  // because a "Needs review" with a could-reach score counted as a pick.
  if (final.conditional || final.judgments?.conditional) return check('agency');
  // Never a pick until someone confirms the date (deadline spec).
  if (final.recommendation === 'Deadline needs review') return check('noDeadline');
  if (final.recommendation === 'Strong Pursue') return { tier: 'strong', reason: null, detail: '' };
  // A pick needs a score read from the documents; a listing score never makes one.
  const score = finite(final.total) ?? finite(final.potential_total);
  if (score === null) return check('unscored');
  return score >= MIN_PICK_SCORE ? { tier: 'worth', reason: null, detail: '' } : screened('weak');
}

/**
 * One results-file entry per RFP. `preliminary` is the weekly job's preliminary result
 * ({ status, preview }); `final` is the full-text result when documents were scored.
 */
export function reportEntry({ candidate, preliminary, final = null, documentStatus = 'metadata-only', hubspotDeal = '', documentsLink = '', posting = null, linked = null }) {
  const frontmatter = candidate?.frontmatter || {};
  const prelim = preliminary?.preview || {};
  const result = final || prelim;
  const place = placement({ preliminary, final, documentStatus, posting });
  const rank = rankOf(final, prelim);
  const questions = place.tier === 'worth' || place.tier === 'strong' ? openQuestions(final) : [];
  const budget = budgetOf(result.value);
  const listing = publicUrl(candidate?.sourceUrl || frontmatter.source_url);
  const postingLink = publicUrl(candidate?.portalUrl || frontmatter.solicitation_url);
  // The question to send the agency, and the day its question window closes.
  const asked = place.reason === 'agency' ? final?.conditional || final?.judgments?.conditional || prelim.conditional || prelim.judgments?.conditional : null;
  const conditional = asked ? firstSentence(asked.question) : '';
  const askBy = asked && parseDeadlineDate(asked.qaDueDate).status === 'valid' ? parseDeadlineDate(asked.qaDueDate).date : null;
  const flags = result.flags || [];
  return {
    slug: candidate?.slug || '',
    title: clean(candidate?.title || frontmatter.title || candidate?.slug),
    number: rfpNumber(frontmatter),
    agency: clean(candidate?.issuer || frontmatter.agency_name),
    state: /^[A-Z]{2}$/.test(clean(frontmatter.pop_state)) ? clean(frontmatter.pop_state) : '',
    links: { highergov: listing, posting: postingLink !== listing ? postingLink : '', documents: publicUrl(documentsLink) },
    // The RFP-pipeline deal this RFP already matches in HubSpot, shown on the pick.
    hubspotDeal: clean(hubspotDeal) || null,
    tier: place.tier,
    reason: place.reason,
    reasonDetail: place.detail,
    recommendation: result.recommendation || null,
    scoredFrom: final ? 'documents' : 'listing',
    score: finite(result.total),
    rankScore: rank.score,
    rankFrom: rank.from,
    scoreIfYes: questions.length ? finite(final?.potential_total) : null,
    need: needOf(candidate),
    fit: fitOf(result.judgments?.categories?.caseStudy?.reason),
    stack: stackOf(result.judgments?.categories?.tech),
    buyer: buyerOf(final),
    blockers: place.tier === 'strong' || place.tier === 'worth' ? blockersOf(final) : [],
    questions,
    agencyQuestion: conditional || null,
    agencyQuestionBy: conditional ? askBy : null,
    // Which of Jake's gates sent it to the agency: '2' (a product buy) or '2a' (product-vendor
    // proof asked of the bidder). Models write the rule as a number too, as the scorer accepts.
    agencyRule: asked && ['2', '2a'].includes(String(asked.rule ?? '')) ? String(asked.rule) : null,
    // The agency posting's site and what the attempt to read it found, when one was made.
    portal: posting ? { name: posting.portal || null, access: posting.access || null, outcome: posting.outcome } : null,
    documentsNote: place.reason === 'documents' ? postingNote(posting) : null,
    // A requirements file the RFP links to that the linked-file step tried and couldn't get.
    linkedNote: final ? linkedNote(linked) : null,
    notes: flags.map(flag => firstSentence(flag.reason)).filter(Boolean).slice(0, 2),
    sensitive: firstSentence(flags.find(flag => flag.type === 'sensitive-industry')?.reason) || null,
    deadline: deadlineOf(result.timeline),
    questionsDue: questionsOf(final),
    budget,
    longShot: place.tier === 'worth' && (questions.length >= 2 || (budget.low !== null && budget.low < MINIMUM_DEAL)),
  };
}

// Outcomes that leave a linked requirements file unread with the step switched on: a failed
// download, or one never tried this run (robots.txt, the run's budget). 'not-attempted' (the
// flag is off) and 'duplicate' (already in the set) are not misses.
const LINKED_MISSES = new Set(['login-required', 'failed', 'too-large', 'unsupported', 'robots-disallowed', 'budget-exhausted']);

// A linked file's name as people read it: underscores as spaces, no extension.
const linkedFileLabel = name => String(name || '').replace(/\.[a-z0-9]{2,5}$/i, '').replace(/_+/g, ' ').replace(/\s+/g, ' ').trim();

/** "The RFP links X that wasn't downloaded; …", or null when nothing was missed. */
export function linkedNote(linked) {
  const missed = (linked?.files || []).filter(file => LINKED_MISSES.has(file.outcome)).map(file => linkedFileLabel(file.name)).filter(Boolean);
  if (!missed.length) return null;
  const names = missed.length === 1 ? `a requirements file (${missed[0]})` : `requirements files (${missed.join('; ')})`;
  return `The RFP links ${names} that ${missed.length === 1 ? "wasn't" : "weren't"} downloaded; get ${missed.length === 1 ? 'it' : 'them'} from the agency posting.`;
}

function postingNote(posting) {
  if (!posting) return null;
  if (posting.outcome === 'skipped-known-portal' && !loginPortal(posting)) {
    const text = PORTAL_ACCESS_TEXT[posting.access];
    return text ? `they ${text(posting.portal)}` : null;
  }
  return POSTING_NOTES[posting.outcome] || null;
}

/** Why an RFP is in "Couldn't check yet", in plain words; a login names its portal. */
export function checkReason(entry) {
  if (entry.reason === 'portal') {
    const { name, access } = entry.portal || {};
    if (PORTAL_ACCESS_TEXT[access] && loginPortal({ access })) return `the documents ${PORTAL_ACCESS_TEXT[access](name)}`;
    return name ? `the documents need a login on ${name} to download` : CHECK_REASONS.portal;
  }
  if (entry.reason === 'documents' && entry.documentsNote) return `${CHECK_REASONS.documents} (${entry.documentsNote})`;
  if (entry.reason === 'agency' && entry.agencyRule === '2a') return CHECK_REASONS.agencyVendor;
  return CHECK_REASONS[entry.reason];
}

/**
 * Any entry in plain words, for readers outside the weekly report (the audit workbook,
 * later ISA's chat): the decision and why. A pick's why is its biggest blockers; a
 * screened-out RFP's is the scorer's reason, else the group heading.
 */
export function plainOutcome(entry) {
  const sentence = text => {
    const value = clean(text);
    return value ? `${value[0].toUpperCase()}${value.slice(1)}${/[.!?…]$/.test(value) ? '' : '.'}` : '';
  };
  const picked = entry.tier === 'strong' || entry.tier === 'worth';
  const why = picked ? (entry.blockers || []).slice(0, 2).map(item => sentence(item.text)).join(' ') || 'No blockers found.'
    : entry.tier === 'check' ? `${sentence(checkReason(entry))}${askLine(entry)}`
      : sentence(entry.reasonDetail) || sentence(REASONS[entry.reason]?.heading);
  // An RFP waiting on the agency, or on someone signing in to its portal, has a different
  // next step from one we couldn't read.
  const decision = entry.reason === 'agency' ? 'Ask the agency first'
    : entry.reason === 'portal' ? 'Needs a portal login' : TIER_DECISIONS[entry.tier] || entry.tier;
  return { decision, why };
}

/** The results file: every entry, sorted by tier and then rank score, plus the week's counts. */
export function buildResults({ runDate, week, entries, intake = {} }) {
  const sorted = [...entries].sort((a, b) => TIER_ORDER[a.tier] - TIER_ORDER[b.tier]
    || (b.rankScore ?? -1) - (a.rankScore ?? -1) || a.title.localeCompare(b.title));
  const counts = Object.fromEntries(Object.keys(TIER_ORDER).map(tier => [tier, entries.filter(entry => entry.tier === tier).length]));
  return { runDate, week, total: entries.length, counts,
    intake: { fetched: intake.fetched ?? null, passed: intake.pass ?? null, days: intake.daysFetched?.length ?? null,
      // HigherGov days the intake gave up on; next week's run fetches them again.
      skippedDays: (intake.skippedDays || []).map(skip => skip.day) }, entries: sorted };
}

// The plain short name people would use, for the code-built email and Telegram text.
function shortName(title) {
  const name = clean(title).replace(/^(?:rfp|rfq|request for (?:proposals?|qualifications?))\b[\s#:\-–—\d]*/i, '') || clean(title);
  return name.length <= 60 ? name : `${name.slice(0, 59).replace(/\s+\S*$/, '')}…`;
}

function pickLink(entry) {
  if (entry.links.documents) return { label: 'Drive folder', url: entry.links.documents };
  if (entry.links.posting) return { label: 'agency posting', url: entry.links.posting };
  if (entry.links.highergov) return { label: 'HigherGov listing', url: entry.links.highergov };
  return null;
}

/** Everything the pursue email may say: the week's Strong Pursue RFPs, best first. */
export function pursueFacts(results) {
  const picks = results.entries.filter(entry => entry.tier === 'strong');
  return {
    // How many RFPs this email covers, and how many ISA looked at in total. The October 12
    // preview mixed these up ("9 RFPs are worth pursuing" for one pick), so the opening
    // line is checked against `count`.
    count: picks.length,
    lookedAt: results.total,
    picks: picks.map((entry, index) => ({
      number: index + 1,
      title: entry.title,
      rfpNumber: entry.number || '',
      agency: entry.agency,
      // A Strong Pursue always has a total; the preview's --include-worth picks use their potential.
      score: entry.score ?? entry.rankScore,
      link: pickLink(entry),
      currentSolution: entry.buyer?.currentSolution ?? null,
      silent: Boolean(entry.buyer?.silent && !entry.buyer?.currentSolution),
      objective: entry.buyer?.objective || entry.need || null,
      dates: keyDates(entry),
      fit: entry.fit,
      stack: entry.stack || null,
      advantage: entry.buyer?.advantage || null,
      // Results files written before ISA-6 have no blockers or sensitive flag.
      blockers: entry.blockers || [],
      sensitive: entry.sensitive || null,
      hubspotDeal: entry.hubspotDeal || null,
    })),
  };
}

const NUMBER_WORDS = { one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10,
  eleven: 11, twelve: 12, fifteen: 15, twenty: 20, thirty: 30 };
const numbersIn = text => new Set((String(text).match(/\d+(?:\.\d+)?/g) || []).map(Number));
const linksIn = text => [...String(text).matchAll(/https?:\/\/[^\s)\]>]+/g)].map(match => match[0]);
const sentenceCount = text => (clean(text).match(/[.!?](?=\s+[A-Z"“]|\s*$)/g) || []).length || 1;
const FORBIDDEN = [
  [/\/(?:home|tmp|Users|var)\//, 'a file path'],
  [/\bgates?\s*\d/i, 'a gate number'],
  [/\b[a-z][a-z-]*:e\d+\b/, 'an excerpt ID'],
  [/\b(?:metadata-only|full-text|failed-gate|preliminary-below-threshold|access-blocked|partial-documents|insufficient-metadata)\b/i, 'an internal code'],
  [/\p{Extended_Pictographic}/u, 'an emoji'],
  [/\b\d{4}-\d{2}-\d{2}\b/, 'a raw date'],
  [/\b(?:null|undefined|NaN)\b/, 'a missing value'],
];

// Numbers the facts contain, including ones spelled out there.
function allowedNumbers(facts) {
  const factsText = JSON.stringify(facts);
  const allowed = numbersIn(factsText);
  for (const [word, value] of Object.entries(NUMBER_WORDS)) if (new RegExp(`\\b${word}\\b`, 'i').test(factsText)) allowed.add(value);
  return allowed;
}

/** Checks ISA's sentences for the pursue email against the facts. Returns { ok, reason }. */
export function checkPursueSentences(sentences, facts) {
  const fail = reason => ({ ok: false, reason });
  if (!sentences || typeof sentences !== 'object' || !Array.isArray(sentences.rfps)) return fail('The sentences were not in the expected shape.');
  if (sentences.rfps.length !== facts.picks.length) return fail('The sentences did not cover each RFP exactly once.');
  const intro = clean(sentences.intro);
  if (!intro || sentenceCount(intro) > 1 || intro.length > 200) return fail('The opening line was missing or too long.');
  const introNumbers = numbersIn(intro);
  for (const [word, value] of Object.entries(NUMBER_WORDS)) if (new RegExp(`\\b${word}\\b`, 'i').test(intro)) introNumbers.add(value);
  if (!introNumbers.has(facts.count) || introNumbers.size > 1) return fail("The opening line didn't give the number of RFPs in the email.");
  const allowed = allowedNumbers(facts);
  facts.picks.forEach(pick => allowed.add(pick.number));
  const written = [intro];
  for (const [index, pick] of facts.picks.entries()) {
    const rfp = sentences.rfps[index] || {};
    const label = `RFP ${pick.number}`;
    if (rfp.number !== pick.number) return fail(`${label} was out of order.`);
    const [name, hook, situation, fit] = [rfp.name, rfp.hook, rfp.situation, rfp.fit].map(clean);
    const blockers = Array.isArray(rfp.blockers) ? rfp.blockers.map(clean).filter(Boolean) : null;
    if (!name || name.length > 60 || !hook || hook.length > 80) return fail(`${label}: the name or hook was missing or too long.`);
    if (!situation || sentenceCount(situation) > 2 || situation.length > 420) return fail(`${label}: the current solution and objective were missing or over 2 sentences.`);
    if (/silent on any incumbent/i.test(situation) !== pick.silent) return fail(`${label}: the "silent on any incumbent" line didn't match the facts.`);
    if (pick.fit || pick.stack || pick.advantage ? !fit || sentenceCount(fit) > 3 || fit.length > 480 : fit) return fail(`${label}: "why it fits us" was missing, too long, or not in the facts.`);
    if (!blockers || blockers.length !== pick.blockers.length) return fail(`${label}: the blockers didn't match the facts.`);
    if (blockers.some(line => sentenceCount(line) > 1 || line.length > BLOCKER_CHARS)) return fail(`${label}: a blocker was longer than one line.`);
    written.push(name, hook, situation, fit, ...blockers);
  }
  const text = written.join('\n');
  for (const [pattern, what] of FORBIDDEN) if (pattern.test(text)) return fail(`The sentences contained ${what}.`);
  if (linksIn(text).length || /[<>*`[\]]/.test(text)) return fail('The sentences contained a link, markup, or formatting.');
  const stray = [...numbersIn(text)].find(value => !allowed.has(value));
  if (stray !== undefined) return fail(`The sentences contained a number that is not in the facts (${stray}).`);
  return { ok: true, reason: null };
}

/** The code-built sentences: used when ISA's sentences fail a check or the writer fails. */
export function pursueSentencesFallback(facts) {
  const count = facts.picks.length;
  return {
    intro: `${count === 1 ? 'One RFP' : `${count} RFPs`} worth pursuing from this week's HigherGov search, scored on the full RFP documents.`,
    rfps: facts.picks.map(pick => ({
      number: pick.number,
      name: shortName(pick.title),
      hook: `scored ${pick.score}`,
      situation: [pick.currentSolution || (pick.silent ? SILENT_LINE : ''), pick.objective].filter(Boolean).join(' '),
      fit: [pick.fit, pick.stack, pick.advantage].filter(Boolean).join(' '),
      blockers: pick.blockers.map(blocker => blocker.text),
    })),
  };
}

const escapeHtml = text => String(text ?? '').replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
  .replaceAll('"', '&quot;').replaceAll("'", '&#39;');

/**
 * Jake's pursue email from the facts and the sentences. Code supplies the subject, titles,
 * links, numbering and sign-off, so those cannot be wrong. Returns { subject, text, html }.
 */
export function renderPursueEmail(facts, sentences) {
  const count = facts.picks.length;
  // Jake named the RFP, or the set. Three or more names, or two long official titles, make a
  // long subject, so those get a count instead.
  const countSubject = `${count} ${plural(count, 'RFP', 'RFPs')} this week — pursuing`;
  const named = `${sentences.rfps.map(rfp => clean(rfp.name)).join(' and ')} — pursuing`;
  const subject = count <= 2 && named.length <= 90 && !MAIL_SYNC_PURSUE_SUBJECT.test(named) ? named : countSubject;
  const blocks = facts.picks.map((pick, index) => {
    const words = sentences.rfps[index];
    // Jake's order: "City of Yonkers RFP No. 561 — <title> — <Drive folder>".
    const issuer = [pick.agency, pick.rfpNumber].filter(Boolean).join(' ');
    const source = `RFP Opportunity through HigherGov: ${issuer ? `${issuer} — ` : ''}${pick.title}`;
    return {
      heading: `${pick.number}. ${clean(words.name)} — ${clean(words.hook)}`,
      source, link: pick.link,
      hubspot: pick.hubspotDeal ? `Already in HubSpot as "${clean(pick.hubspotDeal)}".` : '',
      dates: pick.dates ? `Key dates: ${pick.dates}` : '',
      situation: `Current solution & hopeful objective: ${clean(words.situation)}`,
      fit: clean(words.fit) ? `Why it fits us: ${clean(words.fit)}` : '',
      blockers: words.blockers.map(clean).filter(Boolean),
      note: pick.sensitive ? `Note for Marianne: ${pick.sensitive} It still scored as a pursue, so flagging it for your call before we invest.` : '',
    };
  });
  const text = [
    clean(sentences.intro),
    ...blocks.flatMap(block => [
      block.heading,
      block.link ? `${block.source} — ${block.link.label}: ${block.link.url}` : block.source,
      block.hubspot,
      block.dates,
      block.situation,
      block.fit,
      block.blockers.length ? ['Blockers:', ...block.blockers.map(line => `- ${line}`)].join('\n') : 'Blockers: None identified.',
      block.note,
    ].filter(Boolean)),
    'Cheers,\nISA',
  ].join('\n\n');
  const p = content => `<p style="margin:0 0 12px;">${content}</p>`;
  const html = `<div style="font-family:Arial,Helvetica,sans-serif;font-size:14px;line-height:1.5;">
${p(escapeHtml(clean(sentences.intro)))}
${blocks.map(block => [
    p(escapeHtml(block.heading)),
    p(`${escapeHtml(block.source)}${block.link ? ` — <a href="${escapeHtml(block.link.url)}">${escapeHtml(block.link.label)}</a>` : ''}`),
    block.hubspot ? p(escapeHtml(block.hubspot)) : '',
    block.dates ? p(escapeHtml(block.dates)) : '',
    p(escapeHtml(block.situation)),
    block.fit ? p(escapeHtml(block.fit)) : '',
    block.blockers.length
      ? `${p('Blockers:')}\n<ul style="margin:0 0 12px;padding-left:20px;">${block.blockers.map(line => `<li>${escapeHtml(line)}</li>`).join('')}</ul>`
      : p('Blockers: None identified.'),
    block.note ? p(escapeHtml(block.note)) : '',
  ].filter(Boolean).join('\n')).join('\n')}
${p('Cheers,<br>ISA')}
</div>
`;
  return { subject, text, html };
}

/**
 * Asks ISA's model for words, checks them, and falls back to the code-built version.
 * `complete` is ISA's tools-free OpenClaw completion: ({ systemPrompt, prompt, signal }) =>
 * { text }. `read(draft)` returns { ok, reason, value }. Errors are summarized, never
 * copied, because provider errors can contain URLs or credentials.
 */
async function writeChecked({ complete, systemPrompt, facts, read, fallback, timeoutMs }) {
  const fall = reason => ({ value: fallback(), source: 'fallback', reason });
  if (typeof complete !== 'function') return fall('No writer was available.');
  const controller = new AbortController();
  let timer;
  try {
    const timedOut = new Promise((_, reject) => {
      timer = setTimeout(() => { controller.abort(); reject(new Error('timeout')); }, timeoutMs);
    });
    const result = await Promise.race([
      complete({ systemPrompt, prompt: JSON.stringify(facts, null, 2), signal: controller.signal }),
      timedOut,
    ]);
    const checked = read(String(typeof result === 'string' ? result : result?.text || '').trim());
    return checked.ok ? { value: checked.value, source: 'isa', reason: null } : fall(checked.reason);
  } catch (error) {
    return fall(error?.message === 'timeout' ? 'The writer timed out.' : 'The writer call failed.');
  } finally {
    clearTimeout(timer);
  }
}

function pursueWriterPrompt(vibe) {
  return [
    "You are ISA, Seamgen's AI sales assistant. You write the sentences of this week's pursue email to Marianne and the sales team, in the format Jake used. Code adds the RFP titles, links, numbering and sign-off.",
    `Your voice: ${vibe}. Write the way a sharp colleague writes to leadership: plain words, short sentences, confident and specific. Say "we" and "us" for Seamgen. No hype, no filler, no emoji.`,
    'Use only the facts you are given. Never add claims about Seamgen or the buyer, and copy every number exactly.',
    'Reply with one JSON object only: {"intro": string, "rfps": [{"number": number, "name": string, "hook": string, "situation": string, "fit": string, "blockers": [string]}]}, one entry per pick, in the given order and numbering.',
    "intro: one line saying how many RFPs this email covers (count, not lookedAt) are worth pursuing, from this week's HigherGov search, scored on the full RFP documents. Use no other number in it.",
    'name: the plain short name people would use, with the place (for example "Yonkers senior services app"), under 60 characters. hook: a few words on why it stands out for us, under 80 characters (for example "strongest fit of the three", "custom AI, scored on past AI work").',
    `situation: at most 2 sentences. First what they use today (currentSolution), then what they want built and why (objective). When currentSolution is null and silent is true, the first sentence must be exactly: "${SILENT_LINE}" When silent is false, never call the RFP silent.`,
    'fit: up to 3 short sentences, as Jake wrote it: the past project(s) named in fit and what they show, then the tech match from stack when given, then advantage when given (for example "Cost is only 5 of 100 evaluation points."). Everyday words, and only what those facts say. An empty string when fit, stack and advantage are all null.',
    `blockers: each given blocker as one plain line under ${BLOCKER_CHARS} characters, in the same order and the same number of lines; [] when there are none. Lead with what is missing or required, never with what already checks out. Use its quote to be specific, naming the actual portal, certification or requirement (for example "Submission only through BidNet, where we aren't registered."), but never add anything the quote and text do not say.`,
    'No links, Markdown, raw dates such as 2026-10-16, or rubric words such as "gate". Never mention a missing link or missing information. Leave deadlines out; code adds a key dates line.',
  ].join('\n');
}

/** ISA's sentences for the pursue email, or the code-built ones. Returns { sentences, source, reason }. */
export async function writePursueEmail(facts, complete, { vibe = DEFAULT_VIBE, timeoutMs = 120000 } = {}) {
  const read = draft => {
    let sentences;
    try {
      sentences = JSON.parse(draft.replace(/^```(?:json)?\s*|\s*```$/g, ''));
    } catch {
      return { ok: false, reason: 'The sentences were not valid JSON.' };
    }
    return { ...checkPursueSentences(sentences, facts), value: sentences };
  };
  const written = await writeChecked({ complete, systemPrompt: pursueWriterPrompt(vibe), facts, read,
    fallback: () => pursueSentencesFallback(facts), timeoutMs });
  return { sentences: written.value, source: written.source, reason: written.reason };
}

// For a week with no Strong Pursue: the best document-scored RFP that didn't make it, and why.
function closestMiss(results) {
  const best = results.entries.filter(entry => entry.tier !== 'strong' && entry.rankFrom !== 'preliminary' && entry.rankScore !== null)
    .sort((a, b) => b.rankScore - a.rankScore)[0];
  if (!best) return null;
  const why = best.tier === 'check' ? checkReason(best)
    : best.tier === 'screened' ? `it ${REASONS[best.reason].one}`
      : best.agencyQuestion ? 'it needs an answer from the agency first'
        : best.questions.length ? plural(best.questions.length, 'it has an open question', 'it has open questions') : 'it scored under 75';
  return { name: shortName(best.title), score: best.rankScore, why };
}

// Scores move about 5 points between runs (Jessica's review, October 14), so an RFP at 70 or
// more that wasn't picked is one run away from it. The weekly message names up to three so
// someone can ask for a closer look. "Ask the agency first" RFPs need a question, not a look,
// and an RFP waiting on a portal login is named on its own line below.
const CLOSE_CALL_SCORE = 70;
function closeCalls(results, closest) {
  return results.entries
    .filter(entry => ['worth', 'check'].includes(entry.tier) && !['agency', 'portal'].includes(entry.reason) && Number.isFinite(entry.rankScore) && entry.rankScore >= CLOSE_CALL_SCORE)
    .sort((a, b) => b.rankScore - a.rankScore)
    .map(entry => ({ name: shortName(entry.title), score: entry.rankScore }))
    .filter(call => !(closest && call.name === closest.name))
    .slice(0, 3);
}

// Added by code after the message, so ISA's checked wording never has to carry it.
function closeCallsLine(facts) {
  if (!facts.closeCalls?.length) return '';
  return `Close calls this week: ${facts.closeCalls.map(call => `**${call.name}** (${call.score})`).join(', ')}. Reply here if you want a closer look at one.`;
}

// The offer to move the week's Strong Pursue RFPs to Phase 2 (Shortlisted), added by code
// right after the message so ISA's checked wording never has to carry it. Nothing moves until
// someone in the group replies; ISA's chat then runs rfp-stage.mjs and explains which skills go
// with that phase (the phase map in workspace/AGENTS.md). It never runs one unasked. People see
// phase names; the folders keep their tier names (2-intermediate-stage).
export const PHASE_2 = 'Phase 2: Shortlisted';
function moveOfferLine(facts) {
  const names = facts.picks.map(pick => `**${pick.name}**`);
  if (!names.length) return '';
  if (names.length === 1) return `Want me to move ${names[0]} to ${PHASE_2}? Reply here and I'll move it.`;
  const list = `${names.slice(0, -1).join(', ')}${names.length > 2 ? ',' : ''} or ${names.at(-1)}`;
  return `Want me to move any of these to ${PHASE_2}: ${list}? Reply here with the ones to move.`;
}

// RFPs scoring 50+ whose documents wait on someone signing in to the agency's portal: the
// highest three by name, and how many in all. Also added by code after the message.
function portalLogins(results) {
  const waiting = results.entries.filter(entry => entry.reason === 'portal').sort((a, b) => (b.rankScore ?? -1) - (a.rankScore ?? -1));
  return { count: waiting.length, named: waiting.slice(0, 3).map(entry => ({ name: shortName(entry.title), portal: entry.portal?.name || '' })) };
}

function portalLine(facts) {
  const { count = 0, named = [] } = facts.portalLogins || {};
  if (!count) return '';
  const names = named.map(item => `**${item.name}**${item.portal ? ` (${item.portal})` : ''}`).join(', ');
  const more = count > named.length ? `, and ${count - named.length} more` : '';
  return `${count} ${plural(count, 'RFP needs', 'RFPs need')} a portal login before ${plural(count, 'its', 'their')} documents can be read: ${names}${more}. They're in the report.`;
}

/**
 * Everything the Telegram summary may say. `email` is { status, sentences }: status is
 * 'sent', 'preview', 'failed' or 'none', and the names come from the email when it has them.
 */
export function telegramFacts(results, pursue, email = { status: 'none' }) {
  const facts = {
    total: results.total,
    email: email.status,
    picks: pursue.picks.map((pick, index) => ({
      number: pick.number,
      name: clean(email.sentences?.rfps?.[index]?.name) || shortName(pick.title),
      score: pick.score,
      blocker: pick.blockers[0]?.text || null,
      link: pick.link,
    })),
    closest: pursue.picks.length ? null : closestMiss(results),
  };
  return { ...facts, closeCalls: closeCalls(results, facts.closest), portalLogins: portalLogins(results) };
}

/** The code-built Telegram summary: the only version for failed and quiet weeks. */
export function renderTelegramFallback(facts) {
  const count = facts.picks.length;
  const linkOf = pick => (pick.link ? ` [${pick.link.label}](${pick.link.url})` : '');
  if (facts.email === 'none' || !count) {
    const closest = facts.closest ? `; the closest was **${facts.closest.name}** at ${facts.closest.score} (${facts.closest.why})` : '';
    return `No RFPs worth pursuing this week, so no email went out. I looked at ${facts.total}${closest}.`;
  }
  if (facts.email === 'failed') {
    return [
      `I couldn't send this week's pursue email, so here ${plural(count, 'is the RFP', `are the ${count} RFPs`)} it would have covered:`,
      ...facts.picks.map(pick => `${pick.number}. **${pick.name}** (${pick.score}).${linkOf(pick)}`),
      'Chris, the details are in the job log.',
    ].join('\n\n');
  }
  return [
    `Sent this week's pursue email: ${count} ${plural(count, 'RFP', 'RFPs')}.`,
    ...facts.picks.map(pick => `${pick.number}. **${pick.name}** (${pick.score}). ${pick.blocker ? `Biggest blocker: ${pick.blocker}` : 'No blockers stood out.'}${linkOf(pick)}`),
    `I looked at ${facts.total} RFPs this week.`,
  ].join('\n\n');
}

/** Compares ISA's Telegram summary with the facts. Returns { ok, reason }. */
export function checkTelegramDraft(draft, facts) {
  const text = String(draft || '').trim();
  const fail = reason => ({ ok: false, reason });
  if (!text) return fail('The draft was empty.');
  if (text.length > MAX_TELEGRAM_CHARS) return fail(`The draft was over ${MAX_TELEGRAM_CHARS} characters.`);
  for (const [pattern, what] of FORBIDDEN) if (pattern.test(text)) return fail(`The draft contained ${what}.`);
  // Only bold and links are allowed. RFP names can contain "#" or "|", so only real
  // Markdown structures are rejected: headings, tables, bullets, code, and italics.
  const plain = text.replace(/\*\*([^*\n]+)\*\*/g, '$1').replace(/\[([^\]\n]+)\]\((https?:\/\/[^\s)]+)\)/g, '$1');
  if (/[*`]/.test(plain) || /^\s*#{1,6}\s/m.test(plain) || /^\s*\|.*\|\s*$/m.test(plain) || /^\s*[-•]\s/m.test(plain)
    || /(^|\s)_[^_\n]+_(?=[\s.,!?]|$)/.test(plain)) return fail('The draft used formatting other than bold and links.');
  const expected = facts.picks.map(pick => pick.link?.url).filter(Boolean);
  const links = linksIn(text);
  if (links.length !== expected.length || links.some((link, index) => link !== expected[index])) {
    return fail('The draft links did not match the picks, in order.');
  }
  const allowed = allowedNumbers(facts);
  facts.picks.forEach(pick => allowed.add(pick.number));
  const used = numbersIn(text.replace(/https?:\/\/[^\s)\]>]+/g, ''));
  const stray = [...used].find(value => !allowed.has(value));
  if (stray !== undefined) return fail(`The draft contained a number that is not in the facts (${stray}).`);
  const missing = [facts.total, ...facts.picks.map(pick => pick.score)].find(value => value !== null && !used.has(value));
  if (missing !== undefined) return fail(`The draft left out a number from the facts (${missing}).`);
  if (!/\bsent\b/i.test(text)) return fail("The draft didn't say the email was sent.");
  if (/\bno link\b|\bnot provided\b/i.test(text)) return fail('The draft talked about missing information.');
  if (facts.picks.every(pick => pick.blocker) && /\bnone stood out\b|\bno blockers\b/i.test(text)) return fail('The draft dropped a blocker.');
  return { ok: true, reason: null };
}

const TELEGRAM_SHAPE = `Sent this week's pursue email: {n} RFPs.

1. **{name}** ({score}). Biggest blocker: {blocker, in plain words}. [{link label}]({link url})

I looked at {total} RFPs this week.`;

function telegramWriterPrompt(vibe) {
  return [
    "You are ISA, Seamgen's AI sales assistant, posting in the sales team's Telegram group right after you sent this week's pursue email.",
    `Your voice: ${vibe}. Write like a teammate in a chat: simple words, short sentences, natural and casual. Say "I" for yourself and "we" or "us" for Seamgen. No hype, no emoji.`,
    "Say you sent this week's pursue email and how many RFPs it covers. Then one line per pick, in the given order: the name in bold, the score, its biggest blocker in plain words (or that none stood out), and its link written as [label](url); when a pick has no link, leave it out and don't mention it. End with how many RFPs you looked at this week.",
    'Use only these facts. Copy every number and link exactly, and add no other links or numbers. Never use rubric words such as "gate", internal codes, or file paths.',
    'Formatting: bold only the names with **…**. No headings, bullet dashes, tables or italics.',
    'Keep it under 600 characters. Reply with the message only.',
    '',
    'Shape:',
    TELEGRAM_SHAPE,
  ].join('\n');
}

/**
 * The Friday Telegram summary. ISA words it after a sent (or previewed) email; failed and
 * quiet weeks always use the code-built text. Returns { text, source, reason }.
 */
export async function writeTelegramMessage(facts, complete, { vibe = DEFAULT_VIBE, timeoutMs = 120000 } = {}) {
  const withCloseCalls = text => [text, moveOfferLine(facts), closeCallsLine(facts), portalLine(facts)].filter(Boolean).join('\n\n');
  if (!['sent', 'preview'].includes(facts.email)) return { text: withCloseCalls(renderTelegramFallback(facts)), source: 'code', reason: null };
  // ISA writes and is checked on the facts without the move offer, close calls and portal logins; code adds those lines.
  const { closeCalls: _, portalLogins: __, ...writerFacts } = facts;
  const read = draft => ({ ...checkTelegramDraft(draft, writerFacts), value: draft });
  const written = await writeChecked({ complete, systemPrompt: telegramWriterPrompt(vibe), facts: writerFacts, read,
    fallback: () => renderTelegramFallback(writerFacts), timeoutMs });
  return { text: withCloseCalls(written.value), source: written.source, reason: written.reason };
}

/** ISA's voice line from IDENTITY.md, e.g. "**Vibe:** Warm, direct, commercially sharp". */
export function vibeFrom(identityText) {
  return clean((String(identityText || '').match(/\*\*Vibe:\*\*\s*(.+)/) || [])[1]) || DEFAULT_VIBE;
}

function scoreLabel(entry) {
  if (entry.rankScore === null) return 'not scored';
  if (entry.rankFrom === 'final') return `${entry.rankScore}${entry.tier === 'strong' ? ' (strong pursue)' : ''}`;
  if (entry.rankFrom === 'potential') return `${entry.rankScore} if the open ${plural(entry.questions.length, 'question checks', 'questions check')} out`;
  return `${entry.rankScore} (listing only; deadline not confirmed)`;
}

function dueLabel(entry) {
  if (entry.deadline.confirmed) return entry.deadline.text;
  return entry.deadline.date ? `Not confirmed (${entry.deadline.text})` : 'No deadline found';
}

function linksOf(entry) {
  return [
    entry.links.documents ? ['Documents', entry.links.documents] : null,
    entry.links.highergov ? ['HigherGov listing', entry.links.highergov] : null,
    entry.links.posting ? ['Agency posting', entry.links.posting] : null,
  ].filter(Boolean);
}

function placeName(entry) {
  return [entry.agency, entry.state].filter(Boolean).join(', ');
}

function screenedGroups(results) {
  const groups = new Map();
  for (const entry of results.entries.filter(item => item.tier === 'screened')) {
    if (!groups.has(entry.reason)) groups.set(entry.reason, []);
    groups.get(entry.reason).push(entry);
  }
  return [...groups].sort((a, b) => b[1].length - a[1].length);
}

function summaryLine(results) {
  const { strong, worth, check, screened } = results.counts;
  return `${results.total} new ${plural(results.total, 'RFP', 'RFPs')} this run: ${strong} strong pursue, ${worth} worth a look, ${check} to check, ${screened} screened out.`;
}

/** The week's full record as Markdown, for the report folder and ISA's chat answers. */
// The agency question for an "ask the agency first" RFP, with its deadline when known.
function askLine(entry) {
  if (!entry.agencyQuestion) return '';
  const by = entry.agencyQuestionBy ? ` (questions due ${formatDay(`${entry.agencyQuestionBy}T12:00:00Z`, 'UTC')})` : '';
  return ` Question for the agency${by}: ${entry.agencyQuestion}`;
}

export function renderMarkdown(results) {
  const link = entry => linksOf(entry).map(([label, url]) => `[${label}](${url})`).join(' · ');
  const card = entry => [
    `### ${entry.title}${placeName(entry) ? ` — ${placeName(entry)}` : ''}${entry.longShot ? ' (long shot)' : ''}`,
    `- Score: ${scoreLabel(entry)}`,
    `- Due: ${dueLabel(entry)}`,
    `- Budget: ${entry.budget.text}`,
    entry.need ? `- What they want: ${entry.need}` : null,
    entry.fit || entry.stack ? `- Why Seamgen fits: ${[entry.fit, entry.stack].filter(Boolean).join(' ')}` : null,
    entry.blockers.length ? `- Blockers: ${entry.blockers.map(blocker => blocker.text).join(' ')}` : null,
    entry.questions.length ? `- ${plural(entry.questions.length, 'Open question', 'Open questions')}: ${entry.questions.join(' ')}` : null,
    entry.agencyQuestion ? `- Question for the agency: ${entry.agencyQuestion}` : null,
    entry.notes.length ? `- Also note: ${entry.notes.join(' ')}` : null,
    entry.linkedNote ? `- Not read: ${entry.linkedNote}` : null,
    link(entry) ? `- Links: ${link(entry)}` : null,
    '',
  ].filter(line => line !== null);
  const tier = name => results.entries.filter(entry => entry.tier === name);
  const listOr = lines => (lines.length ? [...lines, ''] : ['None this week.', '']);
  const placeOf = entry => (placeName(entry) ? ` — ${placeName(entry)}` : '');
  const checkLine = entry => `- ${entry.title}${placeOf(entry)}: ${checkReason(entry)}.${askLine(entry)} Due: ${dueLabel(entry)}. ${link(entry)}`.trim();
  // RFPs whose documents need someone to sign in to the agency's portal come first, with
  // their listing score, since that is a next step someone can take today.
  const logins = tier('check').filter(entry => entry.reason === 'portal');
  const others = tier('check').filter(entry => entry.reason !== 'portal');
  const loginLine = entry => `- ${entry.title}${placeOf(entry)}: ${checkReason(entry)}. Listing score ${entry.rankScore ?? 'not scored'}. Due: ${dueLabel(entry)}. ${link(entry)}`.trim();
  const checks = logins.length
    ? [`**Documents need a portal login (${logins.length})**`, '', ...logins.map(loginLine),
      ...(others.length ? ['', `**Other checks (${others.length})**`, '', ...others.map(checkLine)] : [])]
    : others.map(checkLine);
  return [
    `# RFP results, week ${results.week}`, '', summaryLine(results), '',
    '## Strong pursue', '', ...(tier('strong').length ? tier('strong').flatMap(card) : ['None this week.', '']),
    '## Worth a look', '', ...(tier('worth').length ? tier('worth').flatMap(card) : ['None this week.', '']),
    "## Couldn't check yet", '',
    ...listOr(checks),
    ...inProgressSection(results.inProgress),
    '## Screened out', '',
    ...listOr(screenedGroups(results).flatMap(([reason, entries]) => [`**${REASONS[reason].heading} (${entries.length})**`, '',
      ...entries.map(entry => `- ${entry.title}${placeOf(entry)}. ${link(entry)}`.trim()), '']).slice(0, -1)),
    ...rescoreSection(results.rescores),
  ].join('\n');
}

// New HigherGov versions of RFPs someone already moved to Shortlisted, Building or
// Submitted. They aren't scored or picked again; the Tuesday document check (rfp-refresh.mjs)
// handles their documents and due date. Shown only in weeks that have one.
function inProgressSection(items = []) {
  if (!items?.length) return [];
  const due = item => (item.due ? ` Listing due date: ${item.due}.` : '');
  const links = item => [['HigherGov', item.links?.highergov], ['agency posting', item.links?.posting]].filter(([, url]) => url).map(([label, url]) => `[${label}](${url})`).join(' · ');
  return ['## Updated listings already being worked on', '',
    'HigherGov posted a new version of these. They weren\'t scored again; the Tuesday document check picks up their new documents and due date.', '',
    ...items.map(item => `- ${item.title} (${item.stageLabel}): ${item.matchedBy ? `now on HigherGov as "${item.listingTitle}", matched by its ${item.matchedBy === 'number' ? 'solicitation number' : 'title and agency'}; the Tuesday check follows it from now on` : `new version captured ${item.versionCaptured || 'recently'}`}.${due(item)} ${links(item)}`.trim()), ''];
}

// RFPs rescored after the Friday run (rfp-rescore.mjs). Their entries above already show
// the new result; this says what changed and that the Friday email and message didn't
// include it, so ISA's chat doesn't claim the email covered a later pick.
function rescoreSection(rescores = []) {
  if (!rescores?.length) return [];
  const label = side => `${side.decision}${Number.isFinite(side.score) ? `, ${side.score}` : ''}`;
  return ['', '## Rescored after the Friday run', '',
    'These were rescored after the email and Telegram message went out, so neither mentions the new result.', '',
    ...rescores.map(item => `- ${item.title}, rescored ${item.scoredOn}: ${label(item.before)} → ${label(item.after)}.`)];
}
