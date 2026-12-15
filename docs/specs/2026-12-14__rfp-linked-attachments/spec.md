# ISA task spec: fetch requirement attachments linked from inside an RFP

Status: proposal, December 14, 2026. Decisions recorded December 15, 2026 (see the end). Built December 15, 2026, with the flag off; see "As built".

## Problem and evidence

**Newport News, December 14.** The City of Newport News's *IT Professional and Technology Services* RFP (27-2371-3608) was rescored to Strong Pursue, 85, and the pursue email went out. Every run's top blocker was the same: "Part of the scope wasn't read (Responsible AI Requirements attachment), so confirm it before bidding."

- The RFP's Section 12.17 says: "Responsible AI Requirements\* — Please download the below document, complete where prompted, and upload."
- Under it is a bullet that pdftotext shows only as "27-2371-3608,_Attachment_-_...".
- In the PDF that bullet is a link to a Word file on OpenGov's file storage (`government-project.s3.us-west-2.amazonaws.com/322272/…_27-2371-3608,_Attachment_-_Responsible_AI_Requirements.docx`).
- A person downloaded it with one click. The job never did.

**Why the job never looked.** ISA can already read a PDF's link targets: `extractPdfLinks()` in `posting-documents.mjs`, built for Jaggaer summaries. It only runs inside the agency-posting step, and that step doesn't apply here:

1. **It only runs when documents are missing.** The step runs only when HigherGov gave no documents or no readable solicitation. Newport News had its solicitation.
2. **It only reads non-solicitation PDFs.** It reads links in summary PDFs, never in the solicitation itself. Here the links are in the RFP.
3. **It drops forms**, and OpenGov is `fetch: false` in `rfp-portals.mjs` because its portal needs an account. Even so, these files sit on a separate public file host that isn't listed at all.
4. **It's switched off.** `RFP_POSTING_FETCH_ENABLED` is 0 in the cron wrapper, so the step makes no requests anyway.

**How common it is.** All saved PDFs of the 81 RFPs scored from documents on December 11 were scanned on the VM with `extractPdfLinks()`. The scan was read-only and downloaded nothing (244 PDFs).

- **24 of the 81 RFPs** link to files from inside their PDFs: 73 file links in all.
- **The most common host is OpenGov's file storage**: 16 links, from Newport News, M-NCPPC Information Systems and COTA Data Engineering. Next come agency sites such as `procurement.maryland.gov` (15) and `www.sandiegocounty.gov` (5).
- **Most linked files are paperwork:** W-9s, affidavits, insurance checklists, standard terms, sample contracts.
- **A few carry requirements the scorer should read:**
  - Newport News: Responsible AI Requirements, and the IT Security Policy Requirements Matrix
  - Maryland GIS: Cybersecurity Guidelines
  - TSA: Safeguarding CUI and IT security training clauses

**The existing name classifier mostly separates the two** (`classifyDocumentRecord()`, checked on 13 of these names):

- **Labelled requirements:**
  - Responsible AI Requirements
  - IT Security Policy Requirements Matrix
- **Labelled forms:**
  - Service Category Selection Form
  - W-9
  - non-collusion affidavit
  - insurance checklist
  - sample agreement
- **Mislabelled:**
  - "Byrd_Anti-Lobbying_Certification-_Solicitation_OpenGov.pdf" is read as the **solicitation**, because of the word in its name.
  - A "Proposal_Declaration" is read as requirements.
  - Maryland's Cybersecurity Guidelines and TSA's security training clause are `other`.

## Proposed behavior

**When.** In the Friday run, after HigherGov's documents are saved, for every RFP that goes on to full-text scoring. This covers sets that are already complete.

**What it reads.** The link targets in every saved PDF of the set, the solicitation included. Only links to a file (`.pdf`, `.docx`, `.xlsx`, `.xlsm`) are considered.

**Which links it fetches.** All of these must hold:

1. **The host is the agency's own site, or a known file host.** The agency's site is the posting's site, as the posting step already allows. The first known file host is OpenGov's storage bucket, added as a `documentHosts` entry on OpenGov in `rfp-portals.mjs`. Federal policy sites and other agencies' sites are not fetched.
2. **The file name says it carries requirements.** Either the classifier calls it `requirements`, or the name contains one of: requirement, specification, scope, statement of work, SOW, security, technical. Forms, certifications, affidavits, W-9s, terms and contracts are skipped.
3. **The file isn't already in the set,** by name stem or hash.
4. **It's within limits:** at most 5 linked files per RFP, and inside the posting step's limits (25 MB a file, 60 MB per RFP, 2 seconds between requests to a site, GET only, no cookies, robots.txt honored).

**How a fetched file is used.**

