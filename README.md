# Hestrum DocGen

Quotations, invoices, receipts, credit notes and waybills for Hestrum Projects & Services Limited.
Built step by step from the Hestrum DocGen Expert Prompt Playbook v6.0. This repository holds the tested database core and money engine so far.
The screens, the render worker program and the edge functions are not in this repository yet (see "Not built yet").

## What is in the repository

| Path | What it is | Playbook |
| --- | --- | --- |
| `src/money.ts`, `src/money.test.ts` | Money engine: integer kobo, basis points, quantity in thousandths, one rounding rule. Golden vectors G1 to G7, a 5,000-case property test | Section 8 |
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
| `db/tests/*.test.mjs` | One SQL test file per migration area; they run every migration in an in-memory Postgres (PGlite). `bootstrap.test.mjs` runs the bootstrap block from this README | Appendix B |
| `.github/workflows/ci.yml` | Runs `npm test` on every push and pull request | |

Test files: `subscription`, `roles`, `money_sql`, `issue`, `drafts`, `payments`, `credit_notes`, `waybills`, `settings`, `export`, `sharing`, `render`, `sync`, `sync_invoice`, `preview`, `waybill_list`, `notifications`, `document_list`, `reports`, `grants`, `bootstrap`.

## Requirements

Node.js 22.18 or newer (the tests run TypeScript directly). PostgreSQL 15 or newer for the migrations (Supabase).

## Run the tests

```
npm install
npm test
```

`npm test` runs the type check, the money tests, then the SQL tests. It must exit with code 0.
Single parts: `npm run typecheck`, `npm run test:money`, `npm run test:sql`. One file: `node db/tests/sync.test.mjs`.

## Apply the migrations

Run every file in `db/migrations/` in name order, once, on an empty Supabase project: `0000` to `0020`. Run them as the `postgres` role (the SQL Editor does): migration `0020` sets default privileges for objects that role creates later.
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

## Not built yet

The render worker program, the edge functions (signed PDF links, share page, device-signature check, lease signing), the screens (React PWA),
the email sender program that calls the outbox functions (the outbox itself is built), the daily scheduler that calls them, the retention setting, the signature, stamp and logo handling, and the two-connection concurrency test
(the in-memory database used by the tests has a single connection, so row-locking under real concurrency is untested).

## Rules this code follows

- Money is always whole kobo as `bigint`. No floating point anywhere.
- Identity and role come from the server session, never from anything the browser sends.
- Access mode (full, read only, blocked) is derived from dates with the database clock.
- Audit, maintenance, price, payment, snapshot and sync-ledger records cannot be updated or deleted.
- Every change goes through a function that checks the capability first; tables are not writable by staff directly.
