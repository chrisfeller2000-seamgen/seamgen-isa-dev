import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import zlibModule from 'node:zlib';
import { extractDocumentText } from '../workspace/scripts/document-text.mjs';

const TYPED_PAGE = 'Proposals are due no later than 2:00 P.M. on October 23, 2026.';
// The deadline line of a scanned RFQ exactly as OCR returned it on the VM,
// including the misread ordinal.
const OCR_PAGE = 'https://www.bidnetdirect.com/illinois/madisoncounty no later than 2:00 P.M., Friday, October 23"4 2026.';

// Stands in for pdftotext and ocrmypdf. `direct` is pdftotext on the original file,
// `afterOcr` is pdftotext on the file ocrmypdf wrote, `layout` is any pdftotext -layout run.
function pdfTools({ direct, afterOcr = '', ocr = { ok: true, stdout: '' }, source = 'scan.pdf', layout = { ok: true, stdout: '' } }) {
  const calls = [];
  const run = async (command, args) => {
    calls.push(args[0] === '-layout' ? `${command} -layout ${args[1] === source ? 'original' : 'ocr'}` : command);
    if (command === 'ocrmypdf') return ocr;
    if (args[0] === '-layout') return layout;
    return args[0] === source ? direct : { ok: true, stdout: afterOcr };
  };
  return { run, calls };
}

test('a typed PDF is read from its text layer without OCR', async () => {
  const { run, calls } = pdfTools({ direct: { ok: true, stdout: `${TYPED_PAGE}\f${TYPED_PAGE}\f` } });
  const extraction = await extractDocumentText('scan.pdf', { run });
  assert.equal(extraction.status, 'extracted');
  assert.equal(extraction.method, 'text-layer');
  assert.equal(extraction.pages, 2);
  assert.equal(extraction.ocrPages, 0);
  assert.deepEqual(calls, ['pdftotext', 'pdftotext -layout original']);
  assert.equal('layoutText' in extraction, false, 'no layout text when -layout gives nothing');
});

// Plain pdftotext writes a two-column table as its labels, then its values; the deadline
// check paired "Proposals Due" with the issue date (Newport News, December 11, 2026).
test('a PDF also carries its -layout text, which keeps table rows on one line, for the deadline check', async () => {
  const plain = 'Title:\nIssue Date:\nProposals Due:\n\nIT PROFESSIONAL AND TECHNOLOGY SERVICES\nDecember 2, 2026\nJanuary 11, 2027 at 5:00 pm\f';
  const layout = 'Title:           IT PROFESSIONAL AND TECHNOLOGY SERVICES\nIssue Date:      December 2, 2026\nProposals Due:   January 11, 2027 at 5:00 pm\f';
  const { run } = pdfTools({ direct: { ok: true, stdout: plain }, layout: { ok: true, stdout: layout } });
  const extraction = await extractDocumentText('scan.pdf', { run });
  assert.equal(extraction.text, plain.trim(), 'the scorer still reads the plain text');
  assert.equal(extraction.layoutText, layout.trim());

  const failed = pdfTools({ direct: { ok: true, stdout: plain }, layout: { ok: false, stdout: '' } });
  const withoutLayout = await extractDocumentText('scan.pdf', { run: failed.run });
  assert.equal(withoutLayout.status, 'extracted', 'a failed -layout run never costs the document');
  assert.equal('layoutText' in withoutLayout, false);
});

