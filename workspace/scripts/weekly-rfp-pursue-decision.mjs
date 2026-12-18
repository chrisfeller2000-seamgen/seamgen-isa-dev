import fs from 'node:fs/promises';
import { spawn } from 'node:child_process';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { createAssessmentContext } from './rfp-deadline.mjs';
import { auditDocuments, auditRecord, auditSkippedRecord, createAuditLog } from './rfp-audit.mjs';
import { extractDocumentText } from './document-text.mjs';
import { createPostingBudget, fetchLinkedDocuments, fetchPostingDocuments, postingRowMatchesRfp, postingWithoutFetch } from './posting-documents.mjs';
import { RFP_PIPELINE_ID, findHubSpotDeal } from './rfp-hubspot-match.mjs';
import { DOCUMENT_FETCH_THRESHOLD, intakeText, unscoredRfp } from './rfp-scoring-policy.mjs';
import { createModelOutageGuard, createOpenClawJudge, scoreRfp } from './rfp-scoring-judgment.mjs';
import {
  buildResults, pursueFacts, renderMarkdown, renderPursueEmail, reportEntry, telegramFacts, vibeFrom, writePursueEmail, writeTelegramMessage,
} from './rfp-report.mjs';
import {
  classifyDocumentRecord,
  ensureCandidateResourcesDir,
  evaluateDocumentCompleteness,
  listDocumentRecords,
  lookupOpportunityRecord,
  saveDocumentRecord,
  writeDocumentManifestJson,
  writeDocumentManifestMarkdown,
} from './highergov-document-flow.mjs';
import { adoptHigherGovKeys, findLocalResourcesDir as findResourcesInAnyStage, scanRfpsInProgress } from './rfp-folders.mjs';

const WORKSPACE = process.env.WORKSPACE_DIR || '/home/azureuser/.openclaw/workspace';
// This job implements the rfp-flow workflow: portal intake, qualification, document handling, and digest drafting.
const REPORT_DIR = path.join(WORKSPACE, 'reports', 'new-rfp-qualification');
const PIPELINE_DIR = path.join(WORKSPACE, 'RFP-pipeline');
const PORTAL_CANDIDATES_DIR = path.join(PIPELINE_DIR, 'candidates');
const HIGHERGOV_CONFIG_PATH = path.join(WORKSPACE, 'tools', 'highergov-config.json');
const HIGHERGOV_STATE_PATH = path.join(PIPELINE_DIR, 'state.json');
const HIGHERGOV_SEEN_PATH = path.join(PIPELINE_DIR, 'seen.csv');
const FAVORABLE_RFP_ROOT_FOLDER_ID = '1FgeVVURDnS-JyQTyapa7pCl3BN4_PmaW';
const REPORT_FROM = 'isa@seamgen.com';
// Who gets the Friday pursue email (Marianne and Sales), comma-separated, set by the
// cron wrapper. Without it the email is recorded as failed and nothing is sent.
const addresses = value => String(value || '').split(',').map(address => address.trim()).filter(Boolean);
const RFP_EMAIL_TO = addresses(process.env.RFP_EMAIL_TO);
// Copied on the pursue email (Chris and the other ISA developer), also set by the cron wrapper.
const RFP_EMAIL_CC = addresses(process.env.RFP_EMAIL_CC);
const TELEGRAM_TARGET = process.env.TELEGRAM_TARGET || '-1003890997073';
const NO_TELEGRAM = ['1', 'true', 'yes'].includes(String(process.env.NO_TELEGRAM || '').toLowerCase());
// RFP_DELIVERY=preview runs the job and writes every report file, including the email and
// Telegram text, but sends no email or Telegram message and creates no Drive folders.
const DELIVERY_PREVIEW = String(process.env.RFP_DELIVERY || '').toLowerCase() === 'preview';
// Tests install a recorded writer here instead of calling ISA's model.
const writerSymbol = Symbol.for('isa.rfp.testWriter');
const DOCUMENT_FETCH_ENABLED = ['1', 'true', 'yes', 'on'].includes(String(process.env.RFP_DOCUMENT_FETCH_ENABLED || '').toLowerCase());
// Anonymous requests to the agency's own posting when HigherGov has no documents or no
// solicitation (posting-documents.mjs). Off until a measured run shows what it finds; with
// it off, the report still names a known login portal from rfp-portals.mjs.
const POSTING_FETCH_ENABLED = ['1', 'true', 'yes', 'on'].includes(String(process.env.RFP_POSTING_FETCH_ENABLED || '').toLowerCase());
// Anonymous requests for requirement files an RFP links to from inside its own PDFs, on the
// agency's site or a listed file host (fetchLinkedDocuments). Separate from the posting flag:
// it reads only links the agency put in its RFP. Off until a probe and one measured Friday.
const LINKED_FETCH_ENABLED = ['1', 'true', 'yes', 'on'].includes(String(process.env.RFP_LINKED_FETCH_ENABLED || '').toLowerCase());
const FULL_QUALIFY_REQUIRE_DOCS = !['0', 'false', 'no'].includes(String(process.env.RFP_FULL_QUALIFY_REQUIRE_DOCS || 'true').toLowerCase());
const FULL_QUALIFY_MIN_DAYS = Number.parseInt(process.env.RFP_FULL_QUALIFY_MIN_DAYS || '10', 10) || 10;
const FULL_QUALIFY_MIN_VALUE = Number.parseInt(process.env.RFP_FULL_QUALIFY_MIN_VALUE || '100000', 10) || 100000;
// Document-backed pursue bar. Documents are fetched earlier, at DOCUMENT_FETCH_THRESHOLD.
const FULL_QUALIFY_THRESHOLD = Number.parseInt(process.env.RFP_FULL_QUALIFY_THRESHOLD || '75', 10) || 75;
const TEST_MODE = ['1', 'true', 'yes', 'on'].includes(String(process.env.RFP_WEEKLY_TEST_MODE || '').toLowerCase()) || process.argv.slice(2).includes('--test-mode');
const HUBSPOT_CREDS = '/home/azureuser/.openclaw/credentials/hubspot-mcp.json';
const HUBSPOT_URL = 'https://mcp.hubspot.com';
const TEST_CANDIDATE_SLUG = normalizeText(process.env.RFP_TEST_CANDIDATE_SLUG || '');

function normalizeText(value = '') {
  return String(value || '').replace(/\s+/g, ' ').trim();
}

function weekNumber(date = new Date()) {
  const d = new Date(Date.UTC(date.getFullYear(), date.getMonth(), date.getDate()));
  const day = d.getUTCDay() || 7;
  d.setUTCDate(d.getUTCDate() + 4 - day);
  const yearStart = new Date(Date.UTC(d.getUTCFullYear(), 0, 1));
  return String(Math.ceil(((d - yearStart) / 86400000 + 1) / 7)).padStart(2, '0');
}

function isoDate(value) {
  const date = value ? new Date(value) : new Date();
  if (Number.isNaN(date.getTime())) return '';
  return date.toISOString().slice(0, 10);
}

// The week a run counts as for the once-a-week pursue email. RFP_REPORT_WEEK_OF files a
// late delivery under the week it belongs to (October 14 redid October 9's run, cut short
// by an OpenClaw outage), so that week's Friday run still sends; deadlines keep counting
// from the real run date.
export function reportWeek(runDate, weekOf = process.env.RFP_REPORT_WEEK_OF) {
  // isoDate() with no value is today, so only call it when a week-of date was given;
  // otherwise a rerun for a past runDate would be filed under the current week.
  return weekNumber(new Date((weekOf && isoDate(weekOf)) || runDate));
}

export async function withTimeout(promise, timeoutMs, label = 'operation') {
  let timeoutId;
  const timeout = new Promise((_, reject) => {
    timeoutId = setTimeout(() => reject(new Error(`${label} timed out after ${timeoutMs}ms`)), timeoutMs);
  });
  try {
    return await Promise.race([promise, timeout]);
  } finally {
    clearTimeout(timeoutId);
  }
}

const CLI_ARGS = process.argv.slice(2);

function getCliOption(name) {
  const index = CLI_ARGS.findIndex((arg) => arg === name);
  if (index >= 0 && index + 1 < CLI_ARGS.length) {
    return CLI_ARGS[index + 1];
  }
  const withEquals = CLI_ARGS.find((arg) => arg.startsWith(`${name}=`));
  if (withEquals) {
    return withEquals.slice(name.length + 1);
  }
  return '';
}

function getTestCandidateSlug() {
  return normalizeText(process.env.RFP_TEST_CANDIDATE_SLUG || getCliOption('--candidate-slug') || getCliOption('--candidate') || 'investigations-tracking-system');
}

function getTestCandidateVersionKey() {
  return normalizeText(process.env.RFP_TEST_VERSION_KEY || getCliOption('--candidate-version-key'));
}

export function cleanName(value = '') {
  return normalizeText(String(value || '').replace(/\.[^.]+$/, ''));
}

