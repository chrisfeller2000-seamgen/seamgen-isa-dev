import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { resourcesDirForFetch } from './rfp-folders.mjs';

const WORKSPACE = process.env.WORKSPACE_DIR || '/home/azureuser/.openclaw/workspace';

function normalizeText(value = '') {
  return String(value || '').replace(/\s+/g, ' ').trim();
}

function sanitizeRemoteFilename(value = '') {
  const cleaned = normalizeText(value)
    .replace(/[\/\\:*?"<>|]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return cleaned || 'document';
}

function safeExtension(fileName = '', contentType = '') {
  const ext = path.extname(String(fileName || '')).toLowerCase();
  if (['.pdf', '.docx', '.txt', '.md', '.html', '.htm', '.xlsx'].includes(ext)) {
    return ext;
  }
  const type = String(contentType || '').toLowerCase();
  if (type.includes('pdf')) return '.pdf';
  if (type.includes('wordprocessingml.document')) return '.docx';
  if (type.includes('spreadsheetml.sheet')) return '.xlsx';
  if (type.includes('html')) return '.html';
  if (type.startsWith('text/')) return '.txt';
  return ext || '';
}

function classifyDocumentRecord(record = {}) {
  const name = normalizeText(record.file_name || record.name || record.title || record.description || '').toLowerCase().replace(/[_.-]+/g, ' ');
  const type = normalizeText(record.document_type || record.type || '').toLowerCase();
  const haystack = `${name} ${type}`;
  let role = 'other';
  let required = false;
  let priority = 0;

  if (/\b(addendum|amendment|qa|q&a|questions and answers|errata)\b/.test(haystack)) {
    role = 'addendum';
    required = true;
    priority = 80;
  }
  // Security terms an agency attaches as a separate file: Maryland's GIS RFP linked its
  // "Cybersecurity Guidelines" and TSA its CUI and IT security training clauses (December 11).
  if (/\b(requirement|requirements|spec|specs|scope|statement of work|sow|workbook|mandatory attachment|mandatory form|exhibit|attachment|cybersecurity|security (?:guidelines?|standards?|clauses?|training)|safeguarding)\b/.test(haystack)) {
    role = role === 'addendum' ? role : 'requirements';
    required = true;
    priority = Math.max(priority, 70);
  }
  if (/\b(evaluation|criteria|scoring|rubric)\b/.test(haystack)) {
    role = role === 'addendum' ? role : 'evaluation';
    required = true;
    priority = Math.max(priority, 60);
  }
  // RFO and RFA are what Texas and Pennsylvania call theirs ("Request for Offers", "Request for Application").
  if (role === 'other' && /\b(rfp|rfo|rfa|request for proposals?|request for offers?|request for applications?|solicitation|bid invitation|invitation to bid|request for quotation)\b/.test(haystack)) {
    role = 'solicitation';
    required = true;
    priority = Math.max(priority, 100);
  }
  // Agencies often name the RFP after the project; once text is extracted, an
  // otherwise unclassified file can be recognized as the solicitation by content.
  // Some name the whole RFP "Scope of Work", so a requirements-named file is checked
  // too, unless its name marks it as a part of a larger package.
  const standaloneRequirements = role === 'requirements' && !/\b(attachment|exhibit|appendix|schedule|workbook)\b/.test(haystack);
  if ((role === 'other' || standaloneRequirements) && looksLikeSolicitationText(record.text)) {
    role = 'solicitation';
    required = true;
    priority = 100;
  }
  // An RFP-prefixed rating form or bid-board export is not the RFP itself. An export
  // points to the "actual" or "separate" RFP; a real RFP also tells bidders where to
  // "download the RFP document" and its addenda, so that wording alone does not count.
  if (/rating form|committee rating|bid.board export|bidboard export/.test(haystack)
      || /(?:bid.board export|download (?:the )?(?:actual|separate) rfp|separate rfp (?:pdf|document))/i.test(record.text || '')) {
    role = /rating|evaluation/.test(haystack) ? 'evaluation' : 'other';
    required = role === 'evaluation';
    priority = role === 'evaluation' ? 60 : 0;
  }
  if (/mandatory/.test(haystack) && role === 'other') {
    role = 'mandatory_attachment';
    required = true;
    priority = 50;
  }
  // Bidder forms and contract templates are not scoring requirements. If one cannot be
  // read it is reported, but it does not block an otherwise readable solicitation.
  if (['requirements', 'mandatory_attachment', 'other'].includes(role)
      && /\b(agreement|contract|forms?|price|pricing|cost proposal|signature|certifications?|affidavit|insurance|checklist)\b/.test(haystack)
      && !/\b(scope|statement of work|sow|requirements?|specs?|specifications?)\b/.test(haystack)) {
    role = 'form';
    required = false;
    priority = 20;
  }
  // A signed statement named after the solicitation is still a form: Newport News's OpenGov
  // RFP linked "Byrd_Anti-Lobbying_Certification-_Solicitation_OpenGov.pdf" (December 11).
  // Only a signed statement's own wording counts: an RFP for certification-tracking software
  // is still the RFP.
  if (role === 'solicitation' && /\b(lobbying|non collusion|affidavits?|w ?9|debarment|drug free workplace)\b/.test(haystack)) {
    role = 'form';
    required = false;
    priority = 20;
  }

  return { role, required, priority };
}

// Extracted text counts as a solicitation only when it names itself one, states how or
// when to submit, and describes the work. A short notice that lacks any of these stays
// unrecognized; reading its meaning needs a content review.
// A federal "Area of Interest" names the Commercial Solutions Opening it is issued under
// and tells vendors what they must submit. "Area of interest" alone is not used as a
// name, because GIS documents use it for a place on a map.
const SOLICITATION_TEXT = /request\s+for\s+(?:proposals?|quotations?|qualifications?|offers?|applications?)|invitation\s+(?:to|for)\s+(?:bids?|tenders?)|solicitation\s+(?:no\b|number|#)|commercial\s+solutions\s+opening|\b(?:RFP|RFQ|RFO|RFA|IFB|ITB)\b/i;
const SUBMISSION_TEXT = /\b(?:proposals?|quotes?|quotations?|offers?|responses?|bids?|submissions?|submittals?)\s+(?:must|shall|will|are)\s+be\s+(?:received|submitted|delivered|due)|\b(?:proposals?|quotes?|offers?|responses?|bids?)\s+(?:are\s+)?due\b|\bdue\s+date\b|\bclosing\s+date\b|\bsubmission\s+deadline\b|\bdeadline\s+for\s+(?:submissions?|proposals?|responses?|offers?|quotes?)\b|\b(?:vendors?|offerors?|proposers?|respondents?|bidders?)\s+(?:must|shall)\s+submit\b/i;
const SCOPE_TEXT = /scope\s+of\s+(?:work|services)|statement\s+of\s+work|minimum\s+(?:requirements|qualifications)|evaluation\s+criteria|technical\s+requirements|functional\s+requirements/i;

function looksLikeSolicitationText(text = '') {
  const value = String(text || '');
  return SOLICITATION_TEXT.test(value) && SUBMISSION_TEXT.test(value) && SCOPE_TEXT.test(value);
}

// The RFP's existing folder in whatever tier someone moved it to, else a new one in
// 1-pre-submission (rfp-folders.mjs).
async function ensureCandidateResourcesDir(slug) {
  return resourcesDirForFetch(slug, { workspace: WORKSPACE });
}

const RETRIABLE_STATUSES = [429, 500, 502, 503, 504];

// GET a HigherGov API URL and parse its JSON, retrying HTTP 429/5xx and network failures.
// HigherGov's nginx answers 502 when its app server is slow, which saved-search queries can be.
async function fetchHigherGovJson(url, { label, fetchImpl = fetch, attempts = 3, retryDelayMs = 1500 } = {}) {
  for (let attempt = 1; ; attempt += 1) {
    let error;
    try {
      const response = await fetchImpl(url, { method: 'GET' });
      const text = await response.text();
      if (response.ok) {
        try {
          return JSON.parse(text);
        } catch {
          throw new Error(`HigherGov ${label} returned invalid JSON.`);
        }
      }
      error = new Error(`HigherGov ${label} failed (HTTP ${response.status})`);
      error.status = response.status;
    } catch (fetchError) {
      // fetch rejects with a TypeError on DNS, TLS, and connection failures.
      if (!(fetchError instanceof TypeError)) throw fetchError;
      error = new Error(`HigherGov ${label} failed (network: ${fetchError.cause?.code || fetchError.message})`);
    }
    const retriable = !error.status || RETRIABLE_STATUSES.includes(error.status);
    if (!retriable || attempt >= attempts) throw error;
    await new Promise((resolve) => setTimeout(resolve, retryDelayMs * attempt));
  }
}

function recordMatchesKeys(record, { versionKey, oppKey }) {
  const recordVersionKey = normalizeText(record?.version_key || '');
  const recordOppKey = normalizeText(record?.opp_key || '');
  return Boolean((versionKey && recordVersionKey === versionKey) || (oppKey && recordOppKey === oppKey));
}

async function lookupOpportunityRecord({
  apiKey,
  searchId,
  sourceType,
  capturedDate,
  versionKey = '',
  oppKey = '',
  pageSize = 25,
  maxPages = 50,
  fetchImpl = fetch,
  retryDelayMs,
}) {
  const targetVersionKey = normalizeText(versionKey);
  const targetOppKey = normalizeText(oppKey);
  if (!apiKey) throw new Error('HIGHERGOV_API_KEY is required.');
  if (!targetVersionKey && !targetOppKey) throw new Error('versionKey or oppKey is required.');
  const targets = { versionKey: targetVersionKey, oppKey: targetOppKey };
  const fetchOptions = { label: 'opportunity lookup', fetchImpl, retryDelayMs };

  // Direct key lookups answer in well under a second. Only a record whose key really
  // matches is accepted, so a filter the API ignored falls through to the scan below.
  for (const [param, value] of [['version_key', targetVersionKey], ['opp_key', targetOppKey]]) {
    if (!value) continue;
    const url = new URL('https://www.highergov.com/api-external/opportunity/');
    url.searchParams.set('api_key', apiKey);
    url.searchParams.set(param, value);
    url.searchParams.set('page_size', '10');
    const data = await fetchHigherGovJson(url, fetchOptions);
    const results = Array.isArray(data.results) ? data.results : [];
    const match = results.find((record) => recordMatchesKeys(record, targets));
    if (match) return { record: match, method: param, pageNumber: null, pages: null };
  }

  // Fallback: page through the saved search for the captured day. Slow (20-90 s a page
  // for the SAM half), so it only runs when the direct lookups found nothing.
  if (!searchId || !capturedDate) return { record: null, method: null, pageNumber: null, pages: null };
  for (let pageNumber = 1; pageNumber <= maxPages; pageNumber += 1) {
    const url = new URL('https://www.highergov.com/api-external/opportunity/');
    url.searchParams.set('api_key', apiKey);
    url.searchParams.set('search_id', searchId);
    url.searchParams.set('source_type', sourceType);
    url.searchParams.set('captured_date', capturedDate);
    url.searchParams.set('page_size', String(pageSize));
    url.searchParams.set('page_number', String(pageNumber));

    const data = await fetchHigherGovJson(url, fetchOptions);
    const results = Array.isArray(data.results) ? data.results : [];
    const match = results.find((record) => recordMatchesKeys(record, targets));
    if (match) {
      return { record: match, method: 'search', pageNumber, pages: Number.parseInt(data?.meta?.pagination?.pages || '0', 10) || pageNumber };
    }

    const pages = Number.parseInt(data?.meta?.pagination?.pages || '0', 10) || 0;
    if (pages && pageNumber >= pages) break;
    if (!results.length) break;
  }

  return { record: null, method: null, pageNumber: null, pages: null };
}

/**
 * Every version HigherGov holds of one opportunity, newest capture first. An amendment
 * arrives as a new version with the same opp_key: on November 17, 2026 a check of 15 saved
 * RFPs found one whose November 3 version moved the due date from November 2 to November 30.
 * Both versions shared one document_path, so the document list belongs to the opportunity;
 * the due date has to be read from the newest version.
 */
async function listOpportunityVersions({ apiKey, oppKey, fetchImpl = fetch, retryDelayMs }) {
  const target = normalizeText(oppKey);
  if (!apiKey) throw new Error('HIGHERGOV_API_KEY is required.');
  if (!target) throw new Error('oppKey is required.');
  const url = new URL('https://www.highergov.com/api-external/opportunity/');
  url.searchParams.set('api_key', apiKey);
  url.searchParams.set('opp_key', target);
  url.searchParams.set('page_size', '25');
  const data = await fetchHigherGovJson(url, { label: 'opportunity versions', fetchImpl, retryDelayMs });
  const results = Array.isArray(data.results) ? data.results : [];
  // Only exact matches: a filter the API ignored would return unrelated opportunities.
  return results.filter((record) => normalizeText(record?.opp_key || '') === target)
    .sort((a, b) => String(b.captured_date || '').localeCompare(String(a.captured_date || '')));
}

function documentListUrl(documentPath, apiKey, pageNumber) {
  let url;
  try {
    url = new URL(documentPath, 'https://www.highergov.com');
  } catch {
    throw new Error('HigherGov document_path is not a valid URL.');
  }
  if (url.protocol !== 'https:' || url.hostname !== 'www.highergov.com' || url.port ||
      url.username || url.password || url.pathname !== '/api-external/document/' ||
      !url.searchParams.get('related_key')) {
    throw new Error('HigherGov document_path is not an approved document endpoint.');
  }
  // HigherGov supplies a complete URL, not a related_key value. Refresh its key in memory.
  url.searchParams.set('api_key', apiKey);
  url.searchParams.set('page_size', '50');
  url.searchParams.set('page_number', String(pageNumber));
  return url;
}

async function listDocumentRecords({ apiKey, documentPath, fetchImpl = fetch, retryDelayMs }) {
  if (!apiKey) throw new Error('HIGHERGOV_API_KEY is required.');
  if (!documentPath) throw new Error('documentPath is required.');
  const records = [];
  for (let pageNumber = 1; pageNumber <= 100; pageNumber += 1) {
    const url = documentListUrl(documentPath, apiKey, pageNumber);
    const data = await fetchHigherGovJson(url, { label: 'document lookup', fetchImpl, retryDelayMs });
    if (!Array.isArray(data.results)) {
      throw new Error('HigherGov document lookup response has no results array.');
    }
    records.push(...data.results);
    const pages = Number.parseInt(data?.meta?.pagination?.pages, 10);
    if (!Number.isFinite(pages) || pageNumber >= pages) return records;
    if (pages > 100) throw new Error('HigherGov document lookup exceeds the 100-page safety limit.');
  }
  return records;
}

function detectSignature(buffer) {
  if (!buffer || buffer.length < 4) return 'unknown';
  if (buffer.slice(0, 4).toString('utf8') === '%PDF') return 'pdf';
  if (buffer.slice(0, 2).toString('utf8') === 'PK') return 'zip';
  const head = buffer.slice(0, 128).toString('utf8').trimStart();
  if (head.startsWith('<')) return 'html';
  return 'text-or-unknown';
}

function chooseLocalFileName({ record, index = 0 }) {
  const { role } = classifyDocumentRecord(record);
  const base = sanitizeRemoteFilename(record.file_name || record.name || record.title || `document-${index + 1}`);
  const ext = safeExtension(base, record.content_type || record.mime_type || '');
  const stem = ext && base.toLowerCase().endsWith(ext) ? base.slice(0, -ext.length) : base;
  const prefix = String(index + 1).padStart(2, '0');
  return sanitizeRemoteFilename(`${prefix}-${role}-${stem}`) + (ext || '');
}

async function hashFile(filePath) {
  const data = await fs.readFile(filePath);
  return crypto.createHash('sha256').update(data).digest('hex');
}

async function saveDocumentRecord({
  apiKey,
  record,
  resourcesDir,
  index = 0,
}) {
  const fileName = chooseLocalFileName({ record, index });
  const downloadUrl = normalizeText(record.download_url || '');
  const localPath = path.join(resourcesDir, fileName);
  const sourceDocumentId = normalizeText(record.id || record.document_id || record.document_key || '');
  const kind = classifyDocumentRecord(record);
  const baseRow = {
    // Where the file came from: 'highergov' here, 'posting' for the agency's own site.
    source: 'highergov',
    source_document_id: sourceDocumentId,
    source_file_name: normalizeText(record.file_name || record.name || record.title || ''),
    local_file_name: fileName,
    local_path: localPath,
    content_type: normalizeText(record.content_type || record.mime_type || ''),
    size_bytes: Number.parseInt(record.file_size || record.size || '0', 10) || 0,
    role: kind.role,
    required: kind.required,
    priority: kind.priority,
    document_status: 'downloaded',
    extracted: false,
    extracted_text_chars: 0,
    hash: '',
  };

  if (!downloadUrl) {
    return { ...baseRow, document_status: 'portal-gated', downloaded: false };
  }

  const response = await fetch(downloadUrl, { method: 'GET' });
  if (!response.ok) {
    return { ...baseRow, document_status: 'failed', downloaded: false, http_status: response.status };
  }

  const arrayBuffer = await response.arrayBuffer();
  const buffer = Buffer.from(arrayBuffer);
  const contentType = normalizeText(response.headers.get('content-type') || baseRow.content_type || '');
  const signature = detectSignature(buffer);
  const ext = safeExtension(fileName, contentType);
  const targetPath = ext && !fileName.toLowerCase().endsWith(ext) ? `${localPath}${ext}` : localPath;
  const finalPath = targetPath;
  await fs.mkdir(path.dirname(finalPath), { recursive: true });
  const tempPath = `${finalPath}.tmp-${crypto.randomUUID()}`;
  await fs.writeFile(tempPath, buffer);
  await fs.rename(tempPath, finalPath);
  const hash = await hashFile(finalPath);

  return {
    ...baseRow,
    local_path: finalPath,
    downloaded: true,
    document_status: signature === 'unknown' ? 'downloaded but unsupported' : 'downloaded',
    signature,
    content_type: contentType || baseRow.content_type,
    size_bytes: buffer.length,
    hash,
  };
}

function countBy(rows, key) {
  const tally = {};
  for (const row of rows || []) {
    const value = normalizeText(row?.[key] || '');
    if (!value) continue;
    tally[value] = (tally[value] || 0) + 1;
  }
  return tally;
}

// A document's name without its extension or the local "01-role-" prefix, so the same
// document saved in two formats has one stem.
function documentStem(row) {
  const name = row.source_file_name || String(row.local_file_name || '').replace(/^\d+-[a-z_]+-/, '');
  return normalizeText(name).toLowerCase().replace(/\.[a-z0-9]{1,5}$/, '').replace(/[^a-z0-9]+/g, ' ').trim();
}

function evaluateDocumentCompleteness({ manifest = [] } = {}) {
  const rows = Array.isArray(manifest) ? manifest : [];
  const primary = rows.find((row) => row.role === 'solicitation' && row.downloaded && row.extracted);
  // Agencies post one document in two formats: SF City Partner posts an event as PeopleSoft
  // .xml and .pdf, others post .docx and .pdf. October 30: Our415's .xml was unreadable, so
  // the RFP was reported unread although its .pdf copy and the full RFP were both read. An
  // unreadable required file is covered only by a read copy with the same name; a
  // different readable file never stands in for it.
  const readStems = new Set(rows.filter((row) => row.downloaded && row.extracted).map(documentStem).filter(Boolean));
  const missingRequired = rows.filter((row) => row.required
    && (!row.downloaded || !row.extracted || ['portal-gated', 'failed', 'downloaded but unsupported'].includes(row.document_status))
    && !readStems.has(documentStem(row)));
  const hasAnyDocs = rows.some((row) => row.downloaded);
  const hasPortalBlock = rows.some((row) => row.document_status === 'portal-gated');
  const hasFailure = rows.some((row) => row.document_status === 'failed');
  const unsupported = rows.some((row) => row.document_status === 'downloaded but unsupported');

  if (!rows.length) {
    return { complete: false, status: 'document-list-empty', reasons: ['No document records were returned.'] };
  }
  if (!hasAnyDocs && hasPortalBlock) {
    return { complete: false, status: 'access-blocked', reasons: ['The returned documents were portal-gated.'] };
  }
  if (hasFailure && !hasAnyDocs) {
    return { complete: false, status: 'failed', reasons: ['Document download failed before any usable file was saved.'] };
  }
  if (!primary) {
    return { complete: false, status: unsupported ? 'partial-documents' : 'partial-documents', reasons: ['No extractable solicitation file was saved.'] };
  }
  if (missingRequired.length) {
    return {
      complete: false,
      status: 'partial-documents',
      reasons: missingRequired.map((row) => `Missing or unreadable required document: ${row.source_file_name || row.local_file_name}`),
    };
  }
  return { complete: true, status: 'full-text', reasons: [] };
}

function buildDocumentManifestMarkdown({ candidateTitle = '', candidateSlug = '', versionKey = '', oppKey = '', sourceUrl = '', records = [], posting = null } = {}) {
  const rows = Array.isArray(records) ? records : [];
  const lines = [
    `# Document manifest for ${candidateTitle || candidateSlug}`,
    '',
    `- candidate_slug: ${candidateSlug || 'unknown'}`,
    `- version_key: ${versionKey || 'unknown'}`,
    `- opp_key: ${oppKey || 'unknown'}`,
    `- highergov_page: ${sourceUrl || 'unknown'}`,
    ...(posting ? [`- posting: ${posting.portal || posting.host || 'unknown site'} — ${posting.outcome}`] : []),
    `- generated_utc: ${new Date().toISOString()}`,
    '',
    '## Documents',
    '',
  ];
  for (const row of rows) {
    lines.push(`- ${row.local_file_name || row.source_file_name || 'document'} | ${row.role || 'other'} | ${row.document_status || 'unknown'} | ${row.size_bytes || 0} bytes | ${row.source || 'highergov'}`);
  }
  return `${lines.join('\n')}\n`;
}

async function writeDocumentManifestJson(resourcesDir, manifest) {
  const filePath = path.join(resourcesDir, '_document-manifest.json');
  await fs.writeFile(filePath, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
  return filePath;
}

async function writeDocumentManifestMarkdown(resourcesDir, manifest) {
  const filePath = path.join(resourcesDir, '_document-manifest.md');
  const markdown = buildDocumentManifestMarkdown({
    candidateTitle: manifest.candidate_title,
    candidateSlug: manifest.candidate_slug,
    versionKey: manifest.version_key,
    oppKey: manifest.opp_key,
    sourceUrl: manifest.highergov_page,
    records: manifest.documents || [],
    posting: manifest.posting || null,
  });
  await fs.writeFile(filePath, markdown, 'utf8');
  return filePath;
}

export {
  buildDocumentManifestMarkdown,
  chooseLocalFileName,
  classifyDocumentRecord,
  countBy,
  detectSignature,
  documentStem,
  ensureCandidateResourcesDir,
  evaluateDocumentCompleteness,
  hashFile,
  listDocumentRecords,
  listOpportunityVersions,
  looksLikeSolicitationText,
  lookupOpportunityRecord,
  safeExtension,
  saveDocumentRecord,
  sanitizeRemoteFilename,
  writeDocumentManifestJson,
  writeDocumentManifestMarkdown,
};
