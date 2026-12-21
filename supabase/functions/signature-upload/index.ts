// Deno entry point for the Supabase Edge Function "signature-upload". Wiring only: every rule lives in handler.ts and deps.ts, which are tested in Node.
// This file itself is NOT run by the test suite (Deno is not part of the test setup); it is deliberately tiny.
//
// Environment (set with `supabase secrets set`; the first three are provided by the platform):
//   SUPABASE_URL, SUPABASE_ANON_KEY, SUPABASE_SERVICE_ROLE_KEY
//   SIGNATURE_UPLOAD_ALLOWED_ORIGIN   the address the staff app is served from, e.g. https://app.example.com
//   PDF_BUCKET                        the storage bucket the signature worker reads and writes (the same bucket the PDF worker uses)
//
// Deploy with the platform's sign-in check ON (the default): supabase functions deploy signature-upload
// The bucket's own file size limit and allowed types (image/png, image/jpeg) should be set in the project; the cleaning worker refuses anything else.

import { handle } from './handler.ts';
import { createSigners, createUserRpc } from './deps.ts';

declare const Deno: { env: { get(name: string): string | undefined }; serve(handler: (req: Request) => Promise<Response> | Response): unknown };

function need(name: string): string {
  const v = Deno.env.get(name);
  if (v === undefined || v === '') throw new Error(`missing setting ${name}`);
  return v;
}

const supabaseUrl = need('SUPABASE_URL');
const rpc = createUserRpc({ supabaseUrl, anonKey: need('SUPABASE_ANON_KEY') });
const { signUpload, signRead } = createSigners({ supabaseUrl, serviceRoleKey: need('SUPABASE_SERVICE_ROLE_KEY'), bucket: need('PDF_BUCKET') });
const config = { allowedOrigin: need('SIGNATURE_UPLOAD_ALLOWED_ORIGIN') };
const logger = {
  info: (event: string, data: Record<string, unknown>) => console.log(JSON.stringify({ level: 'info', event, ...data })),
  error: (event: string, data: Record<string, unknown>) => console.error(JSON.stringify({ level: 'error', event, ...data })),
};

Deno.serve((req) => handle(req, { rpc, signUpload, signRead, now: () => Date.now(), logger, config }));
