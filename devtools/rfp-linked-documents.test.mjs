// Requirement files an RFP links to from inside its own PDFs (fetchLinkedDocuments), shaped
// after Newport News's IT Professional and Technology Services RFP (December 14).
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import test from 'node:test';
import { classifyDocumentRecord, evaluateDocumentCompleteness } from '../workspace/scripts/highergov-document-flow.mjs';
import { createPostingBudget, fetchLinkedDocuments, planLinkedDocuments } from '../workspace/scripts/posting-documents.mjs';
import { auditDocuments } from '../workspace/scripts/rfp-audit.mjs';
import { linkedNote } from '../workspace/scripts/rfp-report.mjs';
import { extractManifestEvidence } from '../workspace/scripts/weekly-rfp-pursue-decision.mjs';

const OPENGOV = 'https://government-project.s3.us-west-2.amazonaws.com/322272';
const NEWPORT_NEWS_POSTING = 'https://procurement.opengov.com/portal/nnva/projects/322272';
const LINKS = {
  byrd: `${OPENGOV}/f1_Byrd_Anti-Lobbying_Certification-_Solicitation_OpenGov.pdf?X-Amz-Signature=secret&X-Amz-Expires=600`,
  matrix: `${OPENGOV}/f2_27-2371-3608,_Attachment_-_IT_Security_Policy_Requirements_Matrix.xlsx`,
  category: `${OPENGOV}/f3_27-2371-3608,_Attachment_-_Service_Category_Selection_Form.docx`,
  ai: `${OPENGOV}/f4_27-2371-3608,_Attachment_-_Responsible_AI_Requirements.docx`,
  // Never requested: a federal policy site, and another agency's site.
  far: 'https://www.acquisition.gov/sites/default/files/current/far/pdf/FAR.pdf',
  other: 'https://www.othercity.gov/files/Security_Requirements.pdf',
  // Not a file: never counted.
  page: 'https://www.nnva.gov/purchasing',
};
// A PDF whose link annotations hold `links`, as an RFP exported from OpenGov does.
// Parentheses in a link are escaped, as a PDF writer does.
const pdfWithLinks = links => Buffer.from(`%PDF-1.4\n${links.map((link, i) => `${i + 1} 0 obj << /S /URI /URI (${link.replace(/[()\\]/g, '\\$&')}) >> endobj`).join('\n')}\n%%EOF`);
// A .docx or .xlsx is a zip; the first bytes are all the step checks.
const officeFile = name => Buffer.concat([Buffer.from('PK\x03\x04'), Buffer.from(name)]);
const freeBudget = () => createPostingBudget({ perHostDelayMs: 0, sleep: async () => {} });

function storage(routes = {}) {
  const calls = [];
  const fetchImpl = async (url, init = {}) => {
    calls.push({ url: String(url), method: init.method });
    const parsed = new URL(String(url));
    if (parsed.pathname === '/robots.txt') return new Response('<Error><Code>AccessDenied</Code></Error>', { status: 403 });
    const route = routes[`${parsed.origin}${parsed.pathname}`];
    if (!route) throw new Error(`Unexpected request: ${parsed.origin}${parsed.pathname}`);
    return route();
  };
  return { calls, fetchImpl };
}
const office = name => () => new Response(officeFile(name), { headers: { 'content-type': 'application/octet-stream' } });
const strip = url => url.replace(/\?.*$/, '');

async function newportNewsSet(links = Object.values(LINKS)) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'isa-linked-'));
  const solicitation = path.join(dir, '01-solicitation-27-2371-3608_IT_Professional_and_Technology_Services.pdf');
  await fs.writeFile(solicitation, pdfWithLinks(links));
  const rows = [{ source: 'highergov', source_file_name: '27-2371-3608 IT Professional and Technology Services.pdf', local_file_name: path.basename(solicitation),
    local_path: solicitation, downloaded: true, signature: 'pdf', role: 'solicitation', required: true, priority: 100, extracted: true,
    document_status: 'downloaded and extracted', hash: 'abc' }];
  return { dir, rows };
}