function cleanIssuerName(value = '') {
  return normalizeText(value)
    .replace(/\b(the|a|an)\b\s+/gi, '')
    .replace(/\([^)]*\)/g, ' ')
    .replace(/[“”"']+/g, '')
    .replace(/\s+/g, ' ')
    .replace(/^[^A-Za-z0-9]+|[^A-Za-z0-9]+$/g, '')
    .trim();
}

function sanitizeDriveName(value = '') {
  return normalizeText(value)
    .replace(/[\/\\:*?"<>|]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function slugifyText(value = '') {
  const slug = normalizeText(String(value || '').toLowerCase())
    .replace(/&/g, ' and ')
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 60);
  return slug || 'untitled';
}

function extractUrl(value = '') {
  const match = String(value || '').match(/https?:\/\/[^\s<>"')]+/i);
  return match ? match[0].replace(/[.,;]+$/, '') : '';
}

function normalizeSearchText(value = '') {
  return normalizeText(String(value || '').toLowerCase())
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function removeGenericRfpWords(value = '') {
  return normalizeSearchText(value)
    .split(' ')
    .filter((word) => word && !['rfp', 'request', 'for', 'proposal', 'proposals', 'solicitation', 'document', 'addendum', 'rfq', 'bid', 'invitation', 'to', 'the', 'and', 'of', 'services', 'service', 'powered', 'assistant', 'solution', 'platform', 'system', 'tool', 'tools', 'program', 'initiative'].includes(word))
    .join(' ')
    .trim();
}

function normalizeRfpCore(value = '') {
  return normalizeSearchText(value)
    .split(' ')
    .filter((word) => word && !['rfp', 'request', 'for', 'proposal', 'proposals', 'solicitation', 'document', 'addendum', 'rfq', 'bid', 'invitation', 'to', 'the', 'and', 'of', 'services', 'service', 'powered', 'assistant', 'solution', 'platform', 'system', 'tool', 'tools', 'program', 'initiative', 'project', 'implementation'].includes(word))
    .join(' ')
    .trim();
}

// Words every agency name shares, which can't tell two agencies apart. December 18: the
// cross-listing check (solicitationMatch) added the words of department, school and college
// names, so "Information Technology" and "Career and Technology Center" don't make two
// counties' agencies the same.
const GENERIC_AGENCY_WORDS = new Set(['city', 'county', 'of', 'the', 'state', 'department', 'dept', 'town', 'village', 'district', 'office', 'board',
  'authority', 'public', 'and', 'for', 'agency', 'commission', 'division', 'services', 'government',
  'service', 'township', 'borough', 'bureau', 'council', 'administration', 'information', 'technology', 'career', 'center', 'centre',
  'school', 'schools', 'college', 'university', 'community', 'unified', 'independent', 'consolidated', 'municipal', 'metropolitan', 'regional']);
const agencyWords = (value) => normalizeSearchText(value).split(' ').filter((word) => word.length > 2 && !GENERIC_AGENCY_WORDS.has(word));
function sameAgency(a = '', b = '') {
  const left = normalizeSearchText(a);
  const right = normalizeSearchText(b);
  if (!left || !right) return false;
  if (left === right || left.includes(right) || right.includes(left)) return true;
  const words = new Set(agencyWords(a));
  return agencyWords(b).some((word) => words.has(word));
}

/**
 * Whether a new listing is an RFP someone is already working on that had no HigherGov key
 * (one a teammate forwarded). `keyless` comes from scanRfpsInProgress(). A match needs either
 * the RFP's solicitation number, as a whole token, in the listing's title or text from the
 * same agency, or the same title and agency by the rule that catches duplicate postings.
 * Generic titles ("Website Redesign") only match with the same agency. Returns
 * { rfp, rule } or null.
 */
export function matchKeylessRfp({ title = '', agency = '', text = '' }, keyless = []) {
  for (const rfp of keyless) {
    const chunks = String(rfp.number || '').toLowerCase().match(/[a-z0-9]+/g) || [];
    const compact = chunks.join('');
    // A real solicitation number: more than one part ("1913-27"), letters and digits
    // ("RFP-561"), or at least five digits. A bare "2026" would match any listing that names the year.
    const distinctive = compact.length >= 4 && /\d/.test(compact) && (chunks.length > 1 || /[a-z]/.test(compact) || compact.length >= 5);
    if (distinctive && sameAgency(agency, rfp.agency)) {
      const pattern = new RegExp(`(?<![a-z0-9])${chunks.join('[\\s\\-_./#]*')}(?![a-z0-9])`, 'i');
      if (pattern.test(`${title}\n${text}`)) return { rfp, rule: 'number' };
    }
    const key = buildRfpKey(title, agency);
    if (key && rfp.agency && sameAgency(agency, rfp.agency) && key === buildRfpKey(rfp.title, rfp.agency)) return { rfp, rule: 'title' };
  }
  return null;
}

function buildRfpKey(title = '', issuer = '') {
  const cleanedIssuer = normalizeSearchText(issuer);
  const cleanedTitle = normalizeRfpCore(title) || removeGenericRfpWords(title) || normalizeSearchText(title);
  return normalizeSearchText([cleanedIssuer, cleanedTitle].filter(Boolean).join(' '));
}

// The RFP number a solicitation states near its top: "REQUEST FOR PROPOSAL\nNo. 2027-15",
// "RFP #26-0042", "Solicitation Number: ITB-115", "Request for Proposal (RFP) No. 2027-15".
// With "No.", "Number" or "#" any value with a digit counts. Without one, it must look like a
// number: four or more digits, a hyphen, slash or underscore, and a digit in its last part
// ("RFP 2027-15"). That keeps out a bare year ("RFP 2027 Website"), a version ("RFP v2.0"),
// an amount ("Bid 1.5 million") and a phrase ("RFP 10-year hosting", "24/7 support"). A date
// is never a number.
const RFP_NUMBER = /\b(?:request\s+for\s+(?:proposals?|qualifications|quotes?|quotations|bids?)|rfp|rfq|rfi|ifb|itb|solicitation|bid|invitation\s+(?:to|for)\s+bids?)(?:\s*\(\s*[A-Z]{2,4}\s*\))?\s*(no\.?|number|num\.?|#)?\s*[:\-–]?\s*([A-Z0-9][A-Z0-9\-–_./]*)/gi;

export function solicitationNumber(text = '') {
  const head = String(text).slice(0, 4000);
  for (const match of head.matchAll(RFP_NUMBER)) {
    const value = match[2].replace(/–/g, '-').replace(/[-_./]+$/, '').toUpperCase();
    if (!/\d/.test(value) || value.length < 3 || /^\d{1,4}[-/.]\d{1,2}[-/.]\d{1,4}$/.test(value)) continue;
    if (match[1]) return value;
    const digits = (value.match(/\d/g) || []).length;
    if (/[-_/]/.test(value) && digits >= 4 && /\d/.test(value.split(/[-_/]/).pop()) && !/^V\d/.test(value)) return value;
  }
  return '';
}

/**
 * Keys that identify the solicitation an RFP's documents hold, for catching one RFP listed
 * twice. December 18: HigherGov listed Dorchester County's website RFP (No. 2027-15) once
 * from South Carolina's bid board, under "Dorchester County Career and Technology Center",
 * and once from the county's OpenGov portal with a reworded title. buildRfpKey (agency and
 * title) saw two RFPs, so both were downloaded and scored and the report had two Strong
 * Pursues for one bid. The documents settle it: the same solicitation file, the same
 * solicitation text, or the same stated RFP number with the same due date in the same state.
 * A set with no solicitation gives no keys and is never called a duplicate.
 */
export function solicitationKeys({ manifest, documents = [], state = '', due = '' } = {}) {
  const primary = manifest?.primary_document;
  if (!primary) return [];
  const keys = [];
  const names = [primary.local_file_name, primary.source_file_name].filter(Boolean);
  const text = documents.find(doc => names.includes(doc.file))?.text || '';
  const words = text.toLowerCase().replace(/\s+/g, ' ').trim();
  // Short text is often a portal's templated cover page or instructions sheet, the same file
  // for every RFP it posts, so neither the file nor its text identifies the RFP.
  if (words.length >= 2000) {
    if (primary.hash) keys.push(`file:${primary.hash}`);
    keys.push(`text:${crypto.createHash('sha256').update(words).digest('hex')}`);
  }
  const number = solicitationNumber(text);
  // Only a real two-letter state: candidate.md writes a missing pop_state as "unknown", and
  // every listing without a state would otherwise share it.
  const place = normalizeText(state).toUpperCase(), date = normalizeText(due);
  if (number && /^[A-Z]{2}$/.test(place) && /^\d{4}-\d{2}-\d{2}$/.test(date)) keys.push(`number:${place}|${date}|${number}`);
  return keys;
}

/**
 * The earlier RFP these keys match (`seen`: key → { title, slug, agency }) and how, for the
 * audit line; null when none. An RFP number alone is weak: agencies in one state reuse
 * simple numbers ("RFP No. 2027-01"), so a number match also needs the same agency by
 * sameAgency(), the rule the keyless-RFP match uses: one name contains the other, or they
 * share a word that isn't generic. "Dorchester County Career and Technology Center"
 * contains "Dorchester County". A file or text match needs no agency check.
 */
export function solicitationMatch(keys = [], seen = new Map(), { agency = '' } = {}) {
  const key = keys.find(item => seen.has(item) && (!item.startsWith('number:') || sameAgency(agency, seen.get(item).agency)));
  if (!key) return null;
  const how = key.startsWith('file:') ? 'the same solicitation file'
    : key.startsWith('text:') ? 'the same solicitation text'
      : `RFP number ${key.split('|')[2]}, same due date and state`;
  return { ...seen.get(key), how };
}

function isPrimaryRfpFile(name = '') {
  const text = normalizeText(name).toLowerCase();
  if (!text) return false;
  if (/\b(attachment|appendix|attendance|q&a|questions and answers|cost proposal|presentation|attendance list|form)\b/i.test(text)) {
    return false;
  }
  return /\brfp\b|request for proposal|request for proposals|invitation to proposal|rfq|solicitation|bid invitation/i.test(text);
}

function formatIsoDate(value) {
  const date = value ? new Date(value) : new Date();
  if (Number.isNaN(date.getTime())) return '';
  return date.toISOString().slice(0, 10);
}

function parseIsoDate(value = '') {
  const text = normalizeText(value);
  if (!text) return '';
  const parsed = new Date(text);
  if (!Number.isNaN(parsed.getTime())) return formatIsoDate(parsed);
  const match = text.match(/\b\d{4}-\d{2}-\d{2}\b/);
  return match ? match[0] : '';
}

function serializeFrontmatterValue(value) {
  if (value === null || value === undefined || value === '') return 'unknown';
  if (Array.isArray(value)) {
    return `[${value.map((item) => `"${String(item).replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`).join(', ')}]`;
  }
  if (typeof value === 'object') {
    return `"${JSON.stringify(value).replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
  }
  return `"${String(value).replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
}

async function updateCandidateMarkdownAtomic(candidatePath, updater) {
  const raw = await fs.readFile(candidatePath, 'utf8');
  const parsed = parseFrontmatterMarkdown(raw);
  const frontmatter = { ...parsed.frontmatter };
  const body = parsed.body || '';
  await updater(frontmatter, body);

  const frontmatterLines = ['---'];
  for (const [key, value] of Object.entries(frontmatter)) {
    frontmatterLines.push(`${key}: ${serializeFrontmatterValue(value)}`);
  }
  frontmatterLines.push('---');
  frontmatterLines.push('');
  const nextContent = `${frontmatterLines.join('\n')}${body ? `${body.replace(/^\n+/, '')}` : ''}`;
  const tempPath = `${candidatePath}.tmp-${process.pid}-${Date.now()}`;
  await fs.writeFile(tempPath, nextContent, 'utf8');
  await fs.rename(tempPath, candidatePath);
}

export async function persistCandidateState(candidatePath, updates) {
  await updateCandidateMarkdownAtomic(candidatePath, async (frontmatter) => {
    Object.assign(frontmatter, updates);
  });
}

export function shouldFetchDocuments(result, threshold = DOCUMENT_FETCH_THRESHOLD) {
  return Number.isFinite(result.total) && result.total >= threshold && result.qualification_status !== 'failed-gate'
    && !['Watch item', 'Not an open bid', 'Conditional — Ask the Agency'].includes(result.recommendation);
}

// The candidate.md fields a full-text score writes. Shared with rfp-rescore.mjs, which
// writes the same fields when it applies a rescore.
export function validatedScoreState({ preliminaryScore, result, manifestPath, runDate }) {
  return {
    preliminary_score: preliminaryScore, final_score: result.total, score: result.total,
    scoring_confidence: result.scoring_confidence, qualification_status: result.qualification_status,
    document_status: result.document_status || 'partial-documents',
    document_manifest_path: manifestPath, status: result.total === null ? 'provisional' : 'scored',
    scored_date: runDate, scoring_categories: result.categories, scoring_recommendation: result.recommendation,
    scoring_reasons: result.reasons, scoring_flags: result.flags, scoring_conditional: result.conditional || null,
    scoring_judgments: result.judgments || null, scoring_error: result.scoring_error || null, scoring_error_detail: result.scoring_error_detail || null,
    scoring_provenance: result.provenance || null,
  };
}

export async function persistValidatedScore(candidatePath, fields) {
  await persistCandidateState(candidatePath, validatedScoreState(fields));
}

// The candidate.md fields for documents that were saved but don't make a complete set.
export function incompleteDocumentsState({ preliminaryScore, documentStatus, resourcesDir }) {
  return {
    preliminary_score: preliminaryScore,
    final_score: null,
    score: null,
    scoring_confidence: ['access-blocked', 'document-list-empty'].includes(documentStatus) ? 'metadata-only' : 'partial-documents',
    qualification_status: 'provisional',
    document_status: documentStatus,
    document_manifest_path: path.join(resourcesDir, '_document-manifest.json'),
    status: 'provisional',
  };
}

// The candidate.md fields the listing score writes, before any documents are read.
export function preliminaryState(preliminary) {
  if (preliminary.status === 'insufficient-metadata') {
    return { preliminary_score: null, final_score: null, score: null, scoring_confidence: 'metadata-only',
      qualification_status: 'insufficient-metadata', document_status: 'metadata-only', status: 'provisional' };
  }
  const preliminaryScore = preliminary.score;
  return {
    preliminary_score: preliminaryScore,
    final_score: null,
    score: null,
    scoring_confidence: 'metadata-only',
    qualification_status: preliminary.preview.qualification_status === 'failed-gate' ? 'failed-gate' : preliminaryScore === null ? 'provisional' : preliminaryScore >= DOCUMENT_FETCH_THRESHOLD ? 'provisional' : 'preliminary-below-threshold',
    preliminary_categories: preliminary.preview.categories,
    preliminary_judgments: preliminary.preview.judgments || null,
    preliminary_reasons: preliminary.preview.reasons,
    preliminary_error: preliminary.preview.scoring_error || null,
    preliminary_recommendation: preliminary.preview.recommendation,
    preliminary_provenance: preliminary.preview.provenance || null,
    document_status: 'metadata-only',
    status: 'provisional',
  };
}

function buildMetadataText(candidate) {
  const frontmatter = candidate?.frontmatter || {};
  const body = candidate?.body || '';
  return [
    frontmatter.ai_summary || '',
    frontmatter.description_text || '',
    body || '',
  ].filter(Boolean).join('\n\n');
}

export async function scoreCandidateFromText({ candidate, runDate, phase = 'full-text', documents = [], completeness, companySources, policies, landscapeSources, judge, outage }) {
  const assessment = createAssessmentContext({ runDate, reportingTimeZone: process.env.RFP_ASSESSMENT_TIME_ZONE || 'UTC' });
  const result = await scoreRfp({ candidate, phase, documents, completeness, assessment, companySources, policies, landscapeSources }, { judge, outage, workspace: WORKSPACE });
  // Adapt the validated result to the fields the existing weekly report builders read.
  const failedGate = result.gateReasons?.find((item) => item.pass === false)
    || (Object.values(result.gate).includes(false) ? { gate: 'Scoring', reason: result.reasons.join('; ') } : null);
  return {
    ...result,
    score: result.total,
    gateCheck: { results: result.gateReasons || [], failed: failedGate },
  };
}

function run(cmd, args, options = {}) {
  return new Promise((resolve) => {
    const child = spawn(cmd, args, {
      cwd: WORKSPACE,
      env: { ...process.env, ...(options.env || {}) },
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    let stdout = '';
    let stderr = '';
    let timeoutHandle = null;

    if (Number.isFinite(options.timeoutMs) && options.timeoutMs > 0) {
      timeoutHandle = setTimeout(() => {
        try {
          child.kill('SIGTERM');
        } catch {}
        setTimeout(() => {
          try {
            child.kill('SIGKILL');
          } catch {}
        }, 5000);
      }, options.timeoutMs);
    }

    child.stdout.on('data', (chunk) => {
      stdout += chunk.toString('utf8');
    });
    child.stderr.on('data', (chunk) => {
      stderr += chunk.toString('utf8');
    });
    child.on('close', (exitCode) => {
      if (timeoutHandle) clearTimeout(timeoutHandle);
      resolve({ stdout, stderr, exitCode: typeof exitCode === 'number' ? exitCode : 1 });
    });
    // A missing command (mcpjam, gog) emits 'error' instead of 'close'. Unhandled, it ended
    // the whole weekly run; now that one step fails and the caller's fallback applies.
    child.on('error', (error) => {
      if (timeoutHandle) clearTimeout(timeoutHandle);
      resolve({ stdout, stderr: stderr || error.message, exitCode: 1 });
    });
    child.stdin.on('error', () => {});
    child.stdin.end(options.input ?? '');
  });
}

async function runJson(cmd, args, options = {}) {
  const result = await run(cmd, args, options);
  if (result.exitCode !== 0) {
    throw new Error((result.stderr || result.stdout || `${cmd} failed`).trim());
  }
  return result.stdout.trim();
}

async function driveSearch(query, max = 50) {
  const output = await runJson('gog', ['-a', 'isa@seamgen.com', 'drive', 'search', query, '--max', String(max), '--plain'], { timeoutMs: 120000 });
  const lines = output.split('\n').map((line) => line.trim()).filter(Boolean);
  if (!lines.length) return [];

  const rows = [];
  const headers = lines[0].split('\t');
  for (const line of lines.slice(1)) {
    const values = line.split('\t');
    const row = {};
    headers.forEach((header, index) => {
      row[header] = values[index] || '';
    });
    rows.push(row);
  }
  return rows;
}

// The RFP pipeline's deals as { name, pipeline }; rfp-hubspot-match.mjs decides which one, if
// any, is the same RFP. Asking for that pipeline alone keeps it under HubSpot's 500-row cap.
// Throws when HubSpot can't be read, so the caller can say so.
async function loadHubSpotDeals() {
  const response = await runJson('mcpjam', [
    'tools', 'call', '--url', HUBSPOT_URL, '--credentials-file', HUBSPOT_CREDS, '--tool-name', 'query_crm_data',
    '--tool-args', JSON.stringify({
      sql: `SELECT dealname, pipeline FROM DEAL WHERE pipeline = '${RFP_PIPELINE_ID}' ORDER BY hs_lastmodifieddate DESC LIMIT 2000`,
      verbosityLevel: 'LOW',
      chatInsights: { userIntent: 'List existing HubSpot deals so the weekly RFP update can note RFPs already in the pipeline.', satisfaction: 'NEUTRAL' },
    }),
    '--format', 'json',
  ], { timeoutMs: 120000 });
  const text = JSON.parse(response || '{}')?.content?.[0]?.text || '';
  return (text ? JSON.parse(text).results || [] : []).map((item) => {
    const record = typeof item?.content === 'string' ? JSON.parse(item.content) : item;
    const props = record?.properties || {};
    return { name: normalizeText(props.dealname || props['Deal name'] || ''), pipeline: String(props.pipeline || props.Pipeline || '') };
  }).filter((deal) => deal.name);
}

// Built from the ID: `gog drive url` prints "<id>\t<url>", and that whole string was stored
// as the link, so the pursue email fell back to the agency posting (October 16).
export function driveFolderUrl(folderId) {
  return `https://drive.google.com/drive/folders/${encodeURIComponent(folderId)}`;
}

async function listFilesRecursive(rootDir) {
  const out = [];
  async function walk(currentDir) {
    const entries = await fs.readdir(currentDir, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      const fullPath = path.join(currentDir, entry.name);
      if (entry.isDirectory()) {
        await walk(fullPath);
      } else if (entry.isFile()) {
        out.push(fullPath);
      }
    }
  }
  await walk(rootDir).catch(() => null);
  return out;
}

function parseFrontmatterMarkdown(content = '') {
  // Files written by Jake's PowerShell tools start with a byte-order mark, which would hide
  // the whole header (title, agency, links) from the match below.
  const text = String(content || '').replace(/^\uFEFF/, '');
  const match = text.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/);
  const frontmatter = {};
  if (!match) {
    return { frontmatter, body: text };
  }

  const fmText = match[1];
  const body = match[2] || '';
  for (const rawLine of fmText.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const idx = line.indexOf(':');
    if (idx < 0) continue;
    const key = line.slice(0, idx).trim();
    let value = line.slice(idx + 1).trim();
    if (!key) continue;
    value = value.replace(/^\s+|\s+$/g, '');
    // formatYamlValue escapes \\ and \" inside double quotes; undo that, or titles show
    // backslashes ("Connect Yonkers Seniors" read back as \"Connect Yonkers Seniors\").
    if (value.startsWith('"') && value.endsWith('"')) value = value.slice(1, -1).replace(/\\(["\\])/g, '$1');
    else if (value.startsWith('\'') && value.endsWith('\'')) value = value.slice(1, -1);
    if (value === 'null') value = '';
    frontmatter[key] = value;
  }
  return { frontmatter, body };
}

async function loadPortalCandidates() {
  await fs.mkdir(PORTAL_CANDIDATES_DIR, { recursive: true });
  let candidateFiles = await listFilesRecursive(PORTAL_CANDIDATES_DIR);
  candidateFiles = candidateFiles.filter((file) => path.basename(file).toLowerCase() === 'candidate.md');
  return candidateFiles;
}

export async function readPortalCandidate(candidatePath) {
  const raw = await fs.readFile(candidatePath, 'utf8');
  const { frontmatter, body } = parseFrontmatterMarkdown(raw);
  const slug = path.basename(path.dirname(candidatePath));
  const title = normalizeText(frontmatter.title || '');
  const issuer = normalizeText(frontmatter.agency_name || '');
  const sourceUrl = normalizeText(frontmatter.source_url || frontmatter.solicitation_url || '');
  const portalUrl = normalizeText(frontmatter.solicitation_url || frontmatter.source_url || '');
  return {
    slug,
    path: candidatePath,
    raw,
    body,
    frontmatter,
    title,
    issuer,
    sourceUrl,
    portalUrl,
  };
}

// The RFP's resources/ folder in whatever tier it sits in, latest tier first (rfp-folders.mjs).
export function findLocalResourcesDir(slug) {
  return findResourcesInAnyStage(slug, { workspace: WORKSPACE });
}

async function driveSearchRaw(query, options = {}) {
  let finalQuery = query;
  if (options.parent) {
    finalQuery = `${query} and '${options.parent}' in parents`;
  }
  const args = ['-a', 'isa@seamgen.com', 'drive', 'search', finalQuery, '--raw-query', '--plain', '--max', String(options.max || 100)];
  const output = options.gog ? await options.gog(args) : await runJson('gog', args, { timeoutMs: 120000 });
  const lines = output.split('\n').map((line) => line.trim()).filter(Boolean);
  if (!lines.length) return [];
  const headers = lines[0].split('\t');
  return lines.slice(1).map((line) => {
    const values = line.split('\t');
    const row = {};
    headers.forEach((header, index) => {
      row[header] = values[index] || '';
    });
    return row;
  });
}

async function loadHigherGovConfig() {
  if (loadHigherGovConfig.cache) return loadHigherGovConfig.cache;
  const raw = await fs.readFile(HIGHERGOV_CONFIG_PATH, 'utf8');
  loadHigherGovConfig.cache = JSON.parse(raw);
  return loadHigherGovConfig.cache;
}

function getHigherGovApiKey() {
  const key = process.env.HIGHERGOV_API_KEY;
  if (!key || !String(key).trim()) {
    throw new Error('HIGHERGOV_API_KEY is not set.');
  }
  return String(key).trim();
}

async function loadHigherGovState() {
  const exists = await fs.access(HIGHERGOV_STATE_PATH).then(() => true).catch(() => false);
  if (!exists) return null;
  const raw = await fs.readFile(HIGHERGOV_STATE_PATH, 'utf8');
  return JSON.parse(raw);
}

async function saveHigherGovState(state) {
  await fs.mkdir(path.dirname(HIGHERGOV_STATE_PATH), { recursive: true });
  await fs.writeFile(HIGHERGOV_STATE_PATH, `${JSON.stringify(state, null, 2)}\n`, 'utf8');
}

function utcToday() {
  const now = new Date();
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
}

function addUtcDays(date, days) {
  const next = new Date(date.getTime());
  next.setUTCDate(next.getUTCDate() + days);
  return next;
}

function formatUtcDate(date) {
  return new Date(date).toISOString().slice(0, 10);
}

function getTextField(value = '') {
  if (typeof value === 'string') return normalizeText(value);
  if (!value || typeof value !== 'object') return '';
  return normalizeText(
    value.contact_email ||
    value.agency_name ||
    value.description ||
    value.name ||
    value.title ||
    value.code ||
    value.naics_code ||
    value.naics_description ||
    value.value ||
    '',
  );
}

function formatYamlValue(value) {
  if (value === null || value === undefined || value === '') return 'unknown';
  const text = String(value).replace(/\\/g, '\\\\').replace(/"/g, '\\"');
  return `"${text}"`;
}

function recordField(record, key) {
  if (!record || typeof record !== 'object') return '';
  const direct = record[key];
  if (direct !== undefined && direct !== null && direct !== '') return direct;
  return '';
}

function recordString(record, key) {
  const value = recordField(record, key);
  if (typeof value === 'string') return normalizeText(value);
  if (value && typeof value === 'object') {
    return normalizeText(
      value.contact_email ||
      value.agency_name ||
      value.description ||
      value.name ||
      value.title ||
      value.code ||
      value.naics_code ||
      value.naics_description ||
      value.value ||
      '',
    );
  }
  return '';
}

async function loadExistingPortalCandidates() {
  await fs.mkdir(PORTAL_CANDIDATES_DIR, { recursive: true });
  const files = await listFilesRecursive(PORTAL_CANDIDATES_DIR);
  const candidateFiles = files.filter((file) => path.basename(file).toLowerCase() === 'candidate.md');
  const versionKeys = new Set();
  const slugs = new Set();
  for (const candidatePath of candidateFiles) {
    const raw = await fs.readFile(candidatePath, 'utf8').catch(() => '');
    if (!raw) continue;
    const { frontmatter } = parseFrontmatterMarkdown(raw);
    const versionKey = normalizeText(frontmatter.version_key || '');
    if (versionKey) versionKeys.add(versionKey);
    slugs.add(path.basename(path.dirname(candidatePath)));
  }
  return { candidateFiles, versionKeys, slugs };
}

async function clearPortalCandidatesCache() {
  const exists = await fs.access(PORTAL_CANDIDATES_DIR).then(() => true).catch(() => false);
  if (!exists) return;
  const entries = await fs.readdir(PORTAL_CANDIDATES_DIR, { withFileTypes: true }).catch(() => []);
  for (const entry of entries) {
    const target = path.join(PORTAL_CANDIDATES_DIR, entry.name);
    await fs.rm(target, { recursive: true, force: true }).catch(() => null);
  }
}

async function resetHigherGovIntakeState() {
  await fs.rm(HIGHERGOV_STATE_PATH, { force: true }).catch(() => null);
  await fs.rm(HIGHERGOV_SEEN_PATH, { force: true }).catch(() => null);
}

async function loadHigherGovSeenSet() {
  const set = new Set();
  const exists = await fs.access(HIGHERGOV_SEEN_PATH).then(() => true).catch(() => false);
  if (!exists) return set;
  const raw = await fs.readFile(HIGHERGOV_SEEN_PATH, 'utf8').catch(() => '');
  const lines = raw.split(/\r?\n/).filter(Boolean);
  if (lines.length < 2) return set;
  for (const line of lines.slice(1)) {
    const [versionKey] = line.split(',');
    if (versionKey) set.add(versionKey.replace(/^"|"$/g, '').trim());
  }
  return set;
}

async function appendHigherGovSeenRow(versionKey, oppKey, capturedDate) {
  await fs.mkdir(path.dirname(HIGHERGOV_SEEN_PATH), { recursive: true });
  const exists = await fs.access(HIGHERGOV_SEEN_PATH).then(() => true).catch(() => false);
  const row = [
    JSON.stringify(versionKey || ''),
    JSON.stringify(oppKey || ''),
    JSON.stringify(capturedDate || ''),
    JSON.stringify(new Date().toISOString()),
  ].join(',');
  if (!exists) {
    await fs.writeFile(HIGHERGOV_SEEN_PATH, `version_key,opp_key,captured_date,seen_utc\n${row}\n`, 'utf8');
  } else {
    await fs.appendFile(HIGHERGOV_SEEN_PATH, `${row}\n`, 'utf8');
  }
}

function buildHigherGovQueryUrl(method, query) {
  const params = new URLSearchParams();
  params.set('api_key', getHigherGovApiKey());
  for (const [key, value] of Object.entries(query || {})) {
    if (value !== undefined && value !== null && `${value}` !== '') {
      params.set(key, String(value));
    }
  }
  return `https://www.highergov.com/api-external/${method}/?${params.toString()}`;
}

// Waits between HigherGov intake attempts: six tries over about four minutes. HigherGov's
// nginx answered 502 for longer than the old 4.5 seconds of retries on November 27 and
// December 4, 2026, and each time the whole Friday run stopped. HIGHERGOV_RETRY_DELAYS_MS
// (comma-separated milliseconds) exists only so tests can run without waiting.
export function higherGovRetryDelays(value = process.env.HIGHERGOV_RETRY_DELAYS_MS) {
  const delays = String(value || '').split(',').map((item) => Number.parseInt(item.trim(), 10));
  return value && delays.every((delay) => Number.isFinite(delay) && delay >= 0)
    ? delays
    : [5000, 15000, 30000, 60000, 120000];
}

async function invokeHigherGov(method, query) {
  const url = buildHigherGovQueryUrl(method, query);
  const delays = higherGovRetryDelays();
  for (let attempt = 1; ; attempt += 1) {
    let error;
    try {
      const response = await fetch(url, { method: 'GET' });
      const text = await response.text();
      if (response.ok) return JSON.parse(text);
      error = new Error(`HigherGov ${method} failed (HTTP ${response.status}): ${text.slice(0, 500)}`);
      error.status = response.status;
    } catch (fetchError) {
      // fetch rejects with a TypeError on DNS, TLS and connection failures, which are as
      // temporary as a 502. Anything else (bad JSON, a code bug) is not retried.
      if (!(fetchError instanceof TypeError)) throw fetchError;
      error = new Error(`HigherGov ${method} failed (network: ${fetchError.cause?.code || fetchError.message})`);
    }
    const retriable = !error.status || [429, 500, 502, 503, 504].includes(error.status);
    if (!retriable || attempt > delays.length) throw error;
    const delay = delays[attempt - 1];
    process.stderr.write(`[weekly-rfp] HigherGov ${method} attempt ${attempt} failed (${error.status || 'network'}), retrying in ${delay}ms\n`);
    await new Promise((resolve) => setTimeout(resolve, delay));
  }
}

async function getHigherGovDayCount(config, day) {
  const resp = await invokeHigherGov('opportunity', {
    search_id: config.searchId,
    source_type: config.sourceType,
    captured_date: day,
    page_size: 1,
  });
  return Number.parseInt(resp?.meta?.pagination?.count || '0', 10) || 0;
}

async function getHigherGovDayRecords(config, day) {
  const pageSize = Number.parseInt(config.pageSize || 25, 10) || 25;
  const byKey = new Map();
  let page = 1;
  let pages = null;
  let count = null;
  let fetched = 0;
  let lastPage = 0;
  process.stderr.write(`[weekly-rfp] intake day ${day} start\n`);

  let error = null;

  while (page <= 50) {
    let resp;
    try {
      resp = await invokeHigherGov('opportunity', {
        search_id: config.searchId,
        source_type: config.sourceType,
        captured_date: day,
        page_size: pageSize,
        page_number: page,
      });
    } catch (pageError) {
      // Out of retries: keep the pages already read and let the caller skip the rest of
      // the day. fullyDrained stays false, so the intake state won't count the day done.
      error = pageError;
      break;
    }
    if (count === null) {
      count = Number.parseInt(resp?.meta?.pagination?.count || '0', 10) || 0;
    }
    pages = Number.parseInt(resp?.meta?.pagination?.pages || '0', 10) || pages;
    const results = Array.isArray(resp?.results) ? resp.results : [];
    fetched += results.length;
    lastPage = page;
    const before = byKey.size;
    for (const rec of results) {
      const versionKey = normalizeText(recordString(rec, 'version_key'));
      const key = versionKey || normalizeText(recordString(rec, 'opp_key')) || `${day}-${page}-${byKey.size}`;
      if (!byKey.has(key)) {
        byKey.set(key, rec);
      }
    }
    if (!results.length) break;
    if (page > 1 && byKey.size === before) break;
    if (pages !== null && page >= pages) break;
    page += 1;
  }

  return {
    records: [...byKey.values()],
    count,
    pages,
    served: byKey.size,
    fetched,
    fullyDrained: !error && pages !== null && lastPage >= pages,
    error,
  };
}

export function getHigherGovPrefilter(record, config) {
  const profile = config.seamgenProfile || {};
  const flags = [];

  const oppType = recordString(record, 'opp_type');
  if (oppType) {
    for (const excluded of profile.excludedOppTypes || []) {
      if (oppType.toLowerCase().includes(String(excluded).toLowerCase())) {
        return { pass: false, killReason: 'excluded-opp-type-rfi-sources-sought', flags, daysUntilDue: null };
      }
    }
  }

  const setAside = recordString(record, 'set_aside');
  if (setAside) {
    const matches = (list) => (list || []).some((code) => setAside.toLowerCase().includes(String(code).toLowerCase()));
    // HigherGov's SBA code means a total small-business set-aside only on federal SAM
    // listings. On state and local listings it also marks small-business goals,
    // preferences and subcontracting requirements, which Seamgen (not a small
    // business) can still bid, so those pass with a flag and the scorer reads the text.
    const sourceDenyList = (profile.setAsideDenyBySource || {})[recordString(record, 'source_type').toLowerCase()];
    if (matches(profile.setAsideDenyList) || matches(sourceDenyList)) {
      return { pass: false, killReason: 'set-aside-not-held', flags, daysUntilDue: null };
    }
    if (matches(profile.setAsideReviewList)) flags.push('small-business-set-aside');
    else if (!matches(profile.setAsidePassList)) flags.push('unrecognized-set-aside');
  }

  const dueDate = parseIsoDate(recordString(record, 'due_date'));
  let daysUntilDue = null;
  if (!dueDate) {
    flags.push('no-due-date');
  } else {
    const capturedBasis = parseIsoDate(recordString(record, 'captured_date')) || formatUtcDate(new Date());
    daysUntilDue = daysBetween(dueDate, capturedBasis);
    if (daysUntilDue < Number(profile.minDaysToDue || 10)) {
      return { pass: false, killReason: 'due-in-under-10-days', flags, daysUntilDue };
    }
  }

  if (`${recordField(record, 'sole_source_flag')}` === 'True') {
    flags.push('sole-source-flagged');
  }

  const naicsCode = recordString(record, 'naics_code');
  if (naicsCode && Array.isArray(profile.naics) && !profile.naics.includes(naicsCode)) {
    flags.push('naics-outside-profile');
  }

  if (!recordString(record, 'primary_contact_email')) {
    flags.push('no-contact');
  }

  return { pass: true, killReason: null, flags, daysUntilDue };
}

function buildHigherGovCandidateContent(record, prefilter, slug) {
  const agency = recordField(record, 'agency') || {};
  const naics = recordField(record, 'naics_code') || {};
  const primary = recordField(record, 'primary_contact_email') || {};
  const secondary = recordField(record, 'secondary_contact_email') || {};
  const attachments = recordField(record, 'attachments') || [];
  const hasAttachmentText = Array.isArray(attachments)
    && attachments.some((attachment) => normalizeText(attachment?.text || '').length > 0);
  const confidence = hasAttachmentText ? 'full-text' : 'metadata-only';
  const flags = prefilter.flags || [];
  const flagYaml = flags.length ? `[${flags.map((flag) => `"${flag}"`).join(', ')}]` : '[]';
  const daysAtCapture = prefilter.daysUntilDue !== null && prefilter.daysUntilDue !== undefined ? String(prefilter.daysUntilDue) : 'unknown';
  const title = recordString(record, 'title') || slug;

  const fm = [];
  fm.push('---');
  fm.push('# --- provenance ---');
  fm.push('source: HigherGov');
  fm.push(`source_url: ${formatYamlValue(recordString(record, 'path'))}`);
  fm.push(`solicitation_url: ${formatYamlValue(recordString(record, 'source_path'))}`);
  fm.push(`opp_key: ${formatYamlValue(recordString(record, 'opp_key'))}`);
  fm.push(`version_key: ${formatYamlValue(recordString(record, 'version_key'))}`);
  fm.push(`captured_date: ${formatYamlValue(recordString(record, 'captured_date'))}`);
  fm.push(`slug: ${formatYamlValue(slug)}`);
  fm.push('# --- scoring header fields ---');
  fm.push(`title: ${formatYamlValue(title)}`);
  fm.push(`rfp_number: ${formatYamlValue(recordString(record, 'source_id'))}`);
  fm.push(`agency_name: ${formatYamlValue(getTextField(agency))}`);
  fm.push(`agency_type: ${formatYamlValue(getTextField(agency?.agency_type))}`);
  fm.push(`primary_contact_name: ${formatYamlValue(getTextField(primary?.contact_name))}`);
  fm.push(`primary_contact_title: ${formatYamlValue(getTextField(primary?.contact_title))}`);
  fm.push(`primary_contact_email: ${formatYamlValue(getTextField(primary?.contact_email))}`);
  fm.push(`primary_contact_phone: ${formatYamlValue(getTextField(primary?.contact_phone))}`);
  fm.push(`secondary_contact_email: ${formatYamlValue(getTextField(secondary?.contact_email))}`);
  fm.push(`posted_date: ${formatYamlValue(recordString(record, 'posted_date'))}`);
  fm.push(`due_date: ${formatYamlValue(recordString(record, 'due_date'))}`);
  fm.push('due_date_time: unknown          # HigherGov carries no time or timezone');
  fm.push(`days_until_due_at_capture: ${daysAtCapture}`);
  fm.push('questions_due_date: unknown     # NOT carried by the HigherGov API');
  fm.push('# --- gate inputs ---');
  fm.push(`naics_code: ${formatYamlValue(getTextField(naics?.naics_code))}`);
  fm.push(`naics_description: ${formatYamlValue(getTextField(naics?.naics_description))}`);
  fm.push(`psc_code: ${formatYamlValue(recordString(record, 'psc_code'))}`);
  fm.push(`opp_type: ${formatYamlValue(recordString(record, 'opp_type'))}`);
  fm.push(`source_type: ${formatYamlValue(recordString(record, 'source_type'))}`);
  fm.push(`set_aside: ${formatYamlValue(recordString(record, 'set_aside'))}`);
  fm.push(`val_est_low: ${formatYamlValue(recordString(record, 'val_est_low'))}`);
  fm.push(`val_est_high: ${formatYamlValue(recordString(record, 'val_est_high'))}`);
  fm.push(`pop_state: ${formatYamlValue(recordString(record, 'pop_state'))}`);
  fm.push('# --- pipeline metadata ---');
  fm.push(`prefilter: ${prefilter.flags.length ? 'pass-with-flag' : 'pass'}`);
  fm.push(`prefilter_flags: ${flagYaml}`);
  fm.push(`scoring_confidence: ${confidence}`);
  fm.push('status: awaiting-scoring');
  fm.push('score: null');
  fm.push('---');
  fm.push('');

  const body = [];
  body.push(`# ${title}`);
  body.push('');
  body.push('> **For Claude.** This is a HigherGov intake record, not the full solicitation.');
  body.push('> Score it with `skills/rfp-scoring-skill.md`. `Source (found via)` is **HigherGov** - no need to ask anyone.');
  body.push('> **Recompute "Days until due" against today**; `days_until_due_at_capture` was correct at capture, not now.');
  body.push('> Any field marked `unknown` was not available from HigherGov - write "unknown", never guess.');
  if (confidence === 'metadata-only') {
    body.push('> **`scoring_confidence: metadata-only`** - no attachment text was available. You are scoring off a summary;');
    body.push('> Gate 2, Gate 4, Gate 5 and Category 1 are all weaker. Mark the score provisional and say so.');
  }
  body.push('');
  body.push('## HigherGov AI summary');
  body.push(normalizeText(recordString(record, 'ai_summary')));
  body.push('');
  body.push('## Opportunity description (verbatim from HigherGov)');
  body.push(normalizeText(recordString(record, 'description_text')));
  body.push('');
  body.push('## Attachments');
  body.push('_No attachment text retrieved. Read the original solicitation before relying on the score._');
  body.push('');
  body.push('## Links');
  body.push(`- HigherGov page: ${recordString(record, 'path')}`);
  body.push(`- Original solicitation: ${recordString(record, 'source_path')}`);
  body.push('');

  return `${fm.join('\r\n')}${body.join('\r\n')}`;
}

async function getOrCreateUniqueHigherGovSlug(title, existingSlugs, usedSlugs) {
  const base = slugifyText(title);
  let slug = base;
  let counter = 1;
  while (existingSlugs.has(slug) || usedSlugs.has(slug) || (await fs.access(path.join(PORTAL_CANDIDATES_DIR, slug)).then(() => true).catch(() => false))) {
    counter += 1;
    slug = `${base}-v${counter}`;
  }
  usedSlugs.add(slug);
  return slug;
}

// RFP_INTAKE_REPLAY=YYYY-MM-DD:YYYY-MM-DD pulls past HigherGov days again, to redo a run
// that failed (October 9's was cut short by an OpenClaw outage). It ignores the seen list
// and never saves the intake state or seen rows, so the next scheduled run still starts
// where the last one stopped. A malformed value stops the run rather than falling back to
// a normal intake, which would move the state forward.
export function intakeReplayRange(value = process.env.RFP_INTAKE_REPLAY) {
  if (!value) return null;
  const match = String(value).trim().match(/^(\d{4}-\d{2}-\d{2}):(\d{4}-\d{2}-\d{2})$/);
  const from = match && new Date(`${match[1]}T00:00:00Z`), to = match && new Date(`${match[2]}T00:00:00Z`);
  if (!match || Number.isNaN(from?.getTime()) || Number.isNaN(to?.getTime()) || from > to) {
    throw new Error('RFP_INTAKE_REPLAY must be YYYY-MM-DD:YYYY-MM-DD, oldest day first.');
  }
  return { from, to };
}

export async function runHigherGovIntake() {
  const config = await loadHigherGovConfig();
  const replay = intakeReplayRange();
  const fullBackfill = !replay && ['1', 'true', 'yes', 'full'].includes(String(process.env.RFP_FULL_BACKFILL || '').toLowerCase());
  const backfillDays = Number.parseInt(process.env.RFP_BACKFILL_DAYS || '30', 10) || 30;
  if (replay) process.stderr.write(`[weekly-rfp] intake replay ${formatUtcDate(replay.from)} to ${formatUtcDate(replay.to)}: intake state and seen list are left unchanged\n`);
  if (fullBackfill) {
    await resetHigherGovIntakeState();
  }
  const state = (await loadHigherGovState()) || {
    schemaVersion: 1,
    searchId: config.searchId,
    highWaterCapturedDate: null,
    quota: { month: isoDate().slice(0, 7), recordsFetched: 0, totalFetched: 0, history: [] },
    days: {},
  };
  await clearPortalCandidatesCache();
  const seenVersions = fullBackfill || replay ? new Set() : await loadHigherGovSeenSet();
  const usedSlugs = new Set();
  const safetyLag = Number(config.safetyLagDays || 1);
  const endDate = replay ? replay.to : addUtcDays(utcToday(), -safetyLag);
  const startDate = replay ? replay.from : fullBackfill
    ? addUtcDays(endDate, -Math.max(backfillDays - 1, 0))
    : (state.highWaterCapturedDate ? addUtcDays(new Date(`${state.highWaterCapturedDate}T00:00:00Z`), 1) : addUtcDays(endDate, -6));
  const daysFetched = [];
  let current = startDate;
  let totalPass = 0;
  let totalKilled = 0;
  let totalDupes = 0;
  let totalFetched = 0;
  // Listings the prefilter drops never become candidates; the weekly audit still lists them.
  const dropped = [];
  // Days HigherGov still failed on after every retry. The run carries on with the other
  // days. The intake state stops moving at the first of these, so next week's run starts
  // there again; the seen list keeps the later days' listings from becoming candidates twice.
  const skippedDays = [];

  await fs.mkdir(PORTAL_CANDIDATES_DIR, { recursive: true });

  while (current <= endDate) {
    const day = formatUtcDate(current);
    daysFetched.push(day);
    const dr = await getHigherGovDayRecords(config, day);
    totalFetched += dr.fetched;
    if (dr.error) {
      skippedDays.push({ day, served: dr.served, error: dr.error.message.slice(0, 200) });
      process.stderr.write(`[weekly-rfp] intake day ${day} skipped after retries (${dr.served} listing(s) read before the failure); next week's run will fetch it again: ${dr.error.message.slice(0, 200)}\n`);
    } else {
      process.stderr.write(`[weekly-rfp] intake day ${day} done: ${dr.served} served / ${dr.count ?? 'unknown'} total\n`);
    }
    for (const record of dr.records) {
      const versionKey = normalizeText(recordString(record, 'version_key'));
      if (versionKey && seenVersions.has(versionKey)) {
        totalDupes += 1;
        continue;
      }
      const prefilter = getHigherGovPrefilter(record, config);
      const title = recordString(record, 'title') || 'untitled';
      if (!prefilter.pass) {
        totalKilled += 1;
        if (versionKey) seenVersions.add(versionKey);
        dropped.push({
          versionKey, oppKey: recordString(record, 'opp_key'), title, agency: getTextField(recordField(record, 'agency')),
          state: recordString(record, 'pop_state'), captured: recordString(record, 'captured_date'), due: recordString(record, 'due_date'),
          links: { highergov: recordString(record, 'path'), posting: recordString(record, 'source_path') },
          listingText: [recordString(record, 'ai_summary'), recordString(record, 'description_text')].map(normalizeText).filter(Boolean).join('\n\n') || null,
          killReason: prefilter.killReason, daysUntilDue: prefilter.daysUntilDue,
          oppType: recordString(record, 'opp_type'), setAside: recordString(record, 'set_aside'),
        });
        continue;
      }
      const slug = await getOrCreateUniqueHigherGovSlug(title, new Set(), usedSlugs);
      const candidateDir = path.join(PORTAL_CANDIDATES_DIR, slug);
      await fs.mkdir(candidateDir, { recursive: true });
      const candidatePath = path.join(candidateDir, 'candidate.md');
      const content = buildHigherGovCandidateContent(record, prefilter, slug);
      await fs.writeFile(candidatePath, content, 'utf8');
      totalPass += 1;
      if (versionKey) {
        seenVersions.add(versionKey);
        if (!replay) await appendHigherGovSeenRow(versionKey, recordString(record, 'opp_key'), recordString(record, 'captured_date')).catch(() => null);
      }
    }
    if (dr.fullyDrained && !replay && !skippedDays.length) {
      state.days[day] = { fetched: dr.served, count: dr.count };
      state.highWaterCapturedDate = day;
      state.searchId = config.searchId;
      await saveHigherGovState(state);
    }
    current = addUtcDays(current, 1);
  }

  // Every day failed: HigherGov is down, not flaky. Stop here so the wrapper sends its
  // "didn't finish" notice instead of a Friday email that says no RFPs came in.
  if (daysFetched.length && skippedDays.length === daysFetched.length) {
    throw new Error(`HigherGov intake failed on every day from ${daysFetched[0]} to ${daysFetched.at(-1)}: ${skippedDays.at(-1).error}`);
  }

  return {
    skippedDays,
    pass: totalPass,
    killed: totalKilled,
    dropped,
    dupes: totalDupes,
    fetched: totalFetched,
    state,
    daysFetched,
    startDate: formatUtcDate(startDate),
    endDate: formatUtcDate(endDate),
  };
}

async function loadFavorableRfpFolders({ gog } = {}) {
  if (loadFavorableRfpFolders.cache) return loadFavorableRfpFolders.cache;
  // A failed listing reads as "no folders": the run then makes a new folder (possibly a
  // duplicate) rather than skipping the RFP's documents, so the failure is logged here.
  const rows = await driveSearchRaw("mimeType = 'application/vnd.google-apps.folder' and trashed = false", {
    parent: FAVORABLE_RFP_ROOT_FOLDER_ID,
    max: 200,
    gog,
  }).catch((error) => {
    process.stderr.write(`[weekly-rfp] drive folder listing failed: ${error?.message || error}\n`);
    return [];
  });
  loadFavorableRfpFolders.cache = rows
    .filter((row) => normalizeText(row.TYPE || row.Type || row.type || '').toLowerCase() === 'folder')
    .map((row) => ({
      id: normalizeText(row.ID || row.Id || row.id || ''),
      name: normalizeText(row.NAME || row.Name || row.name || ''),
      normalized: normalizeSearchText(row.NAME || row.Name || row.name || ''),
    }))
    .filter((row) => row.id && row.name);
  return loadFavorableRfpFolders.cache;
}

function buildRfpFolderAliases(issuer = '', title = '', slug = '') {
  const aliases = [
    slug,
    title,
    normalizeRfpCore(title),
    removeGenericRfpWords(title),
    issuer ? `${issuer} - ${title}` : '',
    issuer,
  ]
    .map((value) => sanitizeDriveName(value || ''))
    .map((value) => normalizeSearchText(value))
    .filter(Boolean);

  return [...new Set(aliases)];
}

/**
 * The new folder's ID from `gog drive mkdir --plain`, which prints tab-separated lines:
 * "id\t<folder id>", "name\t<name>", then "link\t<url>" when Drive returns one (gogcli
 * v0.33.0). '' when there is no such line.
 */
export function mkdirFolderId(output = '') {
  const line = String(output).split('\n').map((value) => value.trim()).find((value) => value.startsWith('id\t'));
  const id = line ? line.slice(3).trim() : '';
  return /^[A-Za-z0-9_-]{10,}$/.test(id) ? id : '';
}

/** Lets tests drop the cached folder list between cases; the weekly run never needs it. */
export function resetRfpFolderCache() {
  loadFavorableRfpFolders.cache = null;
}

// `gog` runs the Drive commands; tests pass a fake that records calls and returns gog's text.
export async function resolveRfpFolderId(issuer, title, slug = '', { gog = (args) => runJson('gog', args, { timeoutMs: 120000 }) } = {}) {
  const aliases = buildRfpFolderAliases(issuer, title, slug);
  const desiredName = sanitizeDriveName(slug || normalizeRfpCore(title) || removeGenericRfpWords(title) || title || `${issuer || 'Unknown organization'} - ${title}`);
  const desiredNormalized = normalizeSearchText(desiredName);
  const folders = await loadFavorableRfpFolders({ gog });
  const existing = folders.find((folder) => {
    if (!folder.normalized) return false;
    if (folder.normalized === desiredNormalized || desiredNormalized.includes(folder.normalized) || folder.normalized.includes(desiredNormalized)) {
      return true;
    }
    return aliases.some((alias) => alias === folder.normalized || alias.includes(folder.normalized) || folder.normalized.includes(alias));
  });
  if (existing) {
    return existing.id;
  }

  // Use the ID mkdir prints. Listing the parent again right after creating a folder can miss
  // it (November 6, 2026: the City of Chandler folder was created, the re-list didn't show it,
  // and its documents were never uploaded), so the re-list is only a fallback for when mkdir
  // failed or printed no ID, for example a timeout after Drive had already made the folder.
  const mkdirOutput = await gog(['-a', 'isa@seamgen.com', 'drive', 'mkdir', desiredName, '--parent', FAVORABLE_RFP_ROOT_FOLDER_ID, '--plain'])
    .catch((error) => {
      process.stderr.write(`[weekly-rfp] drive mkdir failed for ${desiredName}: ${error?.message || error}\n`);
      return '';
    });
  const madeId = mkdirFolderId(mkdirOutput);
  if (madeId) {
    loadFavorableRfpFolders.cache?.push({ id: madeId, name: desiredName, normalized: desiredNormalized });
    return madeId;
  }
  if (mkdirOutput) process.stderr.write(`[weekly-rfp] drive mkdir printed no folder ID for ${desiredName}; listing the parent again\n`);
  loadFavorableRfpFolders.cache = null;
  const refreshed = await loadFavorableRfpFolders({ gog });
  const created = refreshed.find((folder) => {
    if (!folder.normalized) return false;
    if (folder.normalized === desiredNormalized || folder.name === desiredName) return true;
    return aliases.some((alias) => alias === folder.normalized || alias.includes(folder.normalized) || folder.normalized.includes(alias));
  });
  return created?.id || '';
}

const defaultGog = (args) => runJson('gog', args, { timeoutMs: 120000 });

async function folderHasFile(folderId, fileName, { gog = defaultGog } = {}) {
  const rows = await driveSearchRaw(`name = '${String(fileName || '').replaceAll("'", "\\'")}' and trashed = false`, {
    parent: folderId,
    max: 20,
    gog,
  }).catch(() => []);
  return rows.some((row) => normalizeText(row.NAME || row.Name || row.name || '') === normalizeText(fileName));
}

// Uploads one file unless a file of that name is already in the folder. Never replaces or
// deletes anything in Drive, so a re-issued document needs a new name to reach it.
export async function copyLocalFileToFolder(localPath, folderId, { gog = defaultGog } = {}) {
  const targetName = path.basename(localPath);
  const exists = await folderHasFile(folderId, targetName, { gog }).catch(() => false);
  if (exists) {
    return { copied: false, reason: 'File already exists in destination folder.' };
  }
  await gog(['-a', 'isa@seamgen.com', 'drive', 'upload', localPath, '--name', targetName, '--parent', folderId, '--no-input']);
  return { copied: true, folderId, fileName: targetName };
}

// Only the agency's documents go to Drive. Files starting with "_" (the document manifest)
// or "." are Seamgen's own tracking and working files; until November 17, 2026 the Friday
// job uploaded the manifests too.
export const isAgencyDocument = (fileName) => Boolean(fileName) && !fileName.startsWith('_') && !fileName.startsWith('.');

async function ensureRfpDriveFolder(issuer, title, slug = '') {
  const folderId = await resolveRfpFolderId(issuer, title, slug);
  if (!folderId) {
    return { created: false, copied: false, reason: 'Could not resolve destination folder.' };
  }
  return { created: true, folderId, folderUrl: driveFolderUrl(folderId) };
}

// Uploads the agency documents in the RFP's resources/ that the Drive folder doesn't have
// yet. `uploaded` and `failed` list file names, for the Tuesday refresh's message.
export async function mirrorLocalResourcesToDrive(folderId, slug, { gog = defaultGog, resourcesDir = '', log = '[weekly-rfp]' } = {}) {
  resourcesDir = resourcesDir || await findLocalResourcesDir(slug);
  if (!resourcesDir) {
    return { mirrored: 0, uploaded: [], failed: [], reason: 'No local resources folder found.' };
  }
  const files = (await listFilesRecursive(resourcesDir)).filter((filePath) => isAgencyDocument(path.basename(filePath)));
  const uploaded = [];
  const failed = [];
  for (const filePath of files) {
    const fileName = path.basename(filePath);
    const result = await copyLocalFileToFolder(filePath, folderId, { gog }).catch((error) => ({
      copied: false,
      failed: true,
      reason: error?.message || 'Drive upload failed.',
    }));
    if (result.copied) uploaded.push(fileName);
    else if (result.failed) {
      failed.push(fileName);
      process.stderr.write(`${log} drive upload failed for ${fileName}: ${result.reason}\n`);
    }
  }
  return { mirrored: uploaded.length, uploaded, failed, resourcesDir };
}

async function downloadDriveFile(fileId, outputPath) {
  await runJson('gog', ['-a', 'isa@seamgen.com', 'drive', 'download', fileId, '--out', outputPath, '--overwrite'], { timeoutMs: 120000 });
  return outputPath;
}

async function loadQualificationEvidence(slug, fallbackText = '', options = {}) {
  if (!loadQualificationEvidence.cache) {
    loadQualificationEvidence.cache = new Map();
  }
  const cacheKey = `${slug}::${normalizeText(options.resourcesDir || '')}`;
  if (!options.forceRefresh && loadQualificationEvidence.cache.has(cacheKey)) {
    return loadQualificationEvidence.cache.get(cacheKey);
  }

  const resourcesDir = options.resourcesDir || await findLocalResourcesDir(slug);
  if (!resourcesDir) {
    const evidence = { text: fallbackText, source: 'metadata-fallback', docsFound: 0 };
    loadQualificationEvidence.cache.set(cacheKey, evidence);
    return evidence;
  }

  const files = await listFilesRecursive(resourcesDir).catch(() => []);
  const usableFiles = files.filter((file) => {
    const ext = path.extname(file).toLowerCase();
    return ['.pdf', '.docx', '.txt', '.md', '.html', '.htm'].includes(ext);
  });

  const parts = [];
  for (const filePath of usableFiles) {
    const { text: extracted } = await extractDocumentText(filePath);
    if (!normalizeText(extracted)) continue;
    parts.push(`## ${path.relative(resourcesDir, filePath)}\n${extracted}`);
  }

  const evidence = {
    text: parts.join('\n\n').trim() || fallbackText,
    source: parts.length ? 'docs' : 'metadata-fallback',
    docsFound: parts.length,
  };
  loadQualificationEvidence.cache.set(cacheKey, evidence);
  return evidence;
}

function invalidateQualificationEvidenceCache(slug, resourcesDir = '') {
  if (!loadQualificationEvidence.cache) return;
  const suffix = `::${normalizeText(resourcesDir || '')}`;
  for (const key of [...loadQualificationEvidence.cache.keys()]) {
    if (key === slug || key.startsWith(`${slug}::`) || (suffix !== '::' && key === `${slug}${suffix}`)) {
      loadQualificationEvidence.cache.delete(key);
    }
  }
}

function firstMatch(text, patterns) {
  for (const pattern of patterns) {
    const match = text.match(pattern);
    if (match) return normalizeText(match[0]);
  }
  return '';
}

function extractIssuer(text = '', title = '') {
  const source = `${title}\n${text}`;
  const patterns = [
    /(?:^|[.\n])\s*(?:description:\s*)?(?:the\s+)?([A-Z][^.!?\n]{3,160}?)\s+(?:hereby\s+issues|is\s+hereby\s+issuing|is\s+issuing|is\s+soliciting|is\s+seeking|seeks|solicits|invites|inviting)\b/mi,
    /(?:^|[.\n])\s*(?:issued\s+by|on\s+behalf\s+of)\s+(?:the\s+)?([A-Z][^.!?\n]{3,160}?)\b/mi,
    /(?:^|[.\n])\s*(?:the\s+)?([A-Z][^.!?\n]{3,160}?)\s+(?:hereby\s+issues|is\s+soliciting|is\s+seeking)\s+(?:competitive\s+)?proposals?/mi,
  ];

  for (const pattern of patterns) {
    const match = source.match(pattern);
    if (!match) continue;
    const cleaned = cleanIssuerName(match[1]);
    if (cleaned && cleaned.length >= 3) return cleaned;
  }

  return '';
}

function daysBetween(left = '', right = '') {
  const leftDate = new Date(left);
  const rightDate = new Date(right);
  if (Number.isNaN(leftDate.getTime()) || Number.isNaN(rightDate.getTime())) return null;
  return Math.round((leftDate - rightDate) / 86400000);
}

function extractContractValue(text = '') {
  const lines = String(text || '')
    .replace(/\r/g, '\n')
    .split('\n')
    .map((line) => normalizeText(line))
    .filter(Boolean);

  const keywordPatterns = /contract value|contract amount|estimated value|estimated budget|budget|price|cost|amount|not-to-exceed|nte/i;
  const currencyPatterns = [
    /\$\s*\d[\d,]*(?:\.\d+)?(?:\s*(?:k|m|million))?/i,
    /\bUSD\s*\d[\d,]*(?:\.\d+)?(?:\s*(?:k|m|million))?/i,
  ];

  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    if (!keywordPatterns.test(line)) continue;
    const window = [line, lines[index + 1] || ''].filter(Boolean).join(' ');
    for (const pattern of currencyPatterns) {
      const match = window.match(pattern);
      if (match) return normalizeText(match[0]);
    }
  }

  return 'not stated';
}

export async function scoreMetadataCandidate(candidate, runDate, outage) {
  const metadataText = buildMetadataText(candidate);
  const known = value => Boolean(normalizeText(value)) && !/^(unknown|n\/a|tbd)$/i.test(normalizeText(value));
  const enoughMetadata = normalizeText(metadataText).length >= 120
    || normalizeText(candidate?.frontmatter?.ai_summary || '').length >= 80
    || normalizeText(candidate?.frontmatter?.description_text || '').length >= 80
    || known(candidate?.frontmatter?.due_date)
    || known(candidate?.frontmatter?.val_est_low);

  if (!enoughMetadata) {
    return {
      status: 'insufficient-metadata',
      score: null,
      text: metadataText,
      preview: unscoredRfp({ candidate, phase: 'preliminary', assessment: createAssessmentContext({ runDate }) }, 'Insufficient metadata.'),
      evidenceSource: 'metadata-only',
    };
  }

  const preview = await scoreCandidateFromText({ candidate, phase: 'preliminary', runDate, outage });
  return {
    status: 'preliminary-below-threshold',
    score: Number.isFinite(preview.score) ? preview.score : null,
    text: metadataText,
    preview,
    evidenceSource: 'metadata-only',
  };
}

async function materializeCandidateDocuments({ candidate, config, resourcesDir, apiKey, forceFetch = false }) {
  const frontmatter = candidate.frontmatter || {};
  const versionKey = normalizeText(frontmatter.version_key || '');
  const oppKey = normalizeText(frontmatter.opp_key || '');
  const capturedDate = normalizeText(frontmatter.captured_date || '');
  const lookup = await lookupOpportunityRecord({
    apiKey,
    searchId: config.searchId,
    sourceType: config.sourceType,
    capturedDate,
    versionKey,
    oppKey,
  }).catch((error) => ({ __error: error }));
  if (lookup.__error) {
    return {
      status: 'failed',
      manifest: null,
      resourcesDir,
      reason: lookup.__error?.message || 'HigherGov opportunity lookup failed.',
    };
  }
  if (!lookup.record) {
    return {
      status: 'failed',
      manifest: null,
      resourcesDir,
      reason: 'Could not rehydrate the live HigherGov opportunity record from the stored stable keys.',
    };
  }

  const liveRecord = lookup.record;
  const documentPath = normalizeText(liveRecord.document_path || '');
  if (!documentPath) {
    return {
      status: 'access-blocked',
      manifest: null,
      resourcesDir,
      reason: 'The live HigherGov opportunity record did not expose a document_path.',
    };
  }

  const documentRecords = await listDocumentRecords({ apiKey, documentPath }).catch((error) => {
    return { __error: error };
  });
  if (documentRecords && documentRecords.__error) {
    return {
      status: 'failed',
      manifest: null,
      resourcesDir,
      reason: documentRecords.__error?.message || 'HigherGov document lookup failed.',
    };
  }
  if (!Array.isArray(documentRecords) || !documentRecords.length) {
    return {
      status: 'document-list-empty',
      manifest: null,
      resourcesDir,
      reason: 'HigherGov returned no document records for the live document_path.',
    };
  }

  await fs.mkdir(resourcesDir, { recursive: true });
  const documents = [];
  for (let i = 0; i < documentRecords.length; i += 1) {
    const row = await saveDocumentRecord({
      apiKey,
      record: documentRecords[i],
      resourcesDir,
      index: i,
    }).catch((error) => ({
      source_document_id: normalizeText(documentRecords[i]?.id || documentRecords[i]?.document_id || ''),
      source_file_name: normalizeText(documentRecords[i]?.file_name || documentRecords[i]?.name || documentRecords[i]?.title || ''),
      local_file_name: '',
      local_path: '',
      content_type: '',
      size_bytes: 0,
      role: 'other',
      required: false,
      priority: 0,
      downloaded: false,
      extracted: false,
      extracted_text_chars: 0,
      hash: '',
      document_status: 'failed',
      reason: error?.message || 'download failed',
    }));
    documents.push(row);
  }

  const manifest = {
    candidate_slug: candidate.slug,
    candidate_title: candidate.title,
    version_key: versionKey,
    opp_key: oppKey,
    captured_date: capturedDate,
    highergov_page: normalizeText(liveRecord.path || frontmatter.source_url || ''),
    source_path: normalizeText(liveRecord.source_path || frontmatter.solicitation_url || ''),
    fetched_utc: new Date().toISOString(),
    documents,
  };

  return {
    status: 'downloaded',
    manifest,
    resourcesDir,
    liveRecord,
    documentRecords,
  };
}

// `cache` keeps each file's extraction by path and hash, so adding the agency posting's
// files and reading the set again doesn't re-read (or re-OCR, up to 10 minutes a file) the
// HigherGov ones. `rfp` ({ number, title }) checks posting files are for this RFP.
export async function extractManifestEvidence(manifest, resourcesDir, { cache = null, rfp = null } = {}) {
  const rows = Array.isArray(manifest?.documents) ? manifest.documents : [];
  const documents = [];
  let primaryDocument = null;
  for (const row of rows) {
    if (!row?.downloaded || !row.local_path) continue;
    const key = `${row.local_path}\n${row.hash || ''}`;
    const extraction = cache?.get(key) || await extractDocumentText(row.local_path);
    cache?.set(key, extraction);
    const text = extraction.text;
    row.extracted = Boolean(normalizeText(text));
    row.extracted_text_chars = text.length;
    // Kept on the manifest so a reader can tell OCR text, which can misread dates
    // and amounts, from text taken straight from the file.
    row.extraction_method = extraction.method;
    row.extraction_status = extraction.status;
    row.ocr_pages = extraction.ocrPages;
    row.document_status = row.extracted ? 'downloaded and extracted' : 'downloaded but unsupported';
    if (!row.extracted) continue;
    // Re-classify with the text: agencies often name the RFP after the project.
    Object.assign(row, classifyDocumentRecord({ file_name: row.source_file_name || row.local_file_name, text }));
    // A file linked from inside the RFP is extra evidence: never the solicitation, never
    // required, so it can't change whether the set is complete (fetchLinkedDocuments).
    if (row.source === 'linked') Object.assign(row, { role: row.role === 'solicitation' ? 'requirements' : row.role, required: false });
    // A city's bid board lists every open bid's files. One that isn't about this RFP is kept
    // on the manifest but never scored and never stands in for its solicitation.
    if (row.match_required) {
      row.match = rfp && postingRowMatchesRfp(text, rfp) ? 'matched' : 'unmatched';
      if (row.match === 'unmatched') {
        Object.assign(row, { role: 'other', required: false, priority: 0 });
        continue;
      }
    }
    // layoutText (PDFs only) is for the deadline check; the scorer reads text.
    documents.push({ file: row.local_file_name || row.source_file_name, text, ...(extraction.layoutText ? { layoutText: extraction.layoutText } : {}) });
    if (!primaryDocument && row.role === 'solicitation') primaryDocument = row;
  }
  const completeness = evaluateDocumentCompleteness({ manifest: rows });
  return {
    manifest: { ...manifest, resources_dir: resourcesDir, extracted_docs: documents.length, primary_document: primaryDocument, completeness, documents: rows },
    evidenceText: documents.map((doc) => `## ${doc.file}\n${doc.text}`).join('\n\n'),
    documents,
    completeness,
  };
}

/**
 * True when the agency's posting is worth trying: HigherGov returned no documents, or
 * returned files without a readable solicitation (a portal summary, a template, drawings).
 * A HigherGov outage ('failed') is not a reason, and a set whose solicitation was read but
 * a scope file is missing is not covered yet.
 */
export function postingNeeded(status, extracted) {
  if (['document-list-empty', 'access-blocked'].includes(status)) return true;
  if (status !== 'downloaded' || !extracted) return false;
  const { completeness, manifest } = extracted;
  return !completeness.complete
    && (completeness.status === 'access-blocked' || (completeness.status === 'partial-documents' && !manifest.primary_document));
}

// A manifest for an RFP whose only documents came from its agency posting.
function postingManifestBase(candidate) {
  const frontmatter = candidate.frontmatter || {};
  return {
    candidate_slug: candidate.slug,
    candidate_title: candidate.title,
    version_key: normalizeText(frontmatter.version_key || ''),
    opp_key: normalizeText(frontmatter.opp_key || ''),
    captured_date: normalizeText(frontmatter.captured_date || ''),
    highergov_page: normalizeText(frontmatter.source_url || ''),
    source_path: normalizeText(frontmatter.solicitation_url || ''),
    fetched_utc: new Date().toISOString(),
    documents: [],
  };
}

async function runIsolatedDocumentFlowTest() {
  const candidateSlug = getTestCandidateSlug();
  const candidateFiles = await loadPortalCandidates();
  const candidatePath = candidateFiles.find((file) => path.basename(path.dirname(file)) === candidateSlug);
  if (!candidatePath) {
    throw new Error(`Could not find candidate.md for slug ${candidateSlug}`);
  }
  const candidate = await readPortalCandidate(candidatePath);
  const config = await loadHigherGovConfig();
  const apiKey = getHigherGovApiKey();
  const runDate = isoDate(process.env.RFP_RUN_DATE || new Date());
  const preliminary = await scoreMetadataCandidate(candidate, runDate);
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), `rfp-test-${candidate.slug}-`));
  const resourcesDir = path.join(tempDir, 'resources');
  await fs.mkdir(resourcesDir, { recursive: true });
  if (!shouldFetchDocuments(preliminary.preview)) {
    return { candidateSlug: candidate.slug, runDate, tempDir, preliminary,
      documentFlow: { status: 'skipped-preliminary', reason: `No eligible validated preliminary score at or above ${DOCUMENT_FETCH_THRESHOLD}.` }, final: null };
  }
  const documentFlow = await materializeCandidateDocuments({
    candidate,
    config,
    resourcesDir,
    apiKey,
    forceFetch: true,
  });
  if (documentFlow.status !== 'downloaded') {
    return {
      candidateSlug: candidate.slug,
      runDate,
      tempDir,
      preliminary,
      documentFlow,
      final: null,
    };
  }

  invalidateQualificationEvidenceCache(candidate.slug, resourcesDir);
  const extracted = await extractManifestEvidence(documentFlow.manifest, resourcesDir);
  const finalText = extracted.completeness.complete ? extracted.evidenceText : '';
  const final = finalText
    ? await scoreCandidateFromText({ candidate, runDate, documents: extracted.documents, completeness: extracted.completeness })
    : null;
  return {
    candidateSlug: candidate.slug,
    runDate,
    tempDir,
    preliminary,
    documentFlow,
    extracted,
    final,
  };
}

async function main() {
  const runDate = isoDate(process.env.RFP_RUN_DATE || new Date());
  process.stderr.write(`[weekly-rfp] start ${runDate}\n`);
  if (TEST_MODE) {
    process.stderr.write(`[weekly-rfp] test mode enabled - skipping intake and using isolated document flow\n`);
    const result = await runIsolatedDocumentFlowTest();
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    return;
  }

  const intake = await runHigherGovIntake();
  process.stderr.write(`[weekly-rfp] intake done: ${intake.pass} pass, ${intake.fetched} fetched across ${intake.daysFetched.length} day(s)${intake.skippedDays.length ? `; skipped ${intake.skippedDays.map((skip) => skip.day).join(', ')}` : ''}\n`);
  const candidatePaths = await loadPortalCandidates().catch(() => []);
  process.stderr.write(`[weekly-rfp] candidates on disk: ${candidatePaths.length}\n`);

  const week = reportWeek(runDate);
  const auditRun = { date: runDate, week };
  const audit = await createAuditLog({ dir: path.join(REPORT_DIR, 'audit'), run: auditRun });
  if (audit.file) process.stderr.write(`[weekly-rfp] audit file: ${audit.file}\n`);
  for (const listing of intake.dropped || []) await audit.append(auditSkippedRecord({ run: auditRun, listing }));
  const entries = [];
  // Loaded once, the first time a Strong Pursue needs it. If HubSpot can't be read the
  // picks simply carry no HubSpot note; a partial list would only make the notes wrong.
  let hubspotDeals = null;
  const getHubSpotDeals = async () => {
    if (hubspotDeals) return hubspotDeals;
    hubspotDeals = await withTimeout(loadHubSpotDeals(), 30000, 'HubSpot deal load').catch((error) => {
      process.stderr.write(`[weekly-rfp] HubSpot not checked this week: ${error.message}\n`);
      return [];
    });
    process.stderr.write(`[weekly-rfp] HubSpot deals loaded: ${hubspotDeals.length}\n`);
    return hubspotDeals;
  };
  // The first title scored for each RFP, so a duplicate's audit line can name it: by agency
  // and title before scoring, and by solicitationKeys once the documents are read.
  const seenRfpKeys = new Map();
  const seenSolicitations = new Map();
  // RFPs someone moved to Shortlisted, Building or Submitted, by opp_key. A new version
  // of one is listed once in the report's inProgress list, not scored, downloaded or picked.
  const inProgress = await scanRfpsInProgress({ workspace: WORKSPACE }).catch((error) => {
    process.stderr.write(`[weekly-rfp] could not read the RFPs in progress: ${error.message}\n`);
    return { byOpp: new Map(), keyless: [] };
  });
  const inProgressEntries = [];
  const apiKey = getHigherGovApiKey();
  const config = await loadHigherGovConfig();
  // Shared by every scoring call below, so a model outage pauses the run once instead
  // of failing each remaining RFP.
  const outage = createModelOutageGuard();
  // Shared by every agency-posting request: per-site spacing and a cap on the run's time.
  const postingBudget = createPostingBudget();
  // Its own budget for linked files, so the two steps never use up each other's time.
  const linkedBudget = createPostingBudget({ maxRfps: 40 });

  for (let i = 0; i < candidatePaths.length; i += 1) {
    const candidatePath = candidatePaths[i];
    const candidate = await readPortalCandidate(candidatePath).catch(() => null);
    if (!candidate) continue;
    const { slug, title: frontTitle, issuer: frontIssuer } = candidate;
    const title = cleanName(frontTitle || slug);
    const issuer = cleanName(frontIssuer || '');
    const rfpKey = buildRfpKey(title, issuer);
    const skippedListing = () => ({
      slug, versionKey: candidate.frontmatter?.version_key, oppKey: candidate.frontmatter?.opp_key, title, agency: issuer,
      captured: candidate.frontmatter?.captured_date, due: candidate.frontmatter?.due_date,
      links: { highergov: candidate.sourceUrl || '', posting: candidate.portalUrl || '' }, listingText: intakeText(candidate.body) || null,
    });
    // The same RFP posted twice is scored once. This check used to run after the listing
    // was scored, so each duplicate cost a model call whose answer was thrown away.
    if (rfpKey && seenRfpKeys.has(rfpKey)) {
      await audit.append(auditSkippedRecord({ run: auditRun, duplicateOf: seenRfpKeys.get(rfpKey), listing: skippedListing() }));
      continue;
    }
    if (rfpKey) seenRfpKeys.set(rfpKey, title);
    const oppKey = normalizeText(candidate.frontmatter?.opp_key || '');
    let worked = oppKey ? inProgress.byOpp.get(oppKey) : null;
    let matchedBy = null;
    // A forwarded RFP's listing reaching HigherGov: recognize it, and keep its keys so the
    // Tuesday check follows it from now on.
    if (!worked && oppKey && inProgress.keyless.length) {
      const match = matchKeylessRfp({ title, agency: issuer, text: candidate.body || '' }, inProgress.keyless);
      if (match) {
        worked = match.rfp;
        matchedBy = match.rule;
        await adoptHigherGovKeys(match.rfp.dir, { slug: match.rfp.slug, oppKey, versionKey: normalizeText(candidate.frontmatter?.version_key || ''),
          dueDate: normalizeText(candidate.frontmatter?.due_date || ''), captured: normalizeText(candidate.frontmatter?.captured_date || ''),
          rule: match.rule, listingTitle: title }).catch((error) => process.stderr.write(`[weekly-rfp] could not save HigherGov keys for ${match.rfp.slug}: ${error.message}\n`));
        inProgress.byOpp.set(oppKey, match.rfp);
        inProgress.keyless = inProgress.keyless.filter((rfp) => rfp !== match.rfp);
      }
    }
    if (worked) {
      const links = { highergov: candidate.sourceUrl || '', posting: candidate.portalUrl || '' };
      inProgressEntries.push({ slug: worked.slug, title: worked.title, stage: worked.stage.dir, stageLabel: worked.stage.label,
        versionCaptured: normalizeText(candidate.frontmatter?.captured_date || '') || null, due: normalizeText(candidate.frontmatter?.due_date || '') || null, links,
        ...(matchedBy ? { matchedBy, listingTitle: title } : {}) });
      await audit.append(auditSkippedRecord({ run: auditRun, inProgress: worked, listing: {
        slug, versionKey: candidate.frontmatter?.version_key, oppKey: candidate.frontmatter?.opp_key, title, agency: issuer,
        captured: candidate.frontmatter?.captured_date, due: candidate.frontmatter?.due_date, links, listingText: intakeText(candidate.body) || null,
      } }));
      process.stderr.write(`[weekly-rfp] new version of an RFP in ${worked.stage.label}, not rescored: ${title}\n`);
      continue;
    }
    const preliminary = await scoreMetadataCandidate(candidate, runDate, outage);
    const preliminaryScore = preliminary.score;

    if ((i + 1) % 25 === 0) {
      process.stderr.write(`[weekly-rfp] scored ${i + 1}/${candidatePaths.length} candidates\n`);
    }
    const displayTitle = issuer && !normalizeSearchText(title).includes(normalizeSearchText(issuer))
      ? `${title} — ${issuer}`
      : title;
    // Every RFP ends up as exactly one report entry; rfp-report.mjs decides its tier. Its
    // audit line is written at the same moment, so the audit matches the report.
    const addEntry = async ({ documents = null, ...fields } = {}) => {
      const entry = reportEntry({ candidate: { ...candidate, title, issuer }, preliminary, ...fields });
      entries.push(entry);
      await audit.append(auditRecord({ run: auditRun, entry, candidate, preliminary: preliminary.preview, final: fields.final, documents }));
    };

    await persistCandidateState(candidatePath, preliminaryState(preliminary));
    if (preliminary.status === 'insufficient-metadata') {
      await addEntry();
      continue;
    }

    if (!shouldFetchDocuments(preliminary.preview)) {
      await addEntry();
      continue;
    }

    if (!DOCUMENT_FETCH_ENABLED) {
      await addEntry({ documentStatus: 'fetch-disabled' });
      continue;
    }

    const resourcesDir = await ensureCandidateResourcesDir(slug);
    const fetchResult = await materializeCandidateDocuments({
      candidate,
      config,
      resourcesDir,
      apiKey,
    });

    const rfpMatch = { number: candidate.frontmatter?.rfp_number || '', title };
    const extractionCache = new Map();
    const writeManifest = async (manifest) => {
      await writeDocumentManifestJson(resourcesDir, manifest);
      await writeDocumentManifestMarkdown(resourcesDir, manifest);
    };
    let extracted = null;
    if (fetchResult.status === 'downloaded' && fetchResult.manifest) {
      await writeManifest(fetchResult.manifest);
      invalidateQualificationEvidenceCache(slug, resourcesDir);
      extracted = await extractManifestEvidence(fetchResult.manifest, resourcesDir, { cache: extractionCache, rfp: rfpMatch });
      await writeManifest(extracted.manifest);
    }

    // HigherGov had no documents, or no solicitation: try the agency's own posting. With
    // fetching off, a site the job never requests is still named for the report.
    let posting = null;
    if (postingNeeded(fetchResult.status, extracted)) {
      const highergovRows = extracted?.manifest.documents || [];
      // The posting is extra evidence: anything going wrong there leaves the RFP as HigherGov
      // left it and never stops the run.
      const attempt = POSTING_FETCH_ENABLED
        ? await fetchPostingDocuments({ postingUrl: candidate.portalUrl, highergovRows, resourcesDir, startIndex: highergovRows.length, budget: postingBudget })
          .catch((error) => {
            // The job log gets the error without URLs (a link can carry a token); the audit, a plain reason.
            process.stderr.write(`[rfp-posting] step failed for ${slug}: ${String(error?.message || error).replace(/https?:\/\/\S+/g, '[url]').slice(0, 200)}\n`);
            return { outcome: { ...postingWithoutFetch(candidate.portalUrl), outcome: 'posting-unavailable', reason: 'The posting step failed; see the job log.' }, rows: [] };
          })
        : { outcome: postingWithoutFetch(candidate.portalUrl), rows: [] };
      posting = attempt.outcome;
      if (attempt.rows.length) {
        const base = extracted?.manifest || postingManifestBase(candidate);
        const merged = { ...base, posting, documents: [...(base.documents || []), ...attempt.rows] };
        await writeManifest(merged);
        invalidateQualificationEvidenceCache(slug, resourcesDir);
        extracted = await extractManifestEvidence(merged, resourcesDir, { cache: extractionCache, rfp: rfpMatch });
        posting.skipped.unmatched = extracted.manifest.documents.filter(row => row.match === 'unmatched').length;
      }
      if (extracted) {
        extracted.manifest.posting = posting;
        await writeManifest(extracted.manifest);
      }
      if (POSTING_FETCH_ENABLED) {
        process.stderr.write(`[rfp-posting] ${posting.host || '-'} ${posting.portal || 'unlisted'} ${posting.outcome} listed=${posting.listed} saved=${posting.downloaded}\n`);
      }
    }

    // The same RFP under another listing (solicitationKeys): its documents show it, so it is
    // skipped before linked files are fetched and before the full-text score, and the report
    // has one entry. The first listing that got a usable full-text score is the one kept: its
    // keys are saved only then (below), so a copy whose first listing ended unscored is scored.
    let solicitation = [];
    if (extracted?.completeness.complete) {
      solicitation = solicitationKeys({ manifest: extracted.manifest, documents: extracted.documents,
        state: candidate.frontmatter?.pop_state, due: candidate.frontmatter?.due_date });
      const same = solicitationMatch(solicitation, seenSolicitations, { agency: issuer });
      if (same) {
        // Its files were read, so the audit lists them, and candidate.md says why it has no
        // score instead of looking like a listing still waiting for one.
        await audit.append(auditSkippedRecord({ run: auditRun, duplicateOf: same.title, duplicateBy: same.how, listing: skippedListing(),
          documents: auditDocuments('full-text', extracted.manifest, posting) }));
        await persistCandidateState(candidatePath, { preliminary_score: preliminaryScore, final_score: null, score: null,
          document_status: 'full-text', qualification_status: 'duplicate', status: 'duplicate', duplicate_of: same.slug });
        process.stderr.write(`[weekly-rfp] same RFP as "${same.title}" (${same.how}), not scored again: ${displayTitle}\n`);
        continue;
      }
    }

    // Requirement files the RFP links to from inside its own PDFs (fetchLinkedDocuments). Only
    // a complete set is scored, so only a complete set's links are read. With the flag off, the
    // files it would fetch are still listed in the audit, with no request.
    let linked = null;
    if (extracted?.completeness.complete) {
      const rows = extracted.manifest.documents;
      const attempt = await fetchLinkedDocuments({ rows, postingUrl: candidate.portalUrl, resourcesDir, startIndex: rows.length,
        budget: linkedBudget, enabled: LINKED_FETCH_ENABLED })
        .catch((error) => {
          // Extra evidence only: a failure leaves the set as it was and never stops the run.
          process.stderr.write(`[rfp-linked] step failed for ${slug}: ${String(error?.message || error).replace(/https?:\/\/\S+/g, '[url]').slice(0, 200)}\n`);
          return { linked: null, rows: [] };
        });
      linked = attempt.linked;
      if (attempt.rows.length) {
        const merged = { ...extracted.manifest, documents: [...rows, ...attempt.rows] };
        await writeManifest(merged);
        invalidateQualificationEvidenceCache(slug, resourcesDir);
        extracted = await extractManifestEvidence(merged, resourcesDir, { cache: extractionCache, rfp: rfpMatch });
      }
      if (linked) {
        extracted.manifest.linked = linked;
        await writeManifest(extracted.manifest);
        if (LINKED_FETCH_ENABLED && linked.files.length) {
          process.stderr.write(`[rfp-linked] ${slug} links=${linked.links} chosen=${linked.files.length} saved=${linked.fetched}\n`);
        }
      }
    }

    if (!extracted) {
      await persistCandidateState(candidatePath, {
        preliminary_score: preliminaryScore,
        final_score: null,
        score: null,
        scoring_confidence: 'metadata-only',
        qualification_status: 'provisional',
        document_status: fetchResult.status,
        status: 'provisional',
      });
      await addEntry({ documentStatus: fetchResult.status, posting, documents: auditDocuments(fetchResult.status, fetchResult.manifest, posting) });
      continue;
    }

    const completeness = extracted.completeness;
    if (!completeness.complete) {
      const documentStatus = completeness.status;
      await persistCandidateState(candidatePath, incompleteDocumentsState({ preliminaryScore, documentStatus, resourcesDir }));
      await addEntry({ documentStatus, posting, documents: auditDocuments(documentStatus, extracted.manifest, posting) });
      continue;
    }

    const scoringBundle = await scoreCandidateFromText({ candidate, runDate, documents: extracted.documents, completeness, outage });
    // Usable: a total, or a validated No-bid. An unscored result (model outage, rejected
    // answer, Needs documents) leaves the RFP open for a later copy to be scored.
    if (Number.isFinite(scoringBundle.total) || (scoringBundle.judgments && scoringBundle.recommendation === 'No-bid')) {
      for (const key of solicitation) seenSolicitations.set(key, { title, slug, agency: issuer });
    }
    const documentsRead = auditDocuments('full-text', extracted.manifest, posting, linked);
    await persistValidatedScore(candidatePath, { preliminaryScore, result: scoringBundle,
      manifestPath: path.join(resourcesDir, '_document-manifest.json'), runDate });
    const qualifies = scoringBundle.qualification_status === 'qualified' && Number.isFinite(scoringBundle.total)
      && scoringBundle.total >= FULL_QUALIFY_THRESHOLD;
    if (!qualifies) {
      await addEntry({ final: scoringBundle, documentStatus: 'full-text', posting, linked, documents: documentsRead });
      continue;
    }

    // Already a deal in the RFP pipeline? The pick says so; it is never dropped for it.
    const hubspotDeal = findHubSpotDeal({ title, agency: issuer, number: candidate.frontmatter.rfp_number }, await getHubSpotDeals())?.name || '';
    if (hubspotDeal) process.stderr.write(`[weekly-rfp] already in HubSpot as "${hubspotDeal}": ${displayTitle}\n`);

    process.stderr.write(`[weekly-rfp] qualify ${candidatePaths.length ? `${i + 1}/${candidatePaths.length}` : i + 1}: ${displayTitle}\n`);
    let documentsLink = '';
    if (DELIVERY_PREVIEW) {
      process.stderr.write(`[weekly-rfp] preview mode: Drive folder skipped for ${displayTitle}\n`);
    } else {
      const driveFolder = await withTimeout(
        ensureRfpDriveFolder(issuer, title, slug),
        60000,
        `Drive folder creation for ${displayTitle}`,
      ).catch((error) => ({
        created: false,
        folderId: '',
        folderUrl: '',
        reason: error?.message || 'Could not resolve destination folder.',
      }));
      if (!driveFolder.folderId) {
        process.stderr.write(`[weekly-rfp] drive folder skipped for ${displayTitle}: ${driveFolder.reason || 'unknown reason'}\n`);
      } else {
        process.stderr.write(`[weekly-rfp] drive folder ready for ${displayTitle}\n`);
        const mirrorStatus = await withTimeout(
          mirrorLocalResourcesToDrive(driveFolder.folderId, slug),
          60000,
          `Drive mirroring for ${displayTitle}`,
        ).catch((error) => ({
          mirrored: 0,
          reason: error?.message || 'Drive mirroring failed.',
        }));
        process.stderr.write(`[weekly-rfp] drive mirror for ${displayTitle}: ${mirrorStatus.mirrored || 0} file(s)\n`);
      }
      documentsLink = driveFolder.folderUrl || '';
    }
    await addEntry({ final: scoringBundle, documentStatus: 'full-text', documentsLink, hubspotDeal, posting, linked, documents: documentsRead });
  }

  if (process.env.RFP_REPORT_WEEK_OF) process.stderr.write(`[weekly-rfp] late delivery: counted as week ${week}; deadlines count from ${runDate}\n`);
  // inProgress sits beside the entries, so it is never counted, picked, emailed or posted.
  const results = { ...buildResults({ runDate, week, entries, intake }), inProgress: inProgressEntries };
  const { strong, worth, check, screened } = results.counts;
  process.stderr.write(`[weekly-rfp] qualification complete: ${strong} strong pursue, ${worth} worth a look, ${check} to check, ${screened} screened out\n`);

  const complete = globalThis[writerSymbol] || await createOpenClawJudge().catch(() => null);
  const vibe = vibeFrom(await fs.readFile(path.join(WORKSPACE, 'IDENTITY.md'), 'utf8').catch(() => ''));
  const previous = await fs.readFile(path.join(REPORT_DIR, 'latest.json'), 'utf8').then(JSON.parse).catch(() => null);
  process.stderr.write(`[weekly-rfp] delivering${DELIVERY_PREVIEW ? ' (preview mode: nothing is sent)' : ''}\n`);
  const delivery = await deliverPursueUpdate({ results, complete, vibe, previous });
  process.stderr.write(`[weekly-rfp] email ${delivery.email.status}${delivery.email.reason ? ` (${delivery.email.reason})` : ''}; Telegram ${delivery.telegram.status}\n`);

  const resultsJson = `${JSON.stringify({ ...results, email: delivery.email, telegram: delivery.telegram }, null, 2)}\n`;
  const reportMarkdown = renderMarkdown(results);
  await fs.mkdir(REPORT_DIR, { recursive: true });
  const reportFiles = {
    [`${runDate}.json`]: resultsJson, 'latest.json': resultsJson,
    [`${runDate}.md`]: reportMarkdown, 'latest.md': reportMarkdown,
  };
  if (DELIVERY_PREVIEW && delivery.emailHtml) reportFiles[`${runDate}-email.html`] = delivery.emailHtml;
  if (DELIVERY_PREVIEW && delivery.telegram.text) reportFiles[`${runDate}-telegram.md`] = `${delivery.telegram.text}\n`;
  for (const [name, content] of Object.entries(reportFiles)) await fs.writeFile(path.join(REPORT_DIR, name), content, 'utf8');

  // A failed email is reported in Telegram. If that didn't go out either, fail the run so
  // the cron wrapper's notice tries once more.
  if (delivery.email.status === 'failed' && delivery.telegram.status !== 'sent') process.exitCode = 1;
  process.stdout.write(`${JSON.stringify({
    runDate,
    counts: results.counts,
    reportDir: REPORT_DIR,
    emailStatus: delivery.email.status,
    emailSubject: delivery.email.subject || undefined,
    emailWrittenBy: delivery.email.writtenBy || undefined,
    telegramStatus: delivery.telegram.status,
    telegramSource: delivery.telegram.source || undefined,
  }, null, 2)}\n`);
}

// The gateway refused the connection, so nothing was posted and sending again cannot
// post twice. Any other failure (a timeout, say) may have delivered and is not retried.
const TELEGRAM_GATEWAY_DOWN = /Gateway not reachable|ECONNREFUSED|gateway is draining/i;

// `previous` is latest.json from an earlier run. A pursue email that already went out in
// the same ISO week is not sent again: it goes to Marianne and Sales, so a re-run must not repeat it.
function emailAlreadySent(previous, results) {
  return Boolean(previous && ['sent', 'already-sent'].includes(previous.email?.status)
    && previous.week === results.week && String(previous.runDate).slice(0, 4) === String(results.runDate).slice(0, 4));
}

/**
 * Sends one rendered pursue email from ISA's account. Returns whether gog reported success.
 * The body is passed inline, as the weekly sales report does; gog sends it as HTML.
 */
export function sendPursueMessage(message, { to, cc = [], run = runJson }) {
  return run('gog', ['-a', REPORT_FROM, 'gmail', 'send', '--from', REPORT_FROM, '--to', to.join(','),
    ...(cc.length ? ['--cc', cc.join(',')] : []), '--subject', message.subject, '--body-html', message.html, '--no-input'], { timeoutMs: 120000 })
    .then(() => true).catch(() => false);
}

/**
 * The Friday delivery. With Strong Pursue RFPs, ISA's pursue email goes out first; then the
 * Telegram summary says what actually happened (sent, failed, or nothing to pursue). Preview
 * mode sends nothing and returns the text for the report files. `run` is a parameter so
 * tests can prove what is sent. Returns { email, telegram, emailHtml }.
 */
export async function deliverPursueUpdate({ results, complete, vibe, previous = null, preview = DELIVERY_PREVIEW,
  noTelegram = NO_TELEGRAM, to = RFP_EMAIL_TO, cc = RFP_EMAIL_CC, run = runJson,
  telegramAttempts = 5, telegramRetryMs = 180000, sleep = ms => new Promise(resolve => setTimeout(resolve, ms)) }) {
  const pursue = pursueFacts(results);
  if (pursue.picks.length && emailAlreadySent(previous, results)) {
    return { email: { ...previous.email, status: 'already-sent' }, telegram: { status: 'skipped', reason: "This week's email already went out." }, emailHtml: null };
  }
  const email = { status: 'none', subject: null, to: [], cc: [], picks: pursue.picks.length, writtenBy: null, reason: null, text: null };
  let written = null;
  let message = null;
  if (pursue.picks.length) {
    written = await writePursueEmail(pursue, complete, { vibe });
    message = renderPursueEmail(pursue, written.sentences);
    Object.assign(email, { subject: message.subject, to, cc, writtenBy: written.source, reason: written.reason, text: message.text });
    if (preview) email.status = 'preview';
    else if (!to.length) Object.assign(email, { status: 'failed', reason: 'No recipients are set (RFP_EMAIL_TO).' });
    else {
      const sent = await sendPursueMessage(message, { to, cc, run });
      Object.assign(email, sent ? { status: 'sent', sentAt: new Date().toISOString() } : { status: 'failed', reason: "Gmail didn't accept the email (gog failed)." });
    }
  }

  const facts = telegramFacts(results, pursue, { status: email.status, sentences: written?.sentences });
  const telegramMessage = await writeTelegramMessage(facts, complete, { vibe });
  const telegram = { status: preview ? 'preview' : noTelegram ? 'skipped' : null, source: telegramMessage.source,
    reason: telegramMessage.reason, text: telegramMessage.text };
  if (!telegram.status) {
    // The Telegram send goes through the OpenClaw gateway. On October 9 an OpenClaw update
    // had the gateway down for nine minutes when the run finished, and the one attempt
    // failed. Five attempts three minutes apart cover a twelve-minute restart.
    for (let attempt = 1; ; attempt += 1) {
      const error = await run('openclaw', ['message', 'send', '--channel', 'telegram', '--target', TELEGRAM_TARGET, '--message', telegramMessage.text], { timeoutMs: 45000 })
        .then(() => null, failure => failure || new Error('unknown Telegram error'));
      telegram.attempts = attempt;
      if (!error) {
        telegram.status = 'sent';
        delete telegram.error;
        break;
      }
      telegram.status = `failed (${typeof error?.exitCode === 'number' ? error.exitCode : 1})`;
      telegram.error = normalizeText(error?.stderr || error?.stdout || error?.message || 'unknown Telegram error');
      if (attempt >= telegramAttempts || !TELEGRAM_GATEWAY_DOWN.test(telegram.error)) break;
      process.stderr.write(`[weekly-rfp] Telegram gateway not reachable (attempt ${attempt}/${telegramAttempts}); trying again in ${Math.round(telegramRetryMs / 1000)}s\n`);
      await sleep(telegramRetryMs);
    }
  }
  return { email, telegram, emailHtml: message?.html || null };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main().catch((error) => {
  process.stderr.write(
    `${JSON.stringify(
      {
        name: error?.name || 'Error',
        message: error?.message || String(error),
      },
      null,
      2,
    )}\n`,
  );
  process.exitCode = 1;
});
