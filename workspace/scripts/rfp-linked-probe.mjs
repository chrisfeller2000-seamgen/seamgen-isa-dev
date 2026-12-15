// Which requirement files would the Friday job fetch from the links inside its saved RFP
// PDFs (posting-documents.mjs fetchLinkedDocuments)? Run on the VM, from the workspace, before
// RFP_LINKED_FETCH_ENABLED is switched on; the PDFs aren't in Git.
//
// Usage: node scripts/rfp-linked-probe.mjs <run date> [--live]
//
// Reads reports/new-rfp-qualification/audit/<run date>.jsonl for the RFPs scored from their
// documents, and each one's saved manifest and PDFs. Without --live it makes no request and
// changes nothing. With --live it requests each chosen file with the job's limits and
// spacing, reads only its first 1 KB and saves nothing; it sends requests to agency sites and
// file hosts, so run it only when that has been agreed. Prints file names and hosts only,
// never a link: a signed link's query string is a token.
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createPostingBudget, fetchLinkedDocuments } from './posting-documents.mjs';
import { findLocalResourcesDir, workspaceDir } from './rfp-folders.mjs';

/** One line per RFP with links, then totals by host and by skip reason. */
export function probeSummary(rows) {
  const lines = [], hosts = {}, reasons = {};
  for (const row of rows) {
    const { linked } = row;
    if (!linked.links) continue;
    lines.push(`${row.slug}: ${linked.links} file link(s) in ${linked.pdfs} PDF(s)`);
    for (const file of linked.files) {
      lines.push(`  fetch  ${file.outcome.padEnd(16)} ${file.host}  ${file.name}`);
      hosts[file.host] = (hosts[file.host] || 0) + 1;
    }
    for (const item of linked.skipped) {
      lines.push(`  skip   ${item.reason.padEnd(16)} ${item.host}  ${item.name}`);
      reasons[item.reason] = (reasons[item.reason] || 0) + 1;
    }
  }
  const withLinks = rows.filter(row => row.linked.links).length;
  const chosen = rows.reduce((sum, row) => sum + row.linked.files.length, 0);
  return [
    `${rows.length} RFP(s) scored from documents; ${withLinks} link to files; ${chosen} file(s) would be fetched.`,
    `By host: ${Object.entries(hosts).map(([host, n]) => `${host} ${n}`).join(', ') || 'none'}`,
    `Skipped: ${Object.entries(reasons).map(([reason, n]) => `${reason} ${n}`).join(', ') || 'none'}`,
    '',
    ...lines,
  ].join('\n');
}

async function main() {
  const [runDate, ...flags] = process.argv.slice(2);
  if (!/^\d{4}-\d{2}-\d{2}(?:-\d+)?$/.test(runDate || '')) throw new Error('Usage: node scripts/rfp-linked-probe.mjs <run date> [--live]');
  const live = flags.includes('--live');
  const workspace = workspaceDir();
  const auditFile = path.join(workspace, 'reports', 'new-rfp-qualification', 'audit', `${runDate}.jsonl`);
  const records = (await fs.readFile(auditFile, 'utf8')).trim().split('\n').filter(Boolean).map(line => JSON.parse(line));
  const scored = records.filter(record => record.documents?.status === 'full-text' && record.rfp?.slug);
  const budget = createPostingBudget();
  const rows = [];
  for (const record of scored) {
    const resourcesDir = await findLocalResourcesDir(record.rfp.slug, { workspace }).catch(() => null);
    if (!resourcesDir) continue;
    const manifest = await fs.readFile(path.join(resourcesDir, '_document-manifest.json'), 'utf8').then(JSON.parse).catch(() => null);
    if (!manifest) continue;
    // Only HigherGov's and the posting's files: a set already holding linked files is probed as the job first saw it.
    // Paths are rebased on the folder found now: a tier move leaves the manifest's old paths.
    const documents = (manifest.documents || []).filter(row => row.source !== 'linked')
      .map(row => (row.local_file_name ? { ...row, local_path: path.join(resourcesDir, row.local_file_name) } : row));
    const { linked } = await fetchLinkedDocuments({ rows: documents, postingUrl: manifest.source_path || record.rfp.links?.posting || '',
      budget, enabled: live, dryRun: true });
    rows.push({ slug: record.rfp.slug, linked });
  }
  console.log(`${live ? 'Live dry run (first 1 KB, nothing saved)' : 'No requests made'}; audit ${runDate}.`);
  console.log(probeSummary(rows));
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch(error => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
