// Build gate for the staff app (Playbook 11.6, section 10): the first-load JavaScript must be 200 KB or less gzipped, and the built files must carry no secret.
//
//   node scripts/bundle-budget.mjs dist/app
//
// It fails if the budget is missed, if a service key or a private key marker is in any built file, or if index.html has an inline script (the page's
// content security policy forbids it). It prints the numbers so the build log is the evidence.
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';

export const BUDGET_BYTES = 200 * 1024;
const FORBIDDEN = [/service_role/i, /-----BEGIN [A-Z ]*PRIVATE KEY-----/, /SUPABASE_SERVICE/i, /eyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/];

export function check(dir) {
  const problems = [];
  const index = path.join(dir, 'index.html');
  if (!fs.existsSync(index)) return { problems: [`${index} is missing: run the build first`], jsGzip: 0, files: 0 };
  const html = fs.readFileSync(index, 'utf8');
  if (/<script(?![^>]*\bsrc=)[^>]*>/i.test(html)) problems.push('index.html has an inline script');
  const walk = (d) => fs.readdirSync(d, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(path.join(d, e.name)) : [path.join(d, e.name)]));
  const files = walk(dir);
  let jsGzip = 0;
  for (const f of files) {
    const buf = fs.readFileSync(f);
    const text = buf.toString('utf8');
    for (const re of FORBIDDEN) if (re.test(text)) problems.push(`${path.relative(dir, f)} matches ${re}`);
    if (f.endsWith('.js')) jsGzip += zlib.gzipSync(buf, { level: 9 }).length;
  }
  if (jsGzip > BUDGET_BYTES) problems.push(`JavaScript is ${jsGzip} bytes gzipped, over the ${BUDGET_BYTES} budget`);
  return { problems, jsGzip, files: files.length };
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(new URL(import.meta.url).pathname)) {
  const dir = process.argv[2] ?? 'dist/app';
  const r = check(dir);
  process.stdout.write(`bundle-budget: ${r.files} files, JavaScript ${r.jsGzip} bytes gzipped (budget ${BUDGET_BYTES}), ${r.problems.length} problems\n`);
  for (const p of r.problems) process.stdout.write(`  - ${p}\n`);
  process.exit(r.problems.length === 0 ? 0 : 1);
}