test('linked file names: the Byrd certification is a form; RFPs named after lobbying or cybersecurity stay RFPs', () => {
  const role = (name, text) => classifyDocumentRecord({ file_name: name, text }).role;
  assert.equal(role('Byrd_Anti-Lobbying_Certification-_Solicitation_OpenGov.pdf'), 'form');
  assert.equal(role('27-2371-3608,_Attachment_-_Service_Category_Selection_Form.docx'), 'form');
  assert.equal(role('27-2371-3608,_Attachment_-_Responsible_AI_Requirements.docx'), 'requirements');
  assert.equal(role('27-2371-3608,_Attachment_-_IT_Security_Policy_Requirements_Matrix.xlsx'), 'requirements');
  assert.equal(role('Non-Collusion Affidavit - Solicitation 26-04.pdf'), 'form');
  // A signed statement's wording only: these are still the RFP.
  assert.equal(role('RFP 26-04 Certification Tracking Software.pdf'), 'solicitation');
  assert.equal(role('RFP 2026-03 State Lobbying Services.pdf'), 'solicitation');
  // Text that reads as the RFP is never demoted by its name.
  const rfpText = 'Request for Proposal 26-04. Proposals must be received by January 11, 2027. Scope of Work: managed services.';
  assert.equal(role('Solicitation 26-04 incl Non-Collusion Affidavit.pdf', rfpText), 'solicitation');
  // HigherGov's own sets are classified as before: security words alone don't make a file
  // required (an unreadable one would block the set), and an RFP named after the work is the RFP.
  assert.deepEqual(classifyDocumentRecord({ file_name: 'Cybersecurity_Guidelines.pdf' }), { role: 'other', required: false, priority: 0 });
  assert.equal(role('RFP 26-01 Cybersecurity Assessment Services.pdf'), 'solicitation');
});

