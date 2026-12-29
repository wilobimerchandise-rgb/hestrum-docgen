// The project address and the PUBLIC key come from <meta> tags in index.html, so the same build works for any project and nothing is baked into the code.
// The public key is meant to be in a web page; what it can do is set by the database rules. The service key must NEVER be put here.
export interface Config { supabaseUrl: string; anonKey: string; signaturePage: string; sharePage: string; pdfLinkUrl: string; }

const meta = (doc: Document, name: string): string => doc.querySelector(`meta[name="${name}"]`)?.getAttribute('content')?.trim() ?? '';
const PAGE = /^(\.{0,2}\/)?[A-Za-z0-9._/-]+\/?$/;

export function readConfig(doc: Document): Config | null {
  const supabaseUrl = meta(doc, 'hestrum-supabase-url'); const anonKey = meta(doc, 'hestrum-anon-key');
  if (!/^https?:\/\/[^\s/]+/.test(supabaseUrl) || anonKey === '') return null;
  const page = meta(doc, 'hestrum-signature-page'); const share = meta(doc, 'hestrum-share-page'); const pdf = meta(doc, 'hestrum-pdf-link-url');
  // The PDF link function lives at the project address unless the page says otherwise. Only an https address is accepted.
  const pdfLinkUrl = /^https:\/\/[^\s/]+\/[^\s]*$/.test(pdf) ? pdf : `${new URL(supabaseUrl).origin}/functions/v1/pdf-link`;
  return { supabaseUrl, anonKey, signaturePage: PAGE.test(page) ? page : '../signature/', sharePage: PAGE.test(share) ? share : '../share/', pdfLinkUrl };
}