- **Saved alongside the others.** It goes into `resources/` with the others, marked `source: 'linked'`. Only the link's origin and path are stored, because a signed link's query string is a token.
- **Read and scored the same way.** It's read, matched to the RFP (its number or two distinctive title words, as for posting files) and scored like the rest. For a Strong Pursue it goes to Drive with the rest.
- **Never the solicitation, never required.** A linked file never becomes the solicitation and never counts as a required document. A failed or expired link can't turn a complete set into "Needs documents".
- **Fewer false blockers.** The scorer's "part of the scope wasn't read" blocker should no longer name a file that was linked and read.

**What the report says when a link fails.** A requirements file that was linked but couldn't be fetched (expired signature, login page, error) is named in the RFP's documents note. For example: "The RFP links a Responsible AI Requirements form that couldn't be downloaded; get it from the agency posting."

**What the audit records.** Audit lines list linked files with `source: 'linked'`, the outcome of each fetch, and the links that were skipped and why (host, name, limit).

## Acceptance

- **An offline fixture shaped like Newport News.** The solicitation PDF has four OpenGov storage links (Byrd certification, IT security matrix, Service Category form, Responsible AI Requirements). The job:
  - fetches the IT security matrix and the Responsible AI Requirements;
  - skips the Byrd certification and the Service Category form;
  - records all four in the audit.
- **A dead link on a complete set** leaves the RFP scored as before, with the documents note naming the missing file.
- **Unlisted hosts:** links to a federal policy site or another agency's site are never requested.
- **Flag off:** the job behaves exactly as today. No requests are made, and the audit still lists the links it would have fetched.
- **Before switching on:** `npm run rfp:posting-probe` (or a sibling command) lists, for a past week, the linked files the job would fetch and their sizes, with no requests. A `--live` dry run makes the first-1-KB requests only after agreement, as for the posting step.

## Out of scope

- **Signing in to anything,** or filling in or submitting forms.
- **Downloading paperwork forms for the proposal team.** Proposal assembly would benefit, but it's a separate decision.
- **The rescore and the Tuesday refresh:** they still never download. A rescore after the Friday run would read whatever the Friday run saved.
- **Turning on the posting step** (`RFP_POSTING_FETCH_ENABLED`) or changing what it does.
- **Any crontab or scheduler change** beyond exporting a new flag in the cron wrapper.

## Constraints and risks

- **Requests to new places.** Today the Friday job requests only HigherGov, plus agency postings once that flag is on. This adds requests to the agency's own site and to OpenGov's file storage. They are anonymous GETs, the files are public, and the agency linked them in its own RFP. Each is still an outbound request from the VM.
- **Signed links.** Some OpenGov links carry an expiring signature (the Byrd form did; the Responsible AI file did not). An expired link is a fetch failure, never a retry loop.
- **Scoring input changes.** The scorer reads more text for some RFPs: more evidence, a slightly longer prompt, and scores that can move. A requirements file can surface a real blocker, such as a security certification the RFP only states in an attachment.
- **Names lie.** The classifier read a certification form as the solicitation. That's why a linked file is never treated as the solicitation and the name rule is an allow-list of requirement words.
- **Rollback.** Turning the flag off restores today's behavior. Saved files stay in `resources/` and Drive; nothing is deleted.

## Decisions (December 15, 2026)

Recorded by J Garibay. These were the spec's open questions; each went with the recommended option.

1. **Build it.** Build the fetch as proposed instead of only listing the linked files in the report. With the flag off, the job still lists the files it would have fetched, so the report-only behavior comes with it.
2. **Flag.** A new flag, `RFP_LINKED_FETCH_ENABLED`, separate from `RFP_POSTING_FETCH_ENABLED`. It defaults to off and is exported in the cron wrapper. The posting flag stays as it is.
3. **Hosts.** The agency's own site plus OpenGov's storage bucket, as a `documentHosts` entry on OpenGov in `rfp-portals.mjs`. Other file hosts (Bonfire, BidNet) are added one at a time, each after a probe.
4. **Which files.** Requirements only. Paperwork forms are not fetched; fetching them for the proposal team is a possible Phase 2, once Shortlisted RFPs need assembling.
5. **Classifier fixes go in the same build.** On the names found on December 11:
   - "Byrd_Anti-Lobbying_Certification…" is a form, not the solicitation.
   - Maryland's Cybersecurity Guidelines and TSA's security training clause are requirements, not `other`.
   Each case gets a test.
6. **First run.**
   1. Run the offline probe on December 11 (no requests) and review the list of files it would fetch.
   2. Switch the flag on for one Friday and check the audit.
   3. Not on December 18, which is already the first live Friday for PRs #96 and #100. The earliest is December 25 or the first Friday after it that runs.