test('a scanned PDF is read by OCR and marked as OCR text', async () => {
  const { run, calls } = pdfTools({ direct: { ok: true, stdout: '\f\f' }, afterOcr: `${OCR_PAGE}\f${OCR_PAGE}\f`, layout: { ok: true, stdout: `${OCR_PAGE}\f` } });
  const extraction = await extractDocumentText('scan.pdf', { run });
  assert.equal(extraction.status, 'extracted');
  assert.equal(extraction.method, 'ocr');
  assert.equal(extraction.ocrPages, 2);
  assert.match(extraction.text, /October 23"4 2026/);
  assert.deepEqual(calls, ['pdftotext', 'ocrmypdf', 'pdftotext', 'pdftotext -layout ocr']);
  assert.equal(extraction.layoutText, OCR_PAGE, 'layout text comes from the OCR copy');
});

test('a PDF with typed and scanned pages reports how many pages came from OCR', async () => {
  const { run } = pdfTools({ direct: { ok: true, stdout: `${TYPED_PAGE}\f\f` }, afterOcr: `${TYPED_PAGE}\f${OCR_PAGE}\f` });
  const extraction = await extractDocumentText('scan.pdf', { run });
  assert.equal(extraction.method, 'text-layer+ocr');
  assert.equal(extraction.pages, 2);
  assert.equal(extraction.ocrPages, 1);
});

test('a blank page in a typed PDF keeps the text-layer result', async () => {
  const { run } = pdfTools({ direct: { ok: true, stdout: `${TYPED_PAGE}\f\f` }, afterOcr: `${TYPED_PAGE}\f\f` });
  const extraction = await extractDocumentText('scan.pdf', { run });
  assert.equal(extraction.status, 'extracted');
  assert.equal(extraction.method, 'text-layer');
  assert.equal(extraction.ocrPages, 0);
  assert.equal(extraction.reason, '1 of 2 pages have no readable text.');
});

test('a scanned PDF without OCR installed is reported as needing OCR', async () => {
  const { run } = pdfTools({ direct: { ok: true, stdout: '\f' }, ocr: { ok: false, stdout: '', missing: true } });
  const extraction = await extractDocumentText('scan.pdf', { run });
  assert.equal(extraction.status, 'needs-ocr');
  assert.equal(extraction.text, '');
  assert.equal(extraction.method, '');
});

test('OCR failures and missing tools are told apart from an empty document', async () => {
  const timedOut = pdfTools({ direct: { ok: true, stdout: '\f' }, ocr: { ok: false, stdout: '', timedOut: true } });
  assert.equal((await extractDocumentText('scan.pdf', { run: timedOut.run })).status, 'ocr-failed');

  const unreadable = pdfTools({ direct: { ok: false, stdout: '' }, ocr: { ok: false, stdout: '' } });
  assert.equal((await extractDocumentText('scan.pdf', { run: unreadable.run })).status, 'failed');

  const noPdftotext = pdfTools({ direct: { ok: false, stdout: '', missing: true } });
  const missing = await extractDocumentText('scan.pdf', { run: noPdftotext.run });
  assert.equal(missing.status, 'tool-missing');
  assert.deepEqual(noPdftotext.calls, ['pdftotext']);

  const nothingFound = pdfTools({ direct: { ok: true, stdout: '\f' }, afterOcr: '\f' });
  assert.equal((await extractDocumentText('scan.pdf', { run: nothingFound.run })).status, 'empty');
});

test('reasons never repeat the file path', async () => {
  const secret = path.join('customer-folder', 'confidential-rfq.pdf');
  const { run } = pdfTools({ direct: { ok: true, stdout: '\f' }, ocr: { ok: false, stdout: '' }, source: secret });
  const extraction = await extractDocumentText(secret, { run });
  assert.doesNotMatch(extraction.reason, /customer-folder|confidential-rfq/);
});

test('HTML, plain text, and unsupported files', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'document-text-test-'));
  try {
    const html = path.join(dir, 'notice.html');
    await fs.writeFile(html, '<html><style>p{}</style><p>Bids &amp; proposals</p><script>x()</script></html>');
    const fromHtml = await extractDocumentText(html);
    assert.equal(fromHtml.text, 'Bids & proposals');
    assert.equal(fromHtml.method, 'html');

    const txt = path.join(dir, 'notes.txt');
    await fs.writeFile(txt, '  Scope of work  \n');
    assert.deepEqual(await extractDocumentText(txt), { text: 'Scope of work', method: 'plain', status: 'extracted', reason: '', pages: null, ocrPages: 0 });

    const empty = path.join(dir, 'empty.md');
    await fs.writeFile(empty, '\n');
    assert.equal((await extractDocumentText(empty)).status, 'empty');

    assert.equal((await extractDocumentText(path.join(dir, 'drawing.dwg'))).status, 'unsupported-type');
    assert.equal((await extractDocumentText(path.join(dir, 'missing.txt'))).status, 'failed');
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('Word and Excel files report a missing python3 instead of an empty document', async () => {
  const run = async () => ({ ok: false, stdout: '', missing: true });
  assert.equal((await extractDocumentText('scope.docx', { run })).status, 'tool-missing');
  const ok = async () => ({ ok: true, stdout: 'Pricing sheet 1200\n' });
  const sheet = await extractDocumentText('pricing.xlsx', { run: ok });
  assert.equal(sheet.method, 'xlsx');
  assert.equal(sheet.text, 'Pricing sheet 1200');
  const matrix = await extractDocumentText('Functional Specifications Matrix.xlsm', { run: ok });
  assert.equal(matrix.status, 'extracted');
  assert.equal(matrix.method, 'xlsx');
});

const hasPython = spawnSync('python3', ['--version']).status === 0;
// Windows installs Python as `python`; the VM has `python3`. The job always calls python3.
const pythonCommand = ['python3', 'python'].find(command => /^Python 3\./.test(spawnSync(command, ['--version'], { encoding: 'utf8' }).stdout || ''));
const withPython = (command, args) => new Promise(resolve => {
  const child = spawnSync(command === 'python3' ? pythonCommand : command, args, { encoding: 'utf8' });
  resolve(child.status === 0 ? { ok: true, stdout: child.stdout } : { ok: false, stdout: '', missing: Boolean(child.error) });
});

// A .docx holding only word/document.xml, stored uncompressed: enough for the DOCX script.
function docxBytes(bodyXml) {
  const { crc32 } = zlibModule;
  const name = Buffer.from('word/document.xml');
  const data = Buffer.from(`<?xml version="1.0" encoding="UTF-8"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>${bodyXml}</w:body></w:document>`);
  const crc = crc32(data);
  const local = Buffer.alloc(30); local.writeUInt32LE(0x04034b50, 0); local.writeUInt16LE(20, 4); local.writeUInt32LE(crc, 14);
  local.writeUInt32LE(data.length, 18); local.writeUInt32LE(data.length, 22); local.writeUInt16LE(name.length, 26);
  const central = Buffer.alloc(46); central.writeUInt32LE(0x02014b50, 0); central.writeUInt16LE(20, 4); central.writeUInt16LE(20, 6);
  central.writeUInt32LE(crc, 16); central.writeUInt32LE(data.length, 20); central.writeUInt32LE(data.length, 24); central.writeUInt16LE(name.length, 28);
  const centralStart = local.length + name.length + data.length;
  const end = Buffer.alloc(22); end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(1, 8); end.writeUInt16LE(1, 10);
  end.writeUInt32LE(central.length + name.length, 12); end.writeUInt32LE(centralStart, 16);
  return Buffer.concat([local, name, data, central, name, end]);
}

// Shaped like the December 2026 Miami University and Philadelphia RFPs: Word split
// "January 5, 2027" across runs, and the schedule is a two-column table.
test('a Word document keeps split words whole, paragraphs on their own lines, and each table row on one line', { skip: !pythonCommand && 'python is not installed' }, async () => {
  const run = (...texts) => texts.map(text => `<w:r><w:t xml:space="preserve">${text}</w:t></w:r>`).join('');
  const row = (...cells) => `<w:tr>${cells.map(cell => `<w:tc><w:p>${run(cell)}</w:p></w:tc>`).join('')}</w:tr>`;
  const body = `<w:p><w:pPr><w:tabs><w:tab w:val="left" w:pos="720"/></w:tabs></w:pPr>${run('Proposals', ' Due:')}<w:r><w:tab/></w:r>${run('January 5, 202', '7')}</w:p>`
    + `<w:p>${run('Line one')}<w:r><w:br/></w:r>${run('line two')}</w:p>`
    + `<w:tbl>${row('January 22, 2027, 5:00 PM', 'Submit Proposals')}${row('March 8, 2027', 'Notice of Intent to Contract')}</w:tbl>`;
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'document-text-test-'));
  try {
    const file = path.join(dir, 'rfp.docx');
    await fs.writeFile(file, docxBytes(body));
    const extraction = await extractDocumentText(file, { run: withPython });
    assert.equal(extraction.status, 'extracted');
    assert.equal(extraction.method, 'docx');
    assert.equal(extraction.text, 'Proposals Due:\tJanuary 5, 2027\nLine one\nline two\nJanuary 22, 2027, 5:00 PM \tSubmit Proposals \t\nMarch 8, 2027 \tNotice of Intent to Contract');
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

// Shaped like an SF City Partner event export: ISO-8859-15 declared but UTF-8 curly
// quotes written, inline <B>/<Font> cells, the event header repeated on every tab,
// and a hidden tab.
const header = '<Row><Cell><Data ss:Type="String">Event ID</Data></Cell><Cell><Data ss:Type="String">SFGOV-0000000001</Data></Cell></Row>';
const PEOPLESOFT_XML = `<?xml version="1.0" encoding="ISO-8859-15"?> <?mso-application progid="Excel.Sheet"?>
<Workbook xmlns="urn:schemas-microsoft-com:office:spreadsheet" xmlns:ss="urn:schemas-microsoft-com:office:spreadsheet" xmlns:x="urn:schemas-microsoft-com:office:excel"><!-- PLEASE READ TO OPEN THIS FILE -->
<Worksheet ss:Name="General Details"><Table>${header}
<Row><Cell><Data ss:Type="String">This Request for Proposals (“RFP”) seeks web design &amp;&#10;data services.</Data></Cell></Row>
</Table></Worksheet>
<Worksheet ss:Name="Line Details"><Table>${header}
<Row><Cell><ss:Data ss:Type="String" xmlns="http://www.w3.org/TR/REC-html40"><B>Description: </B><Font>2027 Portal RFP</Font></ss:Data></Cell><Cell><ss:Data ss:Type="String" xmlns="http://www.w3.org/TR/REC-html40"/></Cell></Row>
</Table></Worksheet>
<Worksheet ss:Name="Test"><Table><Row><Cell><Data ss:Type="String">Item ID:</Data></Cell></Row></Table>
<WorksheetOptions xmlns="urn:schemas-microsoft-com:office:excel"><Visible>SheetHidden</Visible></WorksheetOptions></Worksheet>
</Workbook>`;

test('an SF City Partner Excel XML event is read tab by tab', { skip: !hasPython && 'python3 is not installed' }, async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'document-text-test-'));
  try {
    const file = path.join(dir, 'Request_for_Proposals.xml');
    await fs.writeFile(file, PEOPLESOFT_XML, 'utf8');
    const extraction = await extractDocumentText(file);
    assert.equal(extraction.status, 'extracted');
    assert.equal(extraction.method, 'xml');
    assert.equal(extraction.text, [
      '[General Details]',
      'Event ID | SFGOV-0000000001',
      'This Request for Proposals (“RFP”) seeks web design & data services.',
      '[Line Details]',
      'Description: 2027 Portal RFP',
    ].join('\n'));
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('other XML is read as plain text, skipping images and refusing a DOCTYPE', { skip: !hasPython && 'python3 is not installed' }, async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'document-text-test-'));
  try {
    const word = path.join(dir, 'scope.xml');
    await fs.writeFile(word, '<?xml version="1.0"?><w:wordDocument xmlns:w="http://schemas.microsoft.com/office/word/2003/wordml"><w:body><w:p><w:t>Scope of work</w:t></w:p><w:binData>iVBORw0KGgo=</w:binData></w:body></w:wordDocument>');
    const fromWord = await extractDocumentText(word);
    assert.equal(fromWord.text, 'Scope of work');

    const bomb = path.join(dir, 'bomb.xml');
    await fs.writeFile(bomb, '<?xml version="1.0"?><!DOCTYPE a [<!ENTITY x "xxxxxxxx">]><a>&x;&x;</a>');
    const refused = await extractDocumentText(bomb);
    assert.equal(refused.status, 'failed');
    assert.equal(refused.text, '');
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

// ISA reads an RFP's documents by number, so an agency's file name never reaches a shell.
test('--rfp lists an RFP\'s saved documents by number and reads them, never running a file name', async () => {
  const { routeWorkspace } = await import('./fixtures/rfp-route-workspace.mjs');
  const { rfpDocuments } = await import('../workspace/scripts/document-text.mjs');
  const { spawnSync } = await import('node:child_process');
  const script = fileURLToPath(new URL('../workspace/scripts/document-text.mjs', import.meta.url));
  const workspace = await routeWorkspace();
  const cli = (...args) => spawnSync(process.execPath, [script, ...args], { cwd: workspace, env: { ...process.env, WORKSPACE_DIR: workspace }, encoding: 'utf8' });
  try {
    const docs = await rfpDocuments('laguna-beach-website-redesign', { workspace });
    assert.deepEqual(docs.files.map(file => [file.n, file.name, file.readable]), [
      [1, 'Addendum 1.html', true],
      [2, 'Exhibit $(touch pwned) `id`.txt', true],
      [3, 'Old pricing form.doc', false],
      [4, 'RFP 2026-31 Website Redesign.txt', true],
    ]);
    assert.match(docs.notes, /candidate\.md$/);
    const list = cli('--rfp', 'laguna-beach-website-redesign');
    assert.equal(list.status, 0, list.stderr);
    assert.match(list.stdout, /^4 saved documents for laguna-beach-website-redesign:\n1\. Addendum 1\.html \(html, 1 KB\)/);
    assert.match(list.stdout, /3\. Old pricing form\.doc \(doc, 1 KB\) - this file type cannot be read/);
    assert.match(cli('--rfp', 'laguna-beach-website-redesign', '--file', '4').stdout, /Proposals due: January 14, 2027/);
    const all = cli('--rfp', 'laguna-beach-website-redesign', '--file', 'all');
    assert.match(all.stdout, /===== 1\. Addendum 1\.html =====\nAddendum 1: the proposal due date moves to January 21, 2027\./);
    assert.match(all.stdout, /Exhibit A: insurance requirements\./);
    assert.doesNotMatch(all.stdout, /Old pricing form/);
    // The odd file name was read as a file, not run.
    for (const dir of [workspace, path.join(workspace, 'RFPs', '2-intermediate-stage', 'laguna-beach-website-redesign', 'resources')]) {
      assert.equal(await fs.access(path.join(dir, 'pwned')).then(() => true, () => false), false);
    }
    assert.match(cli('--rfp', 'laguna-beach-website-redesign', '--notes').stdout, /title: "Website Redesign/);
    const missing = cli('--rfp', 'laguna-beach-website-redesign', '--file', '9');
    assert.equal(missing.status, 1);
    assert.match(missing.stderr, /There is no document 9 for laguna-beach-website-redesign/);
    const noFolder = cli('--rfp', 'pasco-county-records-system');
    assert.match(noFolder.stderr, /never saved\. Follow skills\/rfp\/document-fetch\/instructions\.md/);
    assert.match(cli('--rfp', '../etc').stderr, /That is not an RFP slug/);
  } finally {
    await fs.rm(workspace, { recursive: true, force: true });
  }
});

// pdftotext separates pages with form feeds, which ISA can't see; the engineering brief cites pages.
test('PDF text read in chat shows a visible marker before each page', async () => {
  const { withPageMarkers } = await import('../workspace/scripts/document-text.mjs');
  assert.equal(withPageMarkers('Scope of work\n\fSchedule\nDue Jan 14\n\f'), '--- page 1 ---\nScope of work\n\n--- page 2 ---\nSchedule\nDue Jan 14\n');
  assert.equal(withPageMarkers('One page only'), '--- page 1 ---\nOne page only');
});
