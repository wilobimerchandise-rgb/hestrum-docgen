{
  "name": "hestrum-docgen",
  "version": "0.1.0",
  "private": true,
  "description": "Hestrum DocGen: quotations, invoices, receipts, credit notes and waybills. Built to the Expert Prompt Playbook v6.0.",
  "type": "module",
  "engines": {
    "node": ">=22.18.0"
  },
  "scripts": {
    "typecheck": "tsc --noEmit --strict --erasableSyntaxOnly --target es2022 --module nodenext --moduleResolution nodenext --allowImportingTsExtensions --skipLibCheck --types node src/money.ts src/money.test.ts src/email/worker.ts src/email/db.ts src/email/worker.test.ts src/render/worker.ts src/render/db.ts src/render/worker.test.ts src/render/words.ts src/render/template.ts src/render/template.test.ts src/render/engine.ts src/render/engine.test.ts src/render/storage.ts src/render/main.ts src/render/main.test.ts supabase/functions/share/handler.ts supabase/functions/share/deps.ts supabase/functions/share/index.ts supabase/functions/share/share.test.ts supabase/functions/pdf-link/handler.ts supabase/functions/pdf-link/deps.ts supabase/functions/pdf-link/index.ts supabase/functions/pdf-link/pdf-link.test.ts supabase/functions/sync/crypto.ts supabase/functions/sync/handler.ts supabase/functions/sync/deps.ts supabase/functions/sync/sync.test.ts",
    "typecheck:web": "tsc --noEmit --strict --erasableSyntaxOnly --target es2022 --module nodenext --moduleResolution nodenext --allowImportingTsExtensions --allowJs --checkJs --skipLibCheck --types node web/share/format.js web/share/share.js web/share/share.test.ts web/sync/codec.js web/sync/messages.js web/sync/device-key.js web/sync/idb-store.js web/sync/lease.js web/sync/client.js web/sync/sync-client.test.ts web/sync/idb-store.test.ts",
    "test:money": "node --test src/money.test.ts",
    "test:email": "node --test src/email/worker.test.ts",
    "test:render": "node --test src/render/worker.test.ts src/render/template.test.ts",
    "test:engine": "node --test src/render/engine.test.ts src/render/main.test.ts",
    "test:share": "node --test supabase/functions/share/share.test.ts",
    "test:pdf-link": "node --test supabase/functions/pdf-link/pdf-link.test.ts",
    "test:sync": "node --test supabase/functions/sync/sync.test.ts",
    "test:phone": "node --test web/sync/sync-client.test.ts web/sync/idb-store.test.ts",
    "test:web": "node --test web/share/share.test.ts",
    "test:sql": "node --test db/tests/subscription.test.mjs db/tests/roles.test.mjs db/tests/money_sql.test.mjs db/tests/issue.test.mjs db/tests/drafts.test.mjs db/tests/payments.test.mjs db/tests/credit_notes.test.mjs db/tests/waybills.test.mjs db/tests/settings.test.mjs db/tests/export.test.mjs db/tests/sharing.test.mjs db/tests/render.test.mjs db/tests/sync.test.mjs db/tests/sync_invoice.test.mjs db/tests/sync_contract.test.mjs db/tests/sync_pull.test.mjs db/tests/preview.test.mjs db/tests/pdf_path.test.mjs db/tests/sync_key.test.mjs db/tests/waybill_list.test.mjs db/tests/notifications.test.mjs db/tests/document_list.test.mjs db/tests/reports.test.mjs db/tests/grants.test.mjs db/tests/bootstrap.test.mjs",
    "test": "npm run typecheck && npm run typecheck:web && npm run test:money && npm run test:email && npm run test:render && npm run test:engine && npm run test:share && npm run test:pdf-link && npm run test:sync && npm run test:web && npm run test:phone && npm run test:sql"
  },
  "devDependencies": {
    "@electric-sql/pglite": "~0.5.16",
    "@types/node": "^22.20.5",
    "@types/pg": "8.23.1",
    "typescript": "~5.9.3"
  },
  "dependencies": {
    "@fontsource/inter": "5.2.8",
    "pdfjs-dist": "6.4.299",
    "pg": "8.16.3",
    "playwright": "1.63.0"
  }
}