## As built (December 15, 2026)

- **Code:** `planLinkedDocuments()` and `fetchLinkedDocuments()` in `posting-documents.mjs`; wired into the Friday job after the posting step, for complete sets only (an incomplete set isn't scored, so its links would go unread). `extractManifestEvidence()` keeps a linked file from being the solicitation or required.
- **Flag:** `RFP_LINKED_FETCH_ENABLED`, exported as 0 in the cron wrapper.
- **Hosts:** the agency's site counts only when its posting isn't a login portal (`knownPostingOutcome()` is null). File hosts are a separate `linkedHosts` list on the portals in `rfp-portals.mjs`, not `documentHosts`, so the posting step's hosts (Jaggaer's) aren't added without a probe. Today it is OpenGov's storage bucket only.
- **Which PDFs:** a posting file marked `match: 'unmatched'` (another RFP on a city's bid board) is never read for links.
- **File test:** a link counts as a file by the posting step's rule (`looksLikeFile()`): the readable extensions, including `.txt` and `.xml`, or a known download path.
- **Matching:** the posting step's title match is not applied, because the RFP itself linked the file; a generic security policy wouldn't name the RFP.
- **Failures:** a linked file that fails isn't a manifest row. It is in `manifest.linked` and the audit's `documents.linked`, and the report card says "Not read: …".
- **Classifier:** a solicitation-named file with anti-lobbying, lobbying certification or disclosure, non-collusion, affidavit, W-9, debarment certification or drug-free-workplace wording is a form, unless its text reads as the RFP. The security words (cybersecurity, safeguarding) are in the linked-file name rule only, not in the classifier, so HigherGov's own sets are classified as before: in the classifier they would have made an unreadable "Cybersecurity Guidelines" file required and turned "RFP … Cybersecurity Assessment Services" into requirements (review of this PR). The Maryland and TSA names in the tests are reconstructed from this spec's descriptions; the probe will show the real ones.
- **Budget:** the run's 15 minutes for linked files (and for the posting step) count from the first RFP that needs a request, not from the start of the run, which is spent scoring.
- **Report wording:** "wasn't downloaded", since a file the run's budget or robots.txt stopped was never requested.
- **Probe:** `node scripts/rfp-linked-probe.mjs <run date>` runs on the VM from the workspace, since the PDFs are only there. It is in `workspace/scripts`, not `devtools`, so it deploys with the job.
- **Tests:** `devtools/rfp-linked-documents.test.mjs` (Newport News-shaped fixture, flag off, dead link, hosts, limit, duplicates, completeness, probe) and `devtools/rfp-linked-run.test.mjs` (whole Friday runs: fetched, dead link, flag off).

## December 11 probe (December 15, 2026)

The probe, run on the VM with no requests, found 22 of 81 RFPs linking to files: 7 would be fetched and 64 skipped (43 by host, 21 by name). Newport News's Responsible AI and IT Security Policy Requirements were chosen and its forms skipped. It showed three problems, fixed in a follow-up PR:
- **Forms chosen.** Four M-NCPPC forms, "… - Attachment D (REQUIRED)" through G, were chosen because "Attachment" gives the classifier's `requirements` role. Now only the name's own words count, and paperwork words (affidavit, certification, form, agreement, contract, checklist, disclosure, declaration, W-9, insurance) skip a file even when it also says "requirements", like Maryland's "Living Wage Requirements Affidavit".
- **PDF limit.** Maryland's GIS RFP has 27 PDFs and its solicitation is the 15th; only 10 were read. Now 30 are read, the solicitation first.
- **Maryland's host.** Its posting is on eMMA, which the job never requests, so the agency's site didn't count, and its Cybersecurity Guidelines are on `doit.maryland.gov`. Now a posting on a `.gov` or `.us` domain gives the agency's site even when the job doesn't request that portal. A vendor portal's domain never does.

TSA's CUI and security training clauses are on TSA's SharePoint, which needs a login; they are correctly skipped by host.

## References

- `workspace/scripts/posting-documents.mjs`: `extractPdfLinks()`, `fetchPostingDocuments()` (summary-PDF links, form dropping, limits)
- `workspace/scripts/rfp-portals.mjs`: OpenGov `fetch: false`; `documentHosts`, `linkedHosts`
- `workspace/scripts/highergov-document-flow.mjs`: `classifyDocumentRecord()`
- `workspace/scripts/weekly-rfp-pursue-decision.mjs`: `extractManifestEvidence()`, where posting rows join the set
- [Agency posting spec](../2026-11-03__rfp-posting-documents/spec.md), [document qualification](../../domains/rfp/document-qualification.md)
