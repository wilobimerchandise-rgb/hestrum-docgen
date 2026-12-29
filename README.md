# Hestrum DocGen

Quotations, invoices, receipts, credit notes and waybills for Hestrum Projects & Services Limited.
Built step by step from the Hestrum DocGen Expert Prompt Playbook v6.0. This repository holds the tested database core and money engine so far.
The staff screens and the other edge functions are not in this repository yet (see "Not built yet").

## What is in the repository

| Path | What it is | Playbook |
| --- | --- | --- |
| `src/money.ts`, `src/money.test.ts` | Money engine: integer kobo, basis points, quantity in thousandths, one rounding rule. Golden vectors G1 to G7, a 5,000-case property test | Section 8 |
| `src/email/worker.ts`, `src/email/db.ts`, `src/email/worker.test.ts` | The email sender: sends the queued outbox messages, records the result, retries on the database's ladder; plus the job that queues reminders and alert emails. Provider-independent (mail provider, Owner address lookup and database are passed in) | 9.4, 10.4 |
| `src/render/worker.ts`, `src/render/db.ts`, `src/render/worker.test.ts` | The PDF worker: claims render and preview jobs, has the PDF drawn, checks the result, stores it, and records it through the database. The PDF engine and the file storage are passed in | 7.3, 7.4, 10.5 |
| `src/render/template.ts`, `src/render/words.ts`, `src/render/template.test.ts` | The document template: turns an issued snapshot or a draft preview payload into the A4 page (HTML) and the page footer for the PDF engine; amount in words | 7.6, 7.9, 11.5, 11.5a |
| `src/render/logo.ts`, `src/render/logo.test.ts`, `assets/brand/` | The business logo on every document (Playbook 7.6). The template draws a 20 mm mark in the letterhead and, behind the text on every page, 24 copies of the mark in staggered rows at 10 percent strength (`WATERMARK_OPACITY` in `src/render/template.ts`; a draft preview keeps its DRAFT mark as well). The picture is stored once in the PDF, so a page adds about 9 KB. `logo.ts` loads the PNG for the worker: by default `assets/brand/hps-logo-256.png`, or the file named by `RENDER_LOGO_FILE`, or `none` to print without a logo on purpose. A missing or damaged file stops the worker at start (exit code 2) instead of printing documents without the logo. `assets/brand/hps-logo.png` is the original for print and design; `hps-logo-512.png` is a screen copy. The tests print real PDFs and measure the pixels: the watermark must be visible but never bold, on every page, and the words and page count must not change. |
| `src/render/engine.ts`, `src/render/engine.test.ts` | The PDF engine: prints the template's page in a locked-down headless Chromium with Inter embedded (latin, latin-ext and vietnamese subsets, so Ọ Ẹ Ụ Ị print in Inter and not a fallback font), and reads the finished PDF back for its page count and text | 7.3, 7.4 |
| `src/render/stamp.ts`, `stamp-font.ts`, `stamp.test.ts`, `stamp-fit.json`, `scripts/stamp-fit.mjs` | The auto-stamp drawing, 11.11 step 3. `buildStampSpec(...)` makes the specification stored at issue (business name in capitals, status PAID / PART PAID / ISSUED, Lagos date, colour, pinned font, layout `stamp-v1`); `renderStampSvg(spec)` draws it as vector text: 62 x 32 mm, turned -3 degrees, 85% opacity, double border, white fill, inside a 64 x 36 mm reserved area. The name starts at 16 pt and shrinks by 0.25 pt to 7 pt, on one row or two balanced rows; `fitName(name)` returns the exact reason when it cannot fit (D25). Widths come from the Inter Bold font file itself (`stamp-font.ts`), kerning is switched off so measured width equals drawn width, and tests check this in a real Chromium. `stamp-fit.json` records the measured longest name (72 characters for the reference wording); after any font or layout change run `npm run stamp-fit` (a test fails until you do). The database side of D25 is migration 0030 (a test proves SQL and TypeScript give the same answer). NOT yet built: the stamp is not yet placed in the PDF template or the snapshot (step 4) | 11.11 |
| `src/render/authorisation.render.test.ts` | Real-Chromium tests of the authorisation block, 11.11 step 4 (T-69, T-72, T-74, T-76 to T-80, T-88). Each PDF is also turned into a picture with `pdftoppm` (poppler), and the signature (a solid blue test picture) and the stamp (a solid red test colour) are found by colour, so sizes, the 6 mm clearance, left/right placement and "last page only" are measured on what was really printed. Needs `pdftoppm` on the machine (the CI image has it; on Ubuntu `apt-get install poppler-utils`) | 11.11 |
| `src/render/signature.ts`, `src/render/signature.test.ts` | Signature cleaning, step 2 of 4 of playbook 11.11: turns a photo of a signature (or a finger drawing) into a transparent black-ink PNG of at most 900 px, with no metadata, using `sharp` (libvips). `cleanSignature(bytes)` first checks the bytes (size, real file type, nothing hidden after the image), then removes the shadow, keeps the ink, drops specks, crops, and refuses with a code: `BLURRY`, `TOO_FAINT`, `BLANK`, `MULTIPLE_MARKS`, `TOO_SMALL` (show the one playbook message for all five) or a safety code. The thresholds are guesses tuned on made-up images only and are NOT frozen: they stay open until real photos are tested. The worker loop that calls it, the storage calls and the screens are not built yet | 11.11 |
| `src/render/signature-worker.ts`, `signature-io.ts`, `signature-main.ts`, `signature-worker.test.ts` | The signature cleaning worker, 11.11 step 2 (the loop around `signature.ts`). Run `node src/render/signature-main.ts` every minute as the `render_worker` role. It asks the database for waiting upload tickets, reads each temporary upload from `signature-tmp/<ticket id>`, cleans it, stores the PNG as `signatures/<sha-256>.png` BEFORE recording the result, then deletes the original (anything left is swept next run). A storage fault or a crash never refuses the Owner's signature: the ticket stays waiting until its 10 minutes end. Settings: `RENDER_DATABASE_URL`, `SUPABASE_URL`, `STORAGE_TOKEN`, `STORAGE_BUCKET`, optional `SIGNATURE_DEADLINE_MS`. Exit codes as the PDF worker (0, 1, 2, 3, 4). Tested against the real migrations and a local storage server, NOT the hosted Supabase Storage | 11.11 |
| `src/render/storage.ts`, `src/render/main.ts`, `src/render/main.test.ts` | The program that runs the render worker once and exits: settings from environment variables, connection as `render_worker`, the PDF engine, and file storage on Supabase Storage | 7.3, 7.4, 10.5 |
| `db/migrations/0000_profiles.sql` | Staff profiles, exactly one active Owner | 10.1 |
| `db/migrations/0001_subscription.sql` | Annual-only subscription, access mode derived from dates, hidden Developer functions, maintenance log | 9, Appendix B |
| `db/migrations/0002_roles_audit.sql` | Capability catalogue, roles, caps, four-eyes, fresh MFA, audit log | 10.1 |
| `db/migrations/0003_money.sql` | The money engine again, in SQL, checked against the same vectors | 8 |
| `db/migrations/0004_documents_issue.sql` | Business settings, customers, documents, frozen snapshots, numbering, issue | 7 |
| `db/migrations/0005_drafts_customers.sql` | Draft save and submit, customer create and search | 7.2 |
| `db/migrations/0006_payments_receipts.sql` | Payments, WHT, allocation, receipts, reversals, adjustments | 7.6 |
| `db/migrations/0007_credit_notes.sql` | Credit notes | 7.7 |
| `db/migrations/0008_waybills.sql` | Waybills: drafts, issue, delivery, cancel, dispatch quantities | 7.9 |
| `db/migrations/0009_settings.sql` | Branding, VAT, prefixes, short-pay cap, 24-hour delayed bank-detail change | 9.x |
| `db/migrations/0010_export.sql` | CSV exports (fresh MFA) and the PDF ZIP job | 9.9 |
| `db/migrations/0011_sharing.sql` | Share links (token stored as a hash), preview, views, throttling | 7.8 |
| `db/migrations/0012_render_worker.sql` | Render queue for the PDF worker: lease, retry, mismatch alerts, re-render | 7.4 |
| `db/migrations/0013_sync.sql` | Offline devices, signed-intent ledger, waybill intents, Needs attention | 10.6, 12.6 |
| `db/migrations/0014_sync_invoice.sql` | Offline invoice approval with the approved-total check | 10.6 |
| `db/migrations/0015_draft_preview.sql` | Draft PDF preview with a DRAFT watermark and a 10-minute life | 7.4 |
| `db/migrations/0016_waybill_list.sql` | Waybill list and search | 7.9 |
| `db/migrations/0017_notifications.sql` | Email outbox, subscription reminders (30, 7, 1 days), owner alert emails and inbox, in-app banner | 9.4, 10.4 |
| `db/migrations/0018_document_list.sql` | List and search of quotations, invoices, receipts and credit notes, with derived balance, payment state and overdue | 7 (document screens) |
| `db/migrations/0019_reports.sql` | Owner dashboard numbers, receivables ageing with top customers, collections (capability reports.view) | roles table, Owner dashboard and Reports screens |
| `db/migrations/0020_grants_hardening.sql` | Closes permissions Supabase leaves open by default (anonymous access to subscription helpers, the fee, a view, sequences) and closes the defaults for new objects | 9 (security) |
| `db/migrations/0021_share_server_only.sql` | Closes the three customer share-link functions to visitors and signed-in people; only the server side (the service role, used by the share edge function) can call them, so a caller can no longer invent client keys to get around the rate limit | 7.5, 10.5 |
| `db/migrations/0022_document_pdf_path.sql` | `document_pdf_path(document)`: the file path, number and status of an issued document's PDF, for the staff PDF link function. Only an active person who could open that document gets it; works in every subscription state; changes nothing. |
| `db/migrations/0023_sync_device_key.sql` | `sync_device_key(device)`: a device's registered public key and whether it is revoked, for the sync edge function's signature check. Callable by `sync_service` only; changes nothing (not even last_seen_at). |
| `db/migrations/0026_catalogue.sql` | The item catalogue (`catalog_items`, playbook 12.2): name, unit, default price in whole kobo (string on the wire), archive flag; unique active names, at most 2000 active items. Written only by the Owner (`settings.manage`, no new capability: the playbook's catalogue stays at 20), audited, unknown keys refused, control characters refused in names and units. Anyone who can draft reads it; only the Owner sees archived items. A catalogue version goes up on every change; `sync_pull` returns it as `catalog_version` and `sync_catalogue` (signed `/catalogue` route) returns the active list. `save_draft` takes an optional `base_revision` and refuses an older one with `STALE_REVISION` (playbook 12.6 "Conflicts"), and returns the new `revision`. | 12.2, 12.6 |
| `db/migrations/0027_customer_import.sql` | Customer CSV import with preview and reversal by batch (`import_batches`, `customers.import_batch_id`, playbook 12.2 "imports" and T-20). `preview_customer_import` writes nothing and returns a verdict per row (ok, duplicate by NORMALISED phone against saved customers, duplicate inside the file, invalid with reason codes) plus a hash of the verdicts; `commit_customer_import` re-checks every row, refuses unless the hash is the one previewed (`IMPORT_CHANGED`), writes only the ok rows as one audited batch; `reverse_customer_import` deletes the whole batch or nothing (`REVERSAL_BLOCKED` when a customer is already used by a document or payment) and is recorded. Owner only (`settings.manage`, no new capability); commit and reverse need fresh MFA; at most 1000 rows and 2 MB. Hostile names (`=`, `+`, `-`, `@`, tab, quotes, Unicode) are stored as plain data; the export (0010) neutralises them on the way out. | 12.2, T-20 |
| `db/migrations/0028_chain_anchor.sql` | Log integrity: detect and anchor (playbook 10.3, Appendix B). `chain_checks` (insert-only, one row per Lagos week) and `run_weekly_chain_check()` (runs as `email_worker`): verifies the issued-snapshot chain and the maintenance-log chain, and compares with LAST week's record (the old head must still be there with the same hash and the same row count, which is what shows a deleted newest row, or a chain recomputed so that it verifies; the audit log is checked by count). Queues one anchor email per week to the Owner and one to the independent mailbox (a recipient ROLE, `anchor_mailbox`: no address is stored here) with the counts and latest hashes; a failure also raises an in-app Owner alert and an alert email. `list_chain_checks()` (Owner, `audit.view`) shows the history. `log_ship_batch()` (new role `log_shipper`) hands the audit and maintenance rows, in pages, to the off-site sink. Not here: the email provider, the sink account, the schedule. | 10.3, App. B |
| `db/migrations/0029_signature_stamp.sql` | Signature and stamp, step 1 of 4 (playbook 11.11): insert-only signature versions, the single settings row (current version and the two toggles), 10-minute upload tickets, and the Owner functions `prepare_signature_upload`, `save_signature`, `remove_signature`, `set_signature_toggles`, `get_signature_settings` (Owner only, fresh MFA, full access, audited, Owner alert and email). Worker functions record the cleaning result so the browser never names a hash or path. `authorisation_snapshot()` is built here and spliced into issuing in step 4. The cleaning, the stamp text and its length rule, and the PDF block are NOT in this migration | |
| `db/migrations/0030_stamp_name_fit.sql` | The Business Name block for the stamp, decision D25 (playbook 11.11). Stores the Inter Bold glyph widths and the upper-case mapping as data (the block between the GENERATED markers is made by `node scripts/stamp-sql.mjs --write`; never edit it by hand, and after the migration has run anywhere a font or rule change needs a NEW migration). `stamp_fit(name)` is the stamp fit rule in SQL, whole-number arithmetic only. `save_branding` now refuses a Business Name that cannot print on the stamp, with the exact reason in the error DETAIL (`does not fit ... at the smallest size (7 pt)` or `cannot print: <characters>`) and the code in HINT, unless a short stamp name that fits is set. New Owner functions: `set_stamp_name(text)`, `get_stamp_settings()`, `check_stamp_name(text)` (live check while typing). A Business Name saved before this migration is not changed; `get_stamp_settings()` shows if it does not fit | 11.11 |
| `db/migrations/0031_authorisation_snapshot.sql` | The authorisation block frozen at issue, playbook 11.11 step 4 (T-73, T-75, T-76). Adds the stamp colour setting, `stamp_date_text` (DD MON YYYY, Lagos date) and `authorisation_for(status, date)`, then replaces the four issue functions (invoice and quotation, receipt, credit note, waybill) so each snapshot also carries `authorisation`: signature hash, the two switches, Owner name and the full stamp specification. An unfit or blank stamp name stops issuing before anything is numbered. The public share page does not receive it | 11.11 |
| `db/migrations/0032_signature_ticket_status.sql` | `get_signature_ticket(ticket)`, the one read the Signature and Stamp screen needs (11.11 step 6): for the Owner who asked for the ticket, its state (waiting, cleaned, rejected, saved or expired), the refusal reason, the cleaned picture size, and the cleaned file's path for the server function that signs the preview. Changes nothing; another person's ticket and a made-up one get the same answer | 11.11 |
| `db/migrations/0033_my_session.sql` | `get_my_session()`, the one read the staff app makes after sign-in: who the person is, their role, their capabilities (cap amounts as text) and the access mode. It only decides what the app shows; every action is still checked by the server. |
| `db/migrations/0034_document_detail.sql` | `get_document_detail(id)`, the read behind the Document detail screen: header, lines, totals, payment position, the payments that settled an invoice and a timeline built only from recorded facts. A document the person may not read is reported exactly like one that does not exist. Reads only; no bank references or evidence paths are returned. |
| `db/migrations/0035_payment_screens.sql` | `list_pending_payments(limit, offset)` and `list_open_invoices(customer)`, the two reads behind the Record payment and Confirm payment screens. Pending payments, oldest first: the Owner and anyone with `payments.confirm` see all, a person with only `payments.record_evidence` sees their own, everyone else is refused; each row says `mine` (four-eyes) and never carries the evidence path or the key. Open invoices: one customer's issued invoices with a balance, oldest due date first, at most 100. Both only read, and work in every access mode | 7.2, 8 |
| `db/migrations/0025_sync_pull.sql` | `sync_pull`: what the phone downloads. A change feed (`doc_changes`, one row per document with an ever-growing `seq`, kept by triggers on documents, document lines, waybills and waybill lines); the cursor is that `seq` as a string; changes are served 5 seconds after they are made and the feed stops at the first unsettled one; each person gets exactly the documents the `documents` row-level security shows them. `sync_service` only. | 12.3, 12.6 |
| `db/migrations/0024_sync_contract.sql` | The 12.6 server contract: a `revision` number on every document; invoice approvals carry what the approver saw (base revision, VAT state, VAT rate, total) and are checked in the playbook's order after the authority checks (STALE_REVISION, then RATE_CHANGED, then TOTAL_CHANGED; the issue is rolled back so no number is used); `depends_on` between queued actions (DEPENDENCY_PENDING, DEPENDENCY_REJECTED); `sync_note_bad_signature` for INVALID_SIGNATURE security notes. Callable by `sync_service` only. | 10.6, 12.6 |
| `supabase/functions/sync/crypto.ts`, `handler.ts`, `deps.ts`, `index.ts`, `sync.test.ts`, `scripts/make-lease-key.mjs` | The device sync function: signed lease requests and signed queued actions from the phone app (section 10.6, 12.6) | 10.6, 12.6 |
| `web/sync/codec.js`, `messages.js`, `device-key.js`, `idb-store.js`, `lease.js`, `client.js`, `sync-client.test.ts`, `idb-store.test.ts` | The phone side of device sync: the non-extractable signing key and where it is kept, the signed texts, the offline lease check and the read-only / wipe rules, and the client that talks to the sync function | 10.6, 12.6 |
| `web/import/customer-csv.js`, `customer-csv.test.ts` | The browser's CSV reader for the customer import screen (pure text in, rows out; the server judges every row again). Reads RFC 4180 (quotes, doubled quotes, line breaks inside quotes, CRLF/LF/CR, a leading BOM), maps the header (name or customer name, billing_address or address, contact_person or contact, phone, email, notes; `created_at` and other columns are ignored and reported), refuses a whole file whose shape is wrong (missing name or address column, a field twice, a row wider than the header, an unterminated quote, over 1000 rows or 2,000,000 characters), and takes off the ONE apostrophe the export adds before `=`, `+`, `@`, `-`, tab or CR so an exported file reads back. No screen is built yet. | 12.2, T-20 |
| `db/tests/*.test.mjs` | One SQL test file per migration area; they run every migration in an in-memory Postgres (PGlite). `bootstrap.test.mjs` runs the bootstrap block from this README | Appendix B |
| `.github/workflows/ci.yml` | The CI gates on every push to main and every pull request. Job `gates`: lockfile committed, `npm ci`, `npm audit --audit-level=high`, lint, secret scan, migrations-only-added check. Job `tests`: `npm ci`, install Chromium, `npm test` | |
| `scripts/lint.mjs`, `scripts/secret-scan.mjs`, `scripts/migration-check.mjs`, `scripts/ci-tools.test.mjs` | The three zero-dependency CI gates and their tests (`npm run lint`, `npm run secret-scan`, `npm run migration-check`, `npm run test:ci-tools`). Lint fails on `var`, `innerHTML`, `console.log`, to-do and fix-me markers and commented-out code in shipped code (test files excluded; four written waivers are listed in `scripts/lint.mjs`). The secret scan fails on private keys, service-role keys, provider tokens, database addresses with passwords, secret-named variables with a value, a committed `.env`, and on the name of the service key anywhere in `web/`, `dist/`, `build/` or `public/`. The migration check fails on a stray, mis-numbered or empty file in `db/migrations`, and, with `--base <ref>`, on any migration that was edited or deleted instead of added | |
| `web/signature/smoke.test.ts` | Playwright smoke run of the Signature and Stamp screen against a pretend project: sign-in with the authenticator code, upload, rejection, finger drawing, remove, toggles, stamp name, layout at 375/768/1280 px, and a run where the browser is really offline | |
| `app/` | The staff app (React, TypeScript, Vite, per ADR-003): `index.html`, `vite.config.ts`, `tsconfig.json`, `src/` (`main.tsx`, `App.tsx`, `config.ts`, `app.css`, `lib/`, `state/`, `components/`, `pages/`) and `tests/` | |
| `app/tests/lib.test.ts`, `app/tests/smoke.test.ts` | 14 Node tests of the app's rules (money and date text, routes, who sees what, checking of server answers) and a Playwright run of the BUILT app against a pretend project (menu per role, access banners, every list state, offline, sign-in errors, a refused token, layout at 375/768/1280 px, nothing in browser storage) | |
| `scripts/bundle-budget.mjs` | Build gate: first-load JavaScript at most 200 KB gzipped, no service key or private key in any built file, no inline script (`npm run test:app` runs it) | |
| `web/share/smoke.test.ts` | Playwright smoke run of the share page, including a run where the browser is really offline (`setOffline`) | |
| `package-lock.json` | Locks every dependency version. CI installs with `npm ci`, which fails if it and `package.json` disagree. Commit it | |

Test files: `subscription`, `roles`, `money_sql`, `issue`, `drafts`, `payments`, `credit_notes`, `waybills`, `settings`, `export`, `sharing`, `render`, `sync`, `sync_invoice`, `sync_contract`, `sync_pull`, `catalogue`, `customer_import`, `chain_anchor`, `signature`, `signature_ticket`, `waybill_offline`, `my_session`, `evidence_13_2a`, `stamp_name`, `authorisation`, `preview`, `pdf_path`, `sync_key`, `waybill_list`, `notifications`, `document_list`, `document_detail`, `payment_screens`, `reports`, `grants`, `bootstrap`.

## Requirements

Node.js 22.18 or newer (the tests run TypeScript directly). PostgreSQL 15 or newer for the migrations (Supabase).
The PDF engine tests print real PDFs and need the Chromium browser that Playwright uses. Install it once after `npm install`:

```
npx playwright install chromium
```

## Run the tests

```
npm ci
npm test
```

`npm test` runs lint, the secret scan, the migration check and their tests, the type checks, the money tests, the email sender tests, the render worker and template tests, the PDF engine and render program tests (real browser), the share page tests and its online and offline smoke runs (real browser), then the SQL tests. It must exit with code 0.
Single parts: `npm run lint`, `npm run secret-scan`, `npm run migration-check`, `npm run test:ci-tools`, `npm run typecheck`, `npm run test:money`, `npm run test:email`, `npm run test:render`, `npm run test:engine`, `npm run test:signature`, `npm run test:sql`. One file: `node db/tests/sync.test.mjs`.

## Apply the migrations

Run every file in `db/migrations/` in name order, once, on an empty Supabase project: `0000` to `0035`. Run them as the `postgres` role (the SQL Editor does): migration `0020` sets default privileges for objects that role creates later.
Never edit a migration that has been applied; add a new numbered file instead.
The migrations were tested on PGlite only, not yet on a hosted Supabase project. Apply them to a new project first and run the bootstrap below.

## Go-live bootstrap (done once, by the Developer, in the Supabase SQL editor)

Use the values frozen in the Phase 0 decision log (C2, C4 to C8). The numbers below are the draft values from Playbook section 1.
Replace `OWNER-USER-ID` with the Owner's id from Authentication > Users after the Owner has been invited,
and `DEVELOPER-USER-ID` with the Developer's id.
This block is run by `db/tests/bootstrap.test.mjs` on every `npm test`, so it cannot drift from the migrations.

```sql
-- 1. Frozen commercial configuration (draft values: trial 14 days, grace 7 days, reminders 30/7/1, price notice 30 days)
insert into commercial_config (trial_days, grace_days, reminder_days, price_notice_days)
values (14, 7, '{30,7,1}', 30);

-- 2. Annual fee in kobo (C2 x 100). Draft value: 1,000,000 naira
insert into plan_prices (effective_from, annual_fee_kobo) values ('2000-01-01', 100000000);

-- 3. The Owner profile (exactly one)
insert into profiles (user_id, full_name, role, role_id)
values ('OWNER-USER-ID', 'Owner full name', 'owner', (select id from roles where is_owner));

-- 4. Business settings (one row; nothing can be issued without it). The Owner then sets the address and contacts (Settings > Business) and the bank details (Settings > Bank; the first entry takes effect at once, later changes wait 24 hours). Nothing can be issued until bank details exist.
insert into business_settings (business_name, address)
values ('Hestrum Projects & Services Limited', 'Address to be set in Settings');

-- 5. Start the subscription with the free trial (C4 = none). For included access, use an annual row instead (see 0001).
insert into subscription (plan, trial_ends_at) values ('trial', now() + interval '14 days');

-- 6. Register the Developer account as a platform admin (never a profile)
insert into platform_admins (user_id) values ('DEVELOPER-USER-ID');
```

Afterwards the Owner signs in, sets a cap for the Cashier and Deputy approver roles (they have no authority until a cap is set),
and assigns staff roles in Settings > Team.

## Service roles (not covered by the tests on a hosted project)

`0012` creates the role `render_worker`, `0013` creates `sync_service` and `0017` creates `email_worker`. All three are created with no login. Each can run only the functions named in its migration.
To use them, the Developer gives each a login and a long random password in the Supabase SQL editor, and keeps the passwords in the edge function secrets,
never in the repository: `alter role render_worker with login password '...';`, `alter role sync_service with login password '...';` and `alter role email_worker with login password '...';`.
Whether the hosted pooler accepts these custom roles has not been tested here.

## The email sender

`src/email/worker.ts` exports `tick(deps)`, the whole job in one call. Run it every 5 minutes: it queues due subscription reminders and owner-alert emails (the database deduplicates, so running often is safe), then sends the queue in rounds of 10 messages.
It connects as the `email_worker` role only (never the service key) and can call only the five outbox functions.

- A message is marked sent only after the provider accepted it, and is never marked failed once it was accepted. Every send carries the fixed idempotency key `email-outbox-<id>`; a provider that honours that key will not deliver a message twice even if the program crashes between sending and recording.
- Each send times out after 20 seconds, so a full batch finishes inside the database's 5 minute lease.
- The Owner address is checked before use (one plain address; no line breaks, lists or display names), and subjects lose line breaks, so a header can never be injected.
- Logs contain ids and outcomes only, never an address, a subject or a body.
- `tick` returns `ok: false` when a message was sent but could not be recorded, or when queueing failed, and throws when the database cannot be reached, so the scheduler sees the run fail.

The program is passed three things: the database (`pgStore(client)` over a connection as `email_worker`), the Owner address lookup (`staticDirectory(address)` is provided), and the mail provider (`Mailer`: one `send` function). The mail provider and the entry point that wires these together are not written yet because the playbook does not name a provider.

## The render worker

`src/render/worker.ts` exports `run(deps)`, the whole job in one call. Run it every minute or so. It connects as the `render_worker` role only (never the service key) and can call only the eight render and preview functions.
Order of work: issued-document PDFs first, then draft previews (at most 20 jobs per run), then the stuck-job check, then the removal of expired preview files.

- A PDF is checked before it is stored: it must start with `%PDF-`, be at most 15 MiB, have 1 to 200 pages, and come with its extracted text. The path is `pdf/<document>/<job>-<attempt>.pdf`, so a retry never overwrites an earlier file (storage must refuse to overwrite).
- A job is drawn only within its database lease (5 minutes, timed from when the claim arrived on this machine). Drawing times out after 90 seconds or when the lease is nearly gone.
- If the database refuses the result (job taken over, stale snapshot), the stored file is removed again (3 tries), and the job is failed with the reason, except when the lease was lost, which is left to the new owner of the job.
- The first PDF of a document becomes the document's PDF. Later renders are verified by page count and extracted text, never byte for byte, and a mismatch raises an alert in the database.
- The sweep can only ever remove files named `preview/<document>/<job>.pdf`; any other path in the database answer is refused, so an issued PDF can never be deleted by it.
- Logs contain ids and outcomes only, never names, amounts or snapshot content.
- `run` returns `ok: false` when a result could not be recorded or a check or sweep failed, and throws when the database cannot be reached.

The program is passed: the database (`pgStore(client)` over a connection as `render_worker`), the PDF engine (`Engine.draw`: snapshot in, PDF bytes, page count and text out) and the file storage (`Storage.put`, `Storage.remove`).
The playbook leaves the PDF engine and the host open ("worker decision" in section 12), so neither is written yet.

## The document template

`renderPage({ kind, documentType, data }, theme)` in `src/render/template.ts` returns `{ html, footer }` for the PDF engine to print. It draws the invoice, quotation, receipt, credit note and waybill from the snapshot exactly as the database froze it (`kind: 'issued'`), or an invoice or quotation from a draft preview payload (`kind: 'preview'`, with the DRAFT watermark and no number).

- Every text from the snapshot is escaped, and the page carries a policy that allows no scripts, no network and no frames.
- Item tables and totals are fully bordered grids: collapsed borders, a repeating header, rows that never split, a thick totals grid kept together. Text is never smaller than 9 pt (8 pt only in the footer).
- Money is only formatted, never calculated: whole-kobo digit strings in, text out. A value that is not digits, a missing field or a wrong type throws `TEMPLATE_DATA_INVALID`, so the job fails visibly.
- Nothing depends on the clock, so the same snapshot always gives the same text (a re-render is checked by its text).
- The waybill carries no money anywhere. Its quantities are grouped by unit.
- The footer carries "Prepared by", the issue date, a thank-you line, the optional credit line and "Page X of Y" (the engine fills the page numbers).
- The brand colours (`#RRGGBB`) and the credit line text are passed in as `theme`; the playbook gives neither a value.

Known gaps: the footer shows the issue date but not the issue time, because the snapshot stores only the date; the discount row shows the amount but not its percentage, because the snapshot stores only the amount.

## The PDF engine

`createPdfEngine({ theme })` in `src/render/engine.ts` gives the render worker its `Engine`: `draw(input, signal)` returns the PDF bytes, the page count and the text of what was really printed (read back from the PDF itself with pdf.js). Call `close()` when the program ends.

- The template builds the page; bad data is refused before any browser starts.
- Each document is printed in its own fresh browser context, with JavaScript off and every network request refused. A page that tries to load anything fails the job with `NETWORK_BLOCKED` (the page also carries a policy that forbids it).
- The Chromium sandbox is on. Switch it off only inside a container that cannot run it: `createPdfEngine({ theme, chromiumSandbox: false })`. The tests do the same when the environment variable `ENGINE_TEST_NO_SANDBOX=1` is set.
- Inter (regular and bold, Latin and Latin Extended, which holds the naira sign) is embedded from the `@fontsource/inter` package, so a PDF looks the same on every machine.
- Page size is A4 with the footer in the bottom margin: "Prepared by", issue date, thank-you line, optional credit line, and "Page X of Y".
- A drawing that is aborted (the job's time or lease ran out) stops at once and the browser is ready for the next one. If the browser dies, the next draw starts a new one.

The theme (`brand`, `brandLight` as `#RRGGBB`, and `creditText`) is passed in because the playbook gives no values for them.

## Running the render worker

`node src/render/main.ts` runs the worker once and exits. Start it from any scheduler about every minute (a cron job, a platform scheduler). Each run is safe to overlap with another: the database hands every job to one worker only.
It needs the Chromium browser (`npx playwright install chromium`) and these environment variables. Keep their values in the host's secret store, never in the repository:

| Variable | Meaning |
|---|---|
| `RENDER_DATABASE_URL` | `postgres://` address, logged in as the `render_worker` role (see "Service roles"). The program refuses to run as any other role |
| `SUPABASE_URL` | The project address, `https://<project>.supabase.co` |
| `STORAGE_TOKEN` | The token used to write PDFs to the bucket |
| `STORAGE_BUCKET` | The name of the private bucket (it must already exist) |
| `BRAND_COLOUR`, `BRAND_LIGHT_COLOUR` | `#RRGGBB`: the table header fill and the Total row fill |
| `CREDIT_TEXT` | Optional. For example `Prepared with Hestrum DocGen`. Leave unset while the credit is off |
| `RENDER_CHROMIUM_SANDBOX` | Optional. `1` (default) or `0`, only inside a container that cannot run the sandbox |
| `RENDER_DEADLINE_MS` | Optional, 10000 to 3600000, default 600000. The whole run is stopped after this long |

Exit codes: `0` all good; `1` the run finished but a result could not be recorded, or a stored file was left behind (the log line `ORPHAN_FILES` names it); `2` wrong settings, no connection, or not the `render_worker` role; `3` the database failed during the run; `4` the run passed its deadline. Make the scheduler alert on anything but `0`.
Logs are one JSON line per event with ids and outcomes only. A wrong setting is reported by its name, never its value.

Storage (`src/render/storage.ts`): every upload says `x-upsert: false`, and any answer other than a clean success fails the upload, so a file is never overwritten. Only names of the form `pdf/<document id>/<name>.pdf` and `preview/<document id>/<name>.pdf` are accepted.
Which token to use is the Developer's decision. The service key works; a token that can write only to this one bucket is safer, but whether the hosted project accepts one has not been tested here.
How the hosted Storage service answers a duplicate upload is not documented in the pages I could read; the code does not depend on it (any non-success fails the upload, and every file name already carries the job number and attempt).

## The customer share function (`supabase/functions/share/`)

`handler.ts` holds every rule and uses only web-standard APIs; `deps.ts` makes the real database and Storage calls with plain `fetch`; `index.ts` only starts `Deno.serve`. `share.test.ts` (22 tests) runs the handler against fakes and `deps.ts` against a local fake HTTP server. `index.ts` is not run by the tests (Deno is not part of the test setup).

Routes (all under `/functions/v1/share`): `POST /resolve` and `POST /view` take `{"token": "<64 hex characters>"}`; `GET /preview/<token>` gives chat and social link previews (business name and document type only).
Rules: the client key is a keyed hash of the caller's address made on the server (callers cannot choose it); the PDF link is signed for at most 600 seconds and only after the database accepts the token; unknown, revoked, expired and malformed links all give the same 404; a rate limit gives 429; programs that fetch links on their own (chat previews, crawlers, scanners, no User-Agent) get the bare preview, are refused on `/resolve` and are never counted on `/view`; the token and the caller's address are never logged (a short hash prefix of the token is); every answer is `no-store`, `no-referrer`, `noindex` and cannot be framed.

Settings (`supabase secrets set NAME=value`; `SUPABASE_URL` and `SUPABASE_SERVICE_ROLE_KEY` are provided by the platform): `SHARE_ALLOWED_ORIGIN` (the customer page address), `SHARE_CLIENT_PEPPER` (random, at least 32 characters; changing it resets everyone's rate-limit and view history), `SHARE_BUCKET`, optional `SHARE_CLIENT_IP_HEADER` (default `cf-connecting-ip`) and `SHARE_TRUSTED_PROXY_HOPS` (default 1).
Deploy with `supabase functions deploy share --no-verify-jwt` (customers have no account). Before going live, check that the header named in `SHARE_CLIENT_IP_HEADER` is really set by your platform and cannot be set by the caller; if it were, the rate limit could be dodged.
Not verified against a hosted project: the exact answer shape of the Storage "sign" call. The code accepts only the documented shape and fails closed ("try again") on anything else.

## The customer share page (`web/share/`)

Three files the customer's browser loads: `index.html`, `share.css`, `share.js`, plus `format.js` (money, dates, the WhatsApp link and the page content built from the issued snapshot; no DOM, no network). It follows Google Modern Web Guidance (native elements, no libraries, ES modules, nothing stored in the browser). `web/share/share.test.ts` checks it against real snapshots from the real migrations and in real Chromium (`npm run test:web`; set `ENGINE_TEST_NO_SANDBOX=1` inside a container that cannot run the Chromium sandbox).

The link is `https://<page address>/<folder>/index.html#<64 character token>`. The token sits after the `#`, so no server, log or referrer ever receives it. The page asks the share function for the document, shows it, and sends one view beacon only while the page is visible to a person. It shows: business details, document title and dates, customer, the item grid (scrolls inside its own box on a phone), totals, bank details with Copy account number (invoices and quotations only), Download PDF, Message us on WhatsApp (only when the business phone is a Nigerian number it can turn into a WhatsApp link), notes. A cancelled document says so in words and offers no download or bank details. Before the 10 minute download link runs out the page offers a fresh one.
Before going live: open `index.html` and set `content` of the `share-api` meta tag to the address of the share function (for example `https://YOUR-PROJECT.supabase.co/functions/v1/share`, no trailing slash), and set `SHARE_ALLOWED_ORIGIN` of the share function to the address the page is served from. Serve the folder over https only. If your host lets you set headers, add `Referrer-Policy: no-referrer`, `X-Content-Type-Options: nosniff`, `X-Robots-Tag: noindex` and `Content-Security-Policy: frame-ancestors 'none'` (a meta tag cannot set the last one).
Known limits: chat apps (WhatsApp, Slack) cannot see a `#` token, so a pasted link previews as this static page, not with the business name; giving them the business-name preview means serving links through the share function's `/preview/<token>` route, a hosting decision the playbook does not make. The page has no business colours or logo yet (no values in the playbook, and no logo until 11.11), and no amount in words (the PDF has it). The WhatsApp message text ("Hello, I am writing about Invoice ...") is mine, not the playbook's.

## The Signature and Stamp screen (`web/signature/`)

Settings, Business details, Signature and Stamp (Playbook 11.11), Owner only and online only. Files: `index.html`, `signature.css`, `main.js` (starts it), `signature.js` (the screen), `api.js` (database and upload-function calls), `auth.js` (sign-in with email, password and the authenticator code, kept in memory only), `pad.js` (the finger drawing pad) and `logic.js` (the fixed texts and the pure rules). `signature.test.ts` (17 Node tests) checks the rules, the sign-in steps and every answer the database or upload function can give; `smoke.test.ts` is listed above.

Before going live: open `index.html` and set the three `content` values: the project address (`https://YOUR-PROJECT.supabase.co`), the project's PUBLIC key, and the signature-upload function address (`https://YOUR-PROJECT.supabase.co/functions/v1/signature-upload`). The public key is meant to be in a web page; the service key must never be put there. The page keeps nothing in localStorage, sessionStorage or cookies, so a reload asks for the password again; the staff app shell will replace `auth.js` when it exists.

How a change works: the Owner picks a photo (upload, camera or gallery) or draws; the function gives a ticket and a signed upload address; the photo goes straight to Storage; the render worker cleans it; the page shows a preview made from the cleaned image and "Use this signature" saves it. Every change asks for a fresh authenticator code when the database says the last one is old. ANY refused file shows exactly "Signature not clear, please retake on plain white paper with black pen." with a Retry button, and the saved signature stays. Offline, every control is disabled and the page says "Connect to internet to change signature."; nothing is queued.

Not verified against a hosted project: the exact answers of the sign-in (GoTrue) calls and of the Storage signed-upload call. Anything unexpected is treated as a failure, never as a sign-in or a saved file.

## Evidence for the playbook tests T-54 to T-88 (13.2a)

`db/tests/evidence_13_2a.test.mjs` ties every one of the 35 playbook tests to the real tests that prove it, by file and test title, and fails if a cited test is renamed or removed. It does not run them: the normal run does. 27 are fully evidenced. Eight are partial, and the file says in words what is missing for each: T-55 (the preview is an approximation), T-57 (thresholds wait for real photos), T-64 (device and request ID decision), T-65 (not checked on a hosted Storage project), T-78 and T-88 (print, download and WhatsApp are staff-app flows), T-84 (twenty truly parallel issues need a real Postgres) and T-87 (the phone side of offline waybills needs the staff app). `db/tests/waybill_offline.test.mjs` (6 groups) was added for T-84 and T-87: a retry with the same key returns the same number, twenty queued issues take consecutive numbers, a past delivery date is held as DELIVERY_DATE_BEFORE_ISSUE and the fix then works, an offline delivery before the issue is held, and a revoked capability is refused.

## The staff app (`app/`)

React, TypeScript and Vite, as decided in ADR-003, and nothing else: no router library, no component library, no CSS framework. `npm run build:app` writes a static site to `dist/app` that any plain file host can serve. Open `app/index.html` and set the project address and the PUBLIC key in the two `<meta>` tags (the service key must never go there); `hestrum-signature-page` is where `web/signature` is hosted, relative to the app. Two more optional tags: `hestrum-share-page` (where `web/share` is hosted, relative to the app; default `../share/`) and `hestrum-pdf-link-url` (the `pdf-link` function; blank means `<project address>/functions/v1/pdf-link`, and only an https address is accepted). The `pdf-link` function's `PDF_LINK_ALLOWED_ORIGIN` must be the address this app is served from, or the browser will refuse the Download PDF call.

What this first version of the shell does: signs in with email, password and the authenticator code (the sign-in lives in memory only; nothing is written to localStorage, sessionStorage or cookies, so a reload asks again); reads `get_my_session()` (migration 0033) and shows only the menu items the role may use; shows the access mode as the playbook words it (reminder, read-only with days left, and a full page when expired); shows a calm offline banner; and has Home (the Owner's numbers, in naira from whole kobo), Documents, Waybills (no money anywhere), Needs attention (with "Mark as dealt with"), Alerts (Owner) and Settings (a link to the Signature and stamp page). Each document in the list opens a Document detail page at `#/documents/<id>` (migration 0034): status, lines, totals, payment position, the payments that settled an invoice, and a history made only of recorded facts (created, submitted, approved and issued, share link created or turned off, opened by the customer, payment confirmed or reversed, voided). Customer "sent" is not shown because nothing records it yet. The page also has an Actions section whose buttons depend on the status, the role and the access mode: Submit for approval (a staff member's own draft), Approve and issue (asks to confirm), Return with a comment (Owner only, a reason is required), Void (a reason is required), Share with the customer (makes a link whose token is shown once, with Copy link and Send on WhatsApp, and lists earlier links with a button to turn each off) and Download PDF (a signed link that lives a few minutes; works in every access mode). In read-only and blocked modes only Download PDF is drawn. The Owner approves a draft directly, so the Owner is not offered Submit. The page is not told who made a draft, so a person with the draft capability sees Submit on every draft and the server answers NOT_YOUR_DRAFT for someone else's. Dialogs are native `<dialog>` elements. The Approvals page (`#/approvals`, shown to the Owner and to anyone with `documents.approve_issue`) lists the documents waiting for approval from `list_documents` with `p_status = pending_approval`; each card has Review (opens the detail page), Approve and issue and Return with a comment (Owner only), so a decision takes three taps from the menu. The list is in the server's order, most recently changed first, not oldest first. Waybills are not part of this queue. Payments (`#/payments`, shown to the Owner and to anyone with `payments.record_evidence` or `payments.confirm`) lists the payments recorded but not yet confirmed (migration 0035). An invoice that is issued and still owes money has a Record a payment button for people who may record evidence: amount in naira (read exactly into whole kobo; commas only as thousands separators), how paid, date (not in the future), bank reference. The Owner can confirm in the same step: the money is spread over the customer's open invoices (oldest due date first, or typed by hand, with a separate field for tax the customer withheld), the cash given to invoices must equal the payment exactly, and a note on how the money was checked is required. Everyone else records the payment as evidence and the Owner or an approver confirms it from Payments; a person who recorded a payment cannot confirm it unless they are the Owner. If the payment was recorded but the confirmation was refused, the form keeps the recorded payment and a retry confirms it without recording the money twice. Tax withheld is an amount field only: no rate is calculated for the person. The receipt is issued by the server. Right after a confirmation the dialog shows the receipt number and, for a person who may share documents, the same share panel as the invoice (create a link, Copy link, Send on WhatsApp for the receipt); a receipt's PDF may take a minute to be ready, and the panel then says so. Payments also has a Record a payment button for a person who may both record evidence and manage customers: it first finds the customer (at least 2 letters of the name or phone, through `search_customers`, 20 results at most), then continues as above. A person without `customers.manage` records from an invoice instead. No evidence file is uploaded yet. Every list handles loading, error with Retry, offline, denied, empty and ready. Hiding is only a convenience: every action is checked again by the server.

`npm run test:app` builds the app, checks the bundle budget and runs the app's tests. Not in this version: the document editor, attaching a photo of the payment evidence, a WhatsApp message to a number held on the customer record (the button opens WhatsApp so the person chooses the contact), the local database and offline queue on the phone (`web/sync/` has the pieces), the service worker and install prompt, Settings pages other than the link, and the Developer Maintenance page.

## The staff PDF link function (`supabase/functions/pdf-link/`)

`handler.ts` holds the rules, `deps.ts` makes the real database and Storage calls, `index.ts` only starts `Deno.serve`; `pdf-link.test.ts` (15 tests) runs the handler against the real database functions and the service layer against a local fake server. `index.ts` is not run by the tests (Deno is not part of the test setup).

A signed-in staff member sends `POST` with `Authorization: Bearer <their access token>` and one of `{"kind":"document","document_id":"<uuid>"}` or `{"kind":"preview","job_id":<number>}`. The answer is `{kind, url, expires_in, filename}`: a signed link that lives 600 seconds at most. A preview link is cut to the time the preview has left (and refused when under 5 seconds are left).
Rules: the database is asked AS THE CALLER with the caller's own token (functions `document_pdf_path`, migration 0022, and `preview_storage_path`), so the app's own rules decide who gets which file; only after the database says yes does the function use the service key, and only to sign that one path. A person without rights and a document that does not exist both get `404 not_found`; a PDF not drawn yet gets `409 not_ready`; a visitor token gets `403`; no or a bad token gets `401`. The path from the database must be a clean `pdf/<that document>/<name>.pdf` (or `preview/<id>/<name>.pdf`) or nothing is signed. Sign-in tokens, paths and document ids are never logged. Downloading works in every subscription state (it is a read).
Settings (`supabase secrets set NAME=value`; `SUPABASE_URL`, `SUPABASE_ANON_KEY` and `SUPABASE_SERVICE_ROLE_KEY` are provided by the platform): `PDF_LINK_ALLOWED_ORIGIN` (the address the staff app is served from), `PDF_BUCKET` (the bucket the PDF worker uploads to). Deploy with the platform's sign-in check on (the default): `supabase functions deploy pdf-link`.
Not verified against a hosted project: the exact error body PostgREST gives for a raised exception, the Storage "sign" answer shape, and that a function may import `../share/deps.ts` from its sibling folder at deploy time (if the deploy refuses, copy that file into `supabase/functions/_shared/` and change the import in `deps.ts`). No per-person rate limit and no download audit row exist (the playbook asks for neither). The ZIP of every issued PDF (9.8) is not served here: its worker is not built.

## The signature upload function (`supabase/functions/signature-upload/`)

`handler.ts` holds the rules, `deps.ts` makes the real database and Storage calls, `index.ts` only starts `Deno.serve`; `signature-upload.test.ts` (10 tests) runs the handler against the real database functions and the service layer against a local fake server. It is the server half of the Signature and Stamp screen (11.11 step 6).

A signed-in Owner sends `POST` with `Authorization: Bearer <access token>` and one of `{"action":"start"}` or `{"action":"status","ticket_id":"<uuid>"}`. `start` calls `prepare_signature_upload` AS THE CALLER (Owner only, full access, fresh multi-factor, all enforced by the database) and answers `{ticket_id, upload_url, expires_at}`; the browser sends the photo to `upload_url` with `PUT`. `status` calls `get_signature_ticket` (migration 0032) and answers `{state, reject_code, width, height, expires_at, preview_url}`; `preview_url` is a link to the cleaned picture that lives at most 300 seconds and never past the ticket. Refusals are one stable word each: `sign_in_required` 401, `fresh_sign_in_required`, `changes_not_allowed_now`, `not_allowed` 403, `not_found` 404, `try_again` 502. The browser never names a path or a hash, and no token, path or ticket id is logged.

Settings: `SIGNATURE_UPLOAD_ALLOWED_ORIGIN` (the address the staff app is served from), `PDF_BUCKET` (the bucket the signature worker reads and writes); `SUPABASE_URL`, `SUPABASE_ANON_KEY` and `SUPABASE_SERVICE_ROLE_KEY` come from the platform. Deploy with the sign-in check on: `supabase functions deploy signature-upload`. Set the bucket's own file size limit and allowed types (PNG and JPEG) in the project.

Not verified against a hosted project: the exact error body PostgREST gives for a raised exception, the Storage "create signed upload URL" answer shape (the code accepts only the documented `{"url": "/object/upload/sign/..."}`), and importing `../share/deps.ts` from a sibling folder at deploy time. Known limit: Supabase signed upload addresses live 2 hours and cannot be shortened or revoked singly; the ticket itself lives 10 minutes, uploads never overwrite, and the worker deletes the temporary file.

## The device sync function (`supabase/functions/sync/`)

`handler.ts` holds the rules, `crypto.ts` checks device signatures and signs leases, `deps.ts` makes the real database calls, `index.ts` only starts `Deno.serve`; `sync.test.ts` (20 tests) runs the handler against the real database functions as the `sync_service` role, with real ECDSA keys. `index.ts` is not run by the tests (Deno is not part of the test setup) and is not type-checked (it imports `npm:pg`).

Four routes, all `POST` with a JSON body and no sign-in header (the signature is the proof of identity):
- `/lease`: `{device_id, signed_at, signature}`. `signed_at` is epoch seconds and must be within 300 seconds of the server clock. The answer is `{lease}`, a standard ES256 JWS token the app can verify offline with the public key printed by `scripts/make-lease-key.mjs`. A revoked device or a deactivated user gets a SIGNED `{revoked:true, reason}` lease, so the app wipes itself only on a genuine message.
- `/catalogue`: `{device_id, signed_at, signature}`, signed as `hestrum-catalogue-v1` (device id and signed_at, one per line), same 300 second window and the same refusals as a lease. The answer is `{version, items}`: every active catalogue item (`id`, `name`, `unit` or null, `default_price_kobo` as a string), at most 2000. A person who may not draft gets the version and an empty list. The phone asks for it when a pull's `catalog_version` differs from the version it holds, and replaces its list. A price is a default only: a document line carries its own price and the server recomputes every total.
- `/pull`: `{device_id, signed_at, cursor, signature}`; `cursor` is `null` (from the start) or the digit string the last page returned, and it is part of what is signed (`hestrum-pull-v1`, device id, signed_at, cursor, one per line, an empty line for null). Same 300 second window as a lease. The answer is `{cursor, has_more, items, catalog_version, settings, server_time}`. Ask again with the new cursor while `has_more` is true; keep a cursor only after the page's items are stored. A retired device or person gets the same `401` as a bad signature. Each item is one document: id, type, status, `revision`, number, customer, discount, VAT state, dates, `total_kobo`, `seq` (money, quantities, revision and seq are strings); drafts and pending quotations/invoices carry their lines, issued ones do not; waybills carry their waybill row and lines. Open items: a deleted document would need a tombstone (no delete path exists yet), customer renames show on the next change to a document, and a transaction held open longer than 5 seconds is not covered by the settling delay.
- `/intent`: `{device_id, idempotency_key, nonce, kind, client_time, payload_json, signature}`. `payload_json` is the exact JSON text that was signed (max 8,192 characters). The answer is `{result:{intent_id, status, code, document_id, number, duplicate}}`; `status` is applied, ignored, attention or rejected, and a retry of the same key returns the same result with `duplicate:true`. A `409 dependency_pending` means the action named in the payload's `depends_on` has not reached the server yet: nothing was recorded, and the app sends it again after the earlier one.

How the playbook's 12.6 result codes appear: APPLIED is `status: applied`; DUPLICATE is `duplicate: true`; STALE_REVISION, RATE_CHANGED, TOTAL_CHANGED, ACCESS_GRACE, ACCESS_EXPIRED, FOUR_EYES and DEPENDENCY_REJECTED (and the others the database raises) arrive in `code` with `status` attention or rejected; CAPABILITY_REVOKED and DEVICE_REVOKED are `rejected`. INVALID_SIGNATURE is the identical `401`; for a registered device the server also writes one audit note an hour (kind only) for the Owner. Not built yet: `sync_pull` (what the phone downloads, including each document's `revision`) and payment intents.

What the device signs (ECDSA P-256 / SHA-256, 64 byte IEEE P1363 signature, base64url, 86 characters), with `\n` as a line break:
- lease: `hestrum-lease-v1`, device id, signed_at
- intent: `hestrum-intent-v1`, device id, idempotency key, nonce, kind, client time, payload_json exactly as sent

The registered public key may be SPKI or the raw 65 byte point, in base64 or base64url. An unknown device, a wrong key, an altered field, a stale time and a malformed signature all get the same `401 invalid_signature`; a bad request shape gets `400`; a database fault gets `502 try_again`. Logs carry only an 8 character device prefix and a bare error code, never the payload, the signature or the key.

Set up once:
1. `node scripts/make-lease-key.mjs <key-id>` prints `LEASE_KEY_ID`, `LEASE_SIGNING_KEY` (secret) and `LEASE_PUBLIC_KEY` (goes into the app).
2. In the SQL editor, as the owner of the database: `alter role sync_service with login password '<long random password>';` The function connects to Postgres directly as that role (PostgREST cannot switch to it); use the pooled connection string with that user.
3. `supabase secrets set SYNC_DB_URL=... LEASE_SIGNING_KEY=... LEASE_KEY_ID=... SYNC_ALLOWED_ORIGIN=<the address the staff app is served from>`
4. `supabase functions deploy sync --no-verify-jwt` (a phone with an expired session must still be able to ask; the signature is the check).

Not verified against a hosted project: `npm:pg` inside a Deno edge function, and that a function may import `../share/deps.ts` from its sibling folder at deploy time. No rate limit exists on this function. The phone-side code is in `web/sync/`.

## The phone side of device sync (`web/sync/`)

Plain ES modules with no page and no framework, so any screen can use them. `sync-client.test.ts` (14 tests, including the 409 answer, pull and catalogue) runs the client against the real sync handler and real database functions; `idb-store.test.ts` (1 test) runs the key store in a real Chromium, which the test setup already needs for the PDF engine (set `ENGINE_TEST_NO_SANDBOX=1` inside a container).

- `device-key.js`: `loadOrCreateDeviceKey(store)` makes an ECDSA P-256 key that is NON-EXTRACTABLE (it can sign but can never be read out) and returns its public half (SPKI, base64) for registration. A stored key that is readable-out or malformed is refused with `DEVICE_KEY_UNSAFE`, never replaced.
- `idb-store.js`: keeps that key in IndexedDB as a key object. Nothing secret goes in `localStorage`.
- `client.js`: `createSyncClient({baseUrl, deviceId, deviceKey, leasePublicKey, leaseKid})` gives `requestLease()`, `prepareIntent({kind, payload})` and `sendIntent(signedIntent)`. Every answer is a plain object with a `kind`: `lease`, `revoked`, `result`, `retry` (no network, time limit, server fault), `rejected` (the server did not accept the signature: unknown device, or the phone clock is more than 5 minutes off), `bad_request`, `invalid_response`, `invalid_lease` or `aborted`. Store the object `prepareIntent` returns in the queue and send that same record again on a retry; the server tells a retry from a new action by its key and nonce.
- `lease.js`: `verifyLeaseToken` checks the lease offline against the one public key built into the app (ES256 only, key id checked). `evaluateLease({claims, nowMs, lastServerMs})` answers `full`, `expiring` (24 hours or less left), `read_only` (expired; unsynced work is kept), `suspect` (device clock more than 5 minutes behind the latest server time seen; read-only until it syncs), `revoked` (wipe) or `none`. `canWrite` and `mustWipe` turn that into the two decisions. The app must save the `lastServerMs` the answer returns and pass it back next time.

Not built: the local encrypted database, the PIN or biometric unlock, the queue that stores and retries prepared actions, the sync centre screen, and the service worker. The ADR for encryption at rest (Playbook 10.6) is still to be decided. Checked only in Chromium; Safari and Firefox are not tested here.

## Not built yet

Staging and production deployment (no staging project is defined yet), a Playwright offline run of the app itself (only the share page exists), the mail provider adapter and the entry point that runs `tick` (the playbook names no email provider), the logo, the CANCELLED watermark (the worker passes only the snapshot, not the status), the ZIP-of-all-PDFs download function and the phone's local database, unlock and queue and the rest of the staff screens (the shell exists: see above),
the retention setting, the signature, stamp and logo handling, and the two-connection concurrency test
(the in-memory database used by the tests has a single connection, so row-locking under real concurrency is untested).

## Rules this code follows

- Money is always whole kobo as `bigint`. No floating point anywhere.
- Identity and role come from the server session, never from anything the browser sends.
- Access mode (full, read only, blocked) is derived from dates with the database clock.
- Audit, maintenance, price, payment, snapshot and sync-ledger records cannot be updated or deleted.
- Every change goes through a function that checks the capability first; tables are not writable by staff directly.


### The authorisation block on the PDF (11.11 step 4)

Every issued invoice, quotation, receipt, credit note and waybill ends with one block that is kept whole and is drawn only from the snapshot (`authorisation`, frozen at issue by migration 0031) and the signature picture the worker fetched. Bottom left: the signature picture centred above a dotted line (never taller than 28 mm, never wider than the 75 mm box, never enlarged beyond 200 dpi), then `Name: <Owner name>` and `Date: <document date>`. With no signature on file, or the switch OFF, only the dotted line and those two lines print. Bottom right: the stamp, drawn as vector text from the stored specification; stamp OFF removes the box. The waybill block also carries the receiver line and no money. A draft preview shows two empty outlined boxes marked "Added when issued". A snapshot from before migration 0031 has no `authorisation` key and prints exactly as it did.

How it paginates: the last item row, the totals and the block sit in one kept-whole group, so when they do not fit under the table they move together to the next page, and the block is never alone. The last row is drawn as a second, header-less table so the browser keeps it with the totals (a plain "keep with next" on the last row is ignored by Chromium when the group cannot stay whole). The render worker fetches `signatures/<sha256>.png` only when the snapshot shows a signature, checks that the bytes hash to exactly the frozen value (`SIGNATURE_ASSET_MISSING` or `SIGNATURE_ASSET_INVALID` otherwise, and the job is retried on the normal ladder), and refuses a file over 2 MB.
