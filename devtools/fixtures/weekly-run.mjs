// Preload for a whole weekly run offline: two synthetic HigherGov listings, their
// documents, a recorded scoring judge, and an email writer that always fails so the
// code-built text is used. Any other network request fails the run.
import { installRecordedJudge, recordedJudgment, referenceJudgment } from './rfp-recorded-judgments.mjs';

await installRecordedJudge();
// The license renewal fails Jake's Gate 2; the portal passes every gate. The rescore tests
// change that with ISA_RFP_FIXTURE_GATE2_FAIL (slug words, comma-separated, '' for none),
// and ISA_RFP_FIXTURE_NO_MODEL=1 fails any scoring call, to prove a step makes none.
const gate2Fail = (process.env.ISA_RFP_FIXTURE_GATE2_FAIL ?? 'renewal').split(',').filter(Boolean);
// ISA_RFP_FIXTURE_FULLTEXT_REJECT=first: every full-text answer for the first RFP to reach
// full-text scoring is not JSON, so it is rejected, retried once and left unscored, whichever
// listing the run happens to read first. Listing scores are unaffected.
const fullTextReject = process.env.ISA_RFP_FIXTURE_FULLTEXT_REJECT === 'first';
let firstFullText = null;
globalThis[Symbol.for('isa.rfp.testJudge')] = async ({ input, prompt }) => {
  if (process.env.ISA_RFP_FIXTURE_NO_MODEL === '1') throw new Error('This step must not call the model.');
  if (fullTextReject && input.phase === 'full-text') {
    firstFullText ??= input.candidate.slug;
    if (input.candidate.slug === firstFullText) {
      process.stderr.write(`[fixture] full-text answer rejected for ${firstFullText}\n`);
      return { text: 'not a judgment', model: 'synthetic-recorded-judgment' };
    }
  }
  const choice = gate2Fail.some(word => input.candidate.slug.includes(word)) ? { gate2: false } : {};
  // The recorded judgment cites the whole candidate body; cite the listing's summary line,
  // which the scorer is given (intake writes the file with CRLF line endings).
  const summary = input.candidate.body.match(/## HigherGov AI summary\r?\n(.+)/)[1].trim();
  const judgment = recordedJudgment({ ...input, candidate: { ...input.candidate, body: summary } }, choice);
  return { text: JSON.stringify(referenceJudgment(judgment, JSON.parse(prompt).sources)), model: 'synthetic-recorded-judgment' };
};
globalThis[Symbol.for('isa.rfp.testWriter')] = async () => { throw new Error('No model in the offline weekly run.'); };

const LISTINGS = [
  {
    version_key: 'fixture-portal-v1', opp_key: 'fixture-portal', title: 'Synthetic Case Management Portal',
    agency: { agency_name: 'Example Public Agency' }, captured_date: '2026-10-08', due_date: '2026-11-30', val_est_low: '180000',
    ai_summary: 'The agency wants a custom case management portal with data migration, API integration, accessibility, workflow design, and implementation services.',
    path: 'https://example.test/synthetic-portal', source_path: 'https://example.test/agency-posting',
    document_path: 'https://www.highergov.com/api-external/document/?api_key=fixture-key&related_key=fixture-portal-documents',
  },
  {
    version_key: 'fixture-renewal-v1', opp_key: 'fixture-renewal', title: 'Synthetic License Renewal',
    agency: { agency_name: 'Example Public Agency' }, captured_date: '2026-10-08', due_date: '2026-11-30', val_est_low: '150000',
    ai_summary: 'The agency is renewing annual subscriptions for an existing commercial records product, including hosting and support from the product vendor.',
    path: 'https://example.test/synthetic-renewal', source_path: 'https://example.test/agency-renewal',
  },
  // Due four days after HigherGov listed it, so the intake filter drops it before scoring.
  {
    version_key: 'fixture-rush-v1', opp_key: 'fixture-rush', title: 'Synthetic Rush Website Refresh',
    agency: { agency_name: 'Example Town' }, captured_date: '2026-10-08', due_date: '2026-10-12',
    ai_summary: 'The town wants its website refreshed within two weeks.', path: 'https://example.test/synthetic-rush',
  },
  // The portal again under a new HigherGov version: scored once, the copy is audited as a duplicate.
  {
    version_key: 'fixture-portal-v2', opp_key: 'fixture-portal', title: 'Synthetic Case Management Portal',
    agency: { agency_name: 'Example Public Agency' }, captured_date: '2026-10-08', due_date: '2026-11-30', val_est_low: '180000',
    ai_summary: 'The agency wants a custom case management portal with data migration, API integration, accessibility, workflow design, and implementation services.',
    path: 'https://example.test/synthetic-portal-amended',
  },
];

// ISA_RFP_CROSS_LISTED: the portal RFP listed a second time from another source, under a
// reworded title and another agency name (Dorchester County, December 18), so the agency and
// title check can't see it. 'file': HigherGov serves the same full solicitation file.
// 'cover': the same short file (a portal's templated cover sheet), which identifies nothing.
// 'number': each listing's solicitation is a different file stating the same RFP number.
// 'other-due': the same number, but the second listing is due on another date. 'no-state':
// the same number and due date, but neither listing names a state. 'other-agency': the same
// number, due date and state from an agency whose name shares no distinctive word.
const CROSS_LISTED = process.env.ISA_RFP_CROSS_LISTED || '';
const STATE = CROSS_LISTED === 'no-state' ? undefined : 'CA';
if (CROSS_LISTED) {
  for (const listing of LISTINGS) listing.pop_state = STATE;
  LISTINGS.push({
    version_key: 'fixture-casework-v1', opp_key: 'fixture-casework', title: 'Casework Portal Replacement and Hosting',
    agency: { agency_name: CROSS_LISTED === 'other-agency' ? 'Northfield Water District' : 'Example Public Agency Records Division' }, captured_date: '2026-10-08',
    due_date: CROSS_LISTED === 'other-due' ? '2026-12-14' : '2026-11-30', val_est_low: '180000', pop_state: STATE,
    ai_summary: 'The agency wants a custom case management portal with data migration, API integration, accessibility, workflow design, and implementation services.',
    path: 'https://example.test/synthetic-casework', source_path: 'https://example.test/state-bid-board',
    document_path: 'https://www.highergov.com/api-external/document/?api_key=fixture-key&related_key=fixture-casework-documents',
  });
}
const solicitationPath = relatedKey => (['number', 'other-due', 'no-state', 'other-agency'].includes(CROSS_LISTED)
  ? (relatedKey === 'fixture-casework-documents' ? '/numbered-b.txt' : '/numbered-a.txt')
  : CROSS_LISTED === 'file' ? '/long-solicitation.txt' : '/solicitation.txt');

// ISA_RFP_POSTING_SCENARIO: HigherGov has no documents for the portal listing, and its agency
// posting (example.test) has them ('found'), lists another RFP's file ('unmatched'), or is
// on a login portal the job never requests ('login-portal').
const POSTING_SCENARIO = process.env.ISA_RFP_POSTING_SCENARIO || '';
if (POSTING_SCENARIO === 'login-portal') LISTINGS[0].source_path = 'https://www.publicpurchase.com/gems/example,ca/bid/bidView?bidId=1';
const POSTING_PAGES = {
  found: '<html><body><h1>Synthetic Case Management Portal</h1><a href="/files/Synthetic%20RFP%20Solicitation.txt?token=abc">Synthetic RFP Solicitation</a> <a href="/files/Price%20Form.txt">Price Form</a></body></html>',
  unmatched: '<html><body><a href="/files/Other%20RFP%20Solicitation.txt">Other RFP Solicitation</a></body></html>',
};
const POSTING_FILES = {
  '/files/Synthetic RFP Solicitation.txt': 'solicitation.txt',
  '/files/Other RFP Solicitation.txt': 'other.txt',
};

// ISA_RFP_LINKED_SCENARIO=1: HigherGov's set for the portal also has a PDF notice whose links
// point to a requirements file on the agency's site (example.test), one on OpenGov's storage,
// and a certification form there. The OpenGov file answers 403 when the scenario is 'dead'.
const LINKED_SCENARIO = process.env.ISA_RFP_LINKED_SCENARIO || '';
const OPENGOV_STORAGE = 'government-project.s3.us-west-2.amazonaws.com';
const LINKED_NOTICE = Buffer.from(`%PDF-1.4
1 0 obj << /S /URI /URI (https://example.test/files/Synthetic_Security_Requirements.txt) >> endobj
2 0 obj << /S /URI /URI (https://${OPENGOV_STORAGE}/1/Responsible_AI_Requirements.txt?X-Amz-Signature=fixture-token) >> endobj
3 0 obj << /S /URI /URI (https://${OPENGOV_STORAGE}/1/Byrd_Anti-Lobbying_Certification-_Solicitation_OpenGov.pdf) >> endobj
%%EOF`);
const LINKED_FILES = {
  'example.test/files/Synthetic_Security_Requirements.txt': 'Security requirements: the portal must use single sign-on and encrypt data at rest.\n',
  [`${OPENGOV_STORAGE}/1/Responsible_AI_Requirements.txt`]: 'Responsible AI requirements: no generative AI may process resident case data.\n',
};

const DOCUMENTS = {
  '/solicitation.txt': `Request for Proposal: Synthetic Case Management Portal
The agency seeks a custom-built, accessible case management portal with a secure data migration and API integration.
Proposals are due November 30, 2026. The estimated project value is $180,000.
`,
  '/requirements.txt': `Statement of Work and Evaluation Criteria
The solution must support role-based access, audit logs, reporting, API integration, and WCAG accessibility.
`,
  // Over 2,000 characters, so its file and text identify the RFP (solicitationKeys).
  '/long-solicitation.txt': `Request for Proposal: Synthetic Case Management Portal
The agency seeks a custom-built, accessible case management portal with a secure data migration and API integration.
Proposals are due November 30, 2026. The estimated project value is $180,000.
${Array.from({ length: 24 }, (_, n) => `Section ${n + 1}. The portal must support caseworkers with intake, scheduling, document capture and reporting.`).join('\n')}
`,
  '/numbered-a.txt': `REQUEST FOR PROPOSAL
No. 2026-77
Synthetic Case Management Portal
The agency seeks a custom-built, accessible case management portal with a secure data migration and API integration.
Proposals are due November 30, 2026. The estimated project value is $180,000.
`,
  '/numbered-b.txt': `Request for Proposal No. 2026-77: Casework Portal Replacement
Posted to the state bid board. The agency seeks a custom-built, accessible case management portal with a secure data migration and API integration.
Proposals are due November 30, 2026. The estimated project value is $180,000.
`,
  '/other.txt': `Request for Proposal: Synthetic Parking Enforcement Citations
The city seeks a parking citation system. Proposals are due November 30, 2026.
`,
};

globalThis.fetch = async (input, init = {}) => {
  const url = new URL(String(input));
  if (url.hostname === 'www.highergov.com' && url.pathname === '/api-external/opportunity/') {
    const results = LISTINGS.filter(item => item.captured_date === url.searchParams.get('captured_date'));
    return Response.json({ results, meta: { pagination: { count: results.length, pages: 1 } } });
  }
  if (url.hostname === 'www.highergov.com' && url.pathname === '/api-external/document/') {
    if (POSTING_SCENARIO) return Response.json({ results: [] });
    return Response.json({ results: [
      { id: 'document-1', file_name: 'Synthetic RFP Solicitation.txt', content_type: 'text/plain', download_url: `https://fixture.invalid${solicitationPath(url.searchParams.get('related_key'))}` },
      { id: 'document-2', file_name: 'Statement of Work Requirements.txt', content_type: 'text/plain', download_url: 'https://fixture.invalid/requirements.txt' },
      ...(LINKED_SCENARIO && url.searchParams.get('related_key') === 'fixture-portal-documents'
        ? [{ id: 'document-3', file_name: 'Synthetic Notice.pdf', content_type: 'application/pdf', download_url: 'https://fixture.invalid/notice.pdf' }] : []),
    ] });
  }
  if (url.hostname === 'fixture.invalid' && url.pathname === '/notice.pdf') return new Response(LINKED_NOTICE, { headers: { 'content-type': 'application/pdf' } });
  // Linked files. Anything but a GET fails the run; every request is logged to stderr so the
  // test can tell which were made.
  if (LINKED_SCENARIO && [OPENGOV_STORAGE, 'example.test'].includes(url.hostname)) {
    if ((init.method || 'GET') !== 'GET') throw new Error(`The weekly run sent a ${init.method} to ${url.hostname}.`);
    process.stderr.write(`[fixture] linked request ${url.hostname}${url.pathname}\n`);
    if (url.pathname === '/robots.txt') return new Response('not found', { status: 404 });
    if (LINKED_SCENARIO === 'dead' && url.hostname === OPENGOV_STORAGE) return new Response('<Error><Code>AccessDenied</Code></Error>', { status: 403 });
    const body = LINKED_FILES[`${url.hostname}${url.pathname}`];
    return body ? new Response(body, { headers: { 'content-type': 'text/plain' } }) : new Response('not found', { status: 404 });
  }
  if (url.hostname === 'fixture.invalid' && DOCUMENTS[url.pathname]) {
    return new Response(DOCUMENTS[url.pathname], { headers: { 'content-type': 'text/plain' } });
  }
  // The agency posting. Anything but a GET fails the run: the job never posts to an agency.
  if (url.hostname === 'example.test' && POSTING_PAGES[POSTING_SCENARIO]) {
    if ((init.method || 'GET') !== 'GET') throw new Error(`The weekly run sent a ${init.method} to an agency site.`);
    if (url.pathname === '/robots.txt') return new Response('not found', { status: 404 });
    if (url.pathname === '/agency-posting') return new Response(POSTING_PAGES[POSTING_SCENARIO], { headers: { 'content-type': 'text/html' } });
    const file = POSTING_FILES[decodeURIComponent(url.pathname)];
    if (file) return new Response(DOCUMENTS[`/${file}`], { headers: { 'content-type': 'text/plain' } });
    return new Response('not found', { status: 404 });
  }
  throw new Error(`Unexpected network request in the offline weekly run: ${url.origin}${url.pathname}`);
};