test('Newport News: the IT security matrix and Responsible AI Requirements are fetched; the forms and other sites are not', async () => {
  const { dir, rows } = await newportNewsSet();
  try {
    const { calls, fetchImpl } = storage({ [strip(LINKS.matrix)]: office('matrix'), [LINKS.ai]: office('ai') });
    const { linked, rows: saved } = await fetchLinkedDocuments({ rows, postingUrl: NEWPORT_NEWS_POSTING, resourcesDir: dir, startIndex: 1,
      budget: freeBudget(), enabled: true, fetchImpl });
    assert.deepEqual(saved.map(row => [row.source, row.role, row.required, row.document_status]),
      [['linked', 'requirements', false, 'downloaded'], ['linked', 'requirements', false, 'downloaded']]);
    assert.deepEqual(saved.map(row => row.source_file_name).sort(), [
      'f2_27-2371-3608,_Attachment_-_IT_Security_Policy_Requirements_Matrix.xlsx',
      'f4_27-2371-3608,_Attachment_-_Responsible_AI_Requirements.docx',
    ]);
    for (const row of saved) assert.equal((await fs.readFile(row.local_path)).subarray(0, 2).toString(), 'PK');
    // All four OpenGov links are recorded: two fetched, two skipped as forms.
    assert.equal(linked.links, 6);
    assert.equal(linked.fetched, 2);
    assert.deepEqual(linked.files.map(file => file.outcome), ['downloaded', 'downloaded']);
    assert.deepEqual(linked.skipped.map(item => [item.name, item.reason]), [
      ['f1_Byrd_Anti-Lobbying_Certification-_Solicitation_OpenGov.pdf', 'not-requirements'],
      ['f3_27-2371-3608,_Attachment_-_Service_Category_Selection_Form.docx', 'not-requirements'],
      ['FAR.pdf', 'host'],
      ['Security_Requirements.pdf', 'host'],
    ]);
    // Only OpenGov's storage was asked, only with GETs, and the forms were never requested.
    assert.ok(calls.every(call => call.method === 'GET' && call.url.startsWith('https://government-project.s3.us-west-2.amazonaws.com/')));
    assert.ok(!calls.some(call => /Byrd|Service_Category/.test(call.url)));
    // A signed link's token never reaches a row or the audit.
    const audit = auditDocuments('full-text', { documents: [...rows, ...saved] }, null, linked);
    assert.doesNotMatch(JSON.stringify({ saved, audit }), /X-Amz|secret/);
    assert.deepEqual(audit.linked.files.map(file => file.host), ['government-project.s3.us-west-2.amazonaws.com', 'government-project.s3.us-west-2.amazonaws.com']);
    assert.equal(linkedNote(linked), null);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('flag off: no request is made, and the files it would fetch are listed', async () => {
  const { dir, rows } = await newportNewsSet();
  try {
    const { calls, fetchImpl } = storage();
    const { linked, rows: saved } = await fetchLinkedDocuments({ rows, postingUrl: NEWPORT_NEWS_POSTING, resourcesDir: dir, budget: freeBudget(), enabled: false, fetchImpl });
    assert.equal(calls.length, 0);
    assert.deepEqual(saved, []);
    assert.deepEqual(linked.files.map(file => [file.name.slice(0, 2), file.outcome]), [['f2', 'not-attempted'], ['f4', 'not-attempted']]);
    assert.equal(linkedNote(linked), null);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('a dead link saves nothing, leaves the set complete, and the report names the file', async () => {
  const { dir, rows } = await newportNewsSet([LINKS.ai]);
  try {
    // An expired signature on OpenGov's storage answers 403.
    const { calls, fetchImpl } = storage({ [LINKS.ai]: () => new Response('<Error><Code>AccessDenied</Code></Error>', { status: 403, headers: { 'content-type': 'application/xml' } }) });
    const { linked, rows: saved } = await fetchLinkedDocuments({ rows, postingUrl: NEWPORT_NEWS_POSTING, resourcesDir: dir, budget: freeBudget(), enabled: true, fetchImpl });
    assert.deepEqual(saved, []);
    assert.deepEqual(linked.files.map(file => [file.outcome, file.status]), [['failed', 403]]);
    // Requested once: a failure is never retried.
    assert.equal(calls.filter(call => call.url.includes('Responsible_AI')).length, 1);
    assert.equal(evaluateDocumentCompleteness({ manifest: [...rows, ...saved] }).complete, true);
    assert.equal(linkedNote(linked),
      "The RFP links a requirements file (f4 27-2371-3608, Attachment - Responsible AI Requirements) that wasn't downloaded; get it from the agency posting.");
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("the agency's own site counts when its posting is one the job may request; at most 5 files are chosen", async () => {
  const site = 'https://www.sandiegocounty.gov/content/dam/sdc/purchasing';
  const links = [`${site}/W-9.pdf`, `${site}/Sample_Contract.pdf`, 'https://www.sandiegocounty.gov/content/dam/sdc/purchasing/Scope_of_Work.pdf',
    ...[1, 2, 3, 4, 5, 6].map(n => `${site}/Exhibit_${n}_Technical_Requirements.pdf`)];
  const { dir, rows } = await newportNewsSet(links);
  try {
    const plan = await planLinkedDocuments({ rows, postingUrl: 'https://www.sandiegocounty.gov/content/sdc/purchasing/bids.html' });
    assert.equal(plan.chosen.length, 5);
    assert.deepEqual(plan.skipped.map(item => item.reason), ['not-requirements', 'not-requirements', 'limit', 'limit']);
    // The same links under a login portal's posting: the agency site isn't known, so nothing is chosen.
    const gated = await planLinkedDocuments({ rows, postingUrl: 'https://www.publicpurchase.com/gems/sdc/bid/bidView?bidId=1' });
    assert.equal(gated.chosen.length, 0);
    assert.ok(gated.skipped.every(item => item.reason === 'host'));
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("Maryland's and TSA's security files are chosen by name; Jaggaer's host isn't a linked-file host", async () => {
  const site = 'https://procurement.maryland.gov/wp-content/uploads';
  const { dir, rows } = await newportNewsSet([`${site}/DoIT_Cybersecurity_Guidelines.pdf`, `${site}/Safeguarding_CUI_Clause.pdf`,
    `${site}/IT_Security_Training_Clause.pdf`, 'https://bids01.jaggaer.com/files/Technical_Requirements.pdf']);
  try {
    const plan = await planLinkedDocuments({ rows, postingUrl: 'https://procurement.maryland.gov/bids/gis-services' });
    assert.deepEqual(plan.chosen.map(item => item.name), ['DoIT_Cybersecurity_Guidelines.pdf', 'Safeguarding_CUI_Clause.pdf', 'IT_Security_Training_Clause.pdf']);
    assert.deepEqual(plan.skipped.map(item => [item.host, item.reason]), [['bids01.jaggaer.com', 'host']]);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("another RFP's posting file is never read for links", async () => {
  const { dir, rows } = await newportNewsSet([LINKS.ai]);
  try {
    const unmatched = rows.map(row => ({ ...row, source: 'posting', match: 'unmatched', role: 'other' }));
    const plan = await planLinkedDocuments({ rows: unmatched, postingUrl: NEWPORT_NEWS_POSTING });
    assert.deepEqual([plan.pdfs, plan.links, plan.chosen.length], [0, 0, 0]);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('a linked file named like an RFP is saved as requirements', async () => {
  const { dir, rows } = await newportNewsSet([LINKS.ai]);
  try {
    const { fetchImpl } = storage({ [LINKS.ai]: () => new Response(officeFile('ai'), {
      headers: { 'content-type': 'application/octet-stream', 'content-disposition': 'attachment; filename="RFP 27-2371 Responsible AI.docx"' } }) });
    const { rows: saved } = await fetchLinkedDocuments({ rows, postingUrl: NEWPORT_NEWS_POSTING, resourcesDir: dir, startIndex: 1, budget: freeBudget(), enabled: true, fetchImpl });
    assert.deepEqual(saved.map(row => [row.role, row.local_file_name]), [['requirements', '02-requirements-RFP 27-2371 Responsible AI.docx']]);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("the run's time for linked files starts at the first RFP that needs it, not when the run starts", () => {
  let clock = 0;
  const budget = createPostingBudget({ totalMs: 1000, now: () => clock });
  clock += 60 * 60 * 1000;
  assert.equal(budget.exhausted(), false);
  assert.equal(budget.startRfp(), true);
  clock += 1000;
  assert.equal(budget.startRfp(), false);
});

// The December 11 probe on the VM, with the real file names.
test('December 11 probe: paperwork named "Attachment (REQUIRED)" or "Requirements Affidavit" is skipped; security files are chosen', async () => {
  const ids = ['5e9983f9', '3c52ec6c', 'c24794cf', '59b36cd3', '8ed559f1', 'c1b937ad', '0033dca4'];
  const names = [
    'Subcontractor_Utilization_Report_-_Attachment_D_(REQUIRED).pdf', 'Nondiscrimination_in_Subcontracting_-_Attachment_E_(REQUIRED).pdf',
    'Proposal_Declaration_-_Attachment_F_(REQUIRED).pdf', 'Responsibility_Affirmation_-_Attachment_G_(REQUIRED).pdf',
    'Insurance_Checklist-Attachment_H_(REQUIRED).docx', 'COTA_Vendor_Cybersecurity_Questionnaire.pdf',
    'Meeting_Information_Technology_Security_Policy_Requirements.docx',
  ].map((name, i) => `${ids[i]}_${name}`);
  const { dir, rows } = await newportNewsSet(names.map(name => `${OPENGOV}/${name}`));
  try {
    const plan = await planLinkedDocuments({ rows, postingUrl: NEWPORT_NEWS_POSTING });
    assert.deepEqual(plan.chosen.map(item => item.name).sort(), [names[6], names[5]].sort());
    assert.deepEqual(plan.skipped.map(item => item.reason), Array(5).fill('not-requirements'));
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("December 11 probe: Maryland's Cybersecurity Guidelines are read from its 15th PDF and fetched from the state's site behind eMMA", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'isa-linked-'));
  try {
    const proc = 'https://procurement.maryland.gov/wp-content/uploads/sites/12/2026/09';
    const solicitationLinks = [
      `${proc}/Attachment-H.-Federal-Funds-Attachment.pdf`, `${proc}/Attachment-G.-Maryland-Living-Wage-Requirements-Affidavit-of-Agreement.pdf`,
      `${proc}/AttachmentDMBE-Forms-1.pdf`, `${proc}/Attachment-A.-Bid-Proposal-Affidavit.pdf`, `${proc}/Attachment-F.-Bidder-Offeror-Information-Sheet.pdf`,
      'https://doit.maryland.gov/policies/Documents/Cybersecurity-Guidelines-PDCI.pdf', 'https://doit.maryland.gov/forms/DeliverableProductAcceptanceForm-DPAFsample.pdf',
      `${proc}/Attachment-Y.-Data-Usage-Agreement.pdf`, `${proc}/Attachment-U.-Contract-Affidavit.pdf`, `${proc}/Attachment-T.-HIPAA-Business-Associate-Agreement.pdf`,
      `${proc}/Attachment-S.-Non-Disclosure-Agreement-Contractor.pdf`, `${proc}/Attachment-R.-Corporate-Diversity-Addendum.pdf`,
      `${proc}/Attachment-O.-Payment-of-Employee-Healthcare-Expenses-Certification.pdf`, `${proc}/Attachment-K.-Location-of-the-Performance-of-Services-Disclosure.pdf`,
      `${proc}/Attachment-J.-Mercury-Affidavit.pdf`,
    ];
    // 27 PDFs, as saved: the solicitation is the 15th, and only it carries these links.
    const rows = [];
    for (let n = 1; n <= 27; n += 1) {
      const local = path.join(dir, `${String(n).padStart(2, '0')}-file.pdf`);
      await fs.writeFile(local, pdfWithLinks(n === 15 ? solicitationLinks : []));
      rows.push({ source: 'highergov', source_file_name: `File ${n}.pdf`, local_file_name: path.basename(local), local_path: local, downloaded: true, signature: 'pdf',
        role: n === 15 ? 'solicitation' : 'other' });
    }
    const plan = await planLinkedDocuments({ rows, postingUrl: 'https://emma.maryland.gov/page.aspx/en/bpm/process_manage_extranet/91234' });
    assert.deepEqual(plan.chosen.map(item => item.name), ['Cybersecurity-Guidelines-PDCI.pdf']);
    assert.equal(plan.skipped.filter(item => item.reason === 'host').length, 0);
    // A solicitation past the 30th PDF is still read: it is read first.
    const many = [...rows.filter(row => row.role !== 'solicitation'), ...rows.filter(row => row.role !== 'solicitation').map(row => ({ ...row, source_file_name: `Copy ${row.source_file_name}` })),
      rows.find(row => row.role === 'solicitation')];
    assert.ok(many.length > 30 && many.at(-1).role === 'solicitation');
    assert.deepEqual((await planLinkedDocuments({ rows: many, postingUrl: 'https://emma.maryland.gov/x' })).chosen.map(item => item.name), ['Cybersecurity-Guidelines-PDCI.pdf']);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('a linked file already in the set is not fetched again', async () => {
  const { dir, rows } = await newportNewsSet([LINKS.ai]);
  try {
    const plan = await planLinkedDocuments({ rows: [...rows, { source_file_name: 'f4_27-2371-3608,_Attachment_-_Responsible_AI_Requirements.pdf', downloaded: true }],
      postingUrl: NEWPORT_NEWS_POSTING });
    assert.deepEqual([plan.chosen.length, plan.skipped[0].reason], [0, 'duplicate']);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('a linked file is read and scored, but is never the solicitation and never required', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'isa-linked-'));
  try {
    const write = async (name, text) => { const file = path.join(dir, name); await fs.writeFile(file, text); return file; };
    const rfpText = 'Request for Proposal 27-2371-3608. Proposals must be received by January 11, 2027. Scope of Work: IT professional services.';
    const manifest = { documents: [
      { source: 'highergov', source_file_name: 'RFP 27-2371-3608.txt', local_file_name: 'rfp.txt', local_path: await write('rfp.txt', rfpText), downloaded: true, role: 'solicitation', required: true },
      // Text that reads like an RFP, and a file that can't be read.
      { source: 'linked', source_file_name: 'Responsible_AI_Requirements.txt', local_file_name: 'ai.txt', local_path: await write('ai.txt', `${rfpText} Responsible AI requirements.`), downloaded: true, role: 'requirements', required: false },
      { source: 'linked', source_file_name: 'Security_Requirements.bin', local_file_name: 'sec.bin', local_path: await write('sec.bin', ''), downloaded: true, role: 'requirements', required: false },
    ] };
    const extracted = await extractManifestEvidence(manifest, dir);
    assert.equal(extracted.completeness.complete, true);
    assert.equal(extracted.manifest.primary_document.source_file_name, 'RFP 27-2371-3608.txt');
    assert.deepEqual(extracted.manifest.documents.slice(1).map(row => [row.role, row.required, row.extracted]), [['requirements', false, true], ['requirements', false, false]]);
    assert.deepEqual(extracted.documents.map(doc => doc.file), ['rfp.txt', 'ai.txt']);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('the probe lists, for a past run, the files the job would fetch, with no request and no links', async () => {
  const workspace = await fs.mkdtemp(path.join(os.tmpdir(), 'isa-linked-probe-'));
  try {
    const resources = path.join(workspace, 'RFPs', '1-pre-submission', 'it-professional-and-technology-services', 'resources');
    await fs.mkdir(resources, { recursive: true });
    const pdf = path.join(resources, '01-solicitation-rfp.pdf');
    await fs.writeFile(pdf, pdfWithLinks(Object.values(LINKS)));
    await fs.writeFile(path.join(resources, '_document-manifest.json'), JSON.stringify({ source_path: NEWPORT_NEWS_POSTING, documents: [
      // Saved before a tier move: the path is stale, the file name isn't.
      { source: 'highergov', source_file_name: 'rfp.pdf', local_file_name: path.basename(pdf), local_path: '/home/azureuser/old-tier/rfp.pdf',
        downloaded: true, signature: 'pdf', role: 'solicitation' },
    ] }));
    const audit = path.join(workspace, 'reports', 'new-rfp-qualification', 'audit');
    await fs.mkdir(audit, { recursive: true });
    await fs.writeFile(path.join(audit, '2026-12-11.jsonl'), [
      { rfp: { slug: 'it-professional-and-technology-services', links: {} }, documents: { status: 'full-text' } },
      { rfp: { slug: 'never-scored', links: {} }, documents: { status: 'partial-documents' } },
    ].map(line => JSON.stringify(line)).join('\n'));
    // Any request fails the probe: fetch is replaced before the script loads.
    const guard = path.join(workspace, 'no-network.mjs');
    await fs.writeFile(guard, "globalThis.fetch = async url => { throw new Error(`request made: ${url}`); };\n");
    const run = spawnSync(process.execPath, ['--import', pathToFileURL(guard).href,
      path.join(process.cwd(), 'workspace', 'scripts', 'rfp-linked-probe.mjs'), '2026-12-11'], { env: { ...process.env, WORKSPACE_DIR: workspace }, encoding: 'utf8' });
    assert.equal(run.status, 0, run.stderr);
    assert.match(run.stdout, /No requests made; audit 2026-12-11\./);
    assert.match(run.stdout, /1 RFP\(s\) scored from documents; 1 link to files; 2 file\(s\) would be fetched\./);
    assert.match(run.stdout, /fetch  not-attempted\s+government-project\.s3\.us-west-2\.amazonaws\.com  f4_27-2371-3608,_Attachment_-_Responsible_AI_Requirements\.docx/);
    assert.match(run.stdout, /Skipped: not-requirements 2, host 2/);
    assert.doesNotMatch(run.stdout, /https?:|X-Amz/);
  } finally {
    await fs.rm(workspace, { recursive: true, force: true });
  }
});
