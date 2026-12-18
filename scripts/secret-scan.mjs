// Secret scan gate (Playbook section 10, secrets): "secret scan clean; no service key in the client bundle".
//
//   node scripts/secret-scan.mjs        scans every file in the repository (and dist/, build/ if a bundle has been produced)
//
// What it looks for:
//   * a private-key block, a Supabase service-role key (an old-style JWT whose role is service_role, or an sb_secret_ key), a payment, cloud or
//     source-host token, a database address with a password in it, a secret-named variable given a literal value, and a committed .env file;
//   * the NAME of the service key (service_role, SERVICE_ROLE) anywhere in client code: web/, dist/, build/, public/.
// The public (anon / publishable) key is meant to be in client code and is never reported.
// A finding prints the file, the line, the rule and a masked hint; the secret itself is never printed, so the build log cannot leak it.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const SKIP_DIRS = new Set(['node_modules', '.git']);
const SKIP_FILES = new Set(['package-lock.json']);
const CLIENT_DIR = /^(?:web|dist|build|public)\//;
const PLACEHOLDER = /^(?:your|example|changeme|placeholder|dummy|fake|x{3,}|<|\$\{|\$\(|\{\{)/i;

/** @param {string} v */
const mask = (v) => `${v.slice(0, 4)}...(${v.length} characters)`;

/** Role claim of a JWT: a string, null if the claim is absent, undefined if the token cannot be read. @param {string} token */
function jwtRole(token) {
  try {
    const payload = token.split('.')[1] ?? '';
    const json = JSON.parse(Buffer.from(payload.replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8'));
    return typeof json?.role === 'string' ? json.role : null;
  } catch { return undefined; }
}

const SIMPLE = [
  { rule: 'PRIVATE_KEY_BLOCK', re: /-----BEGIN [A-Z ]*PRIVATE KEY(?: BLOCK)?-----/ },
  { rule: 'SUPABASE_SECRET_KEY', re: /\bsb_secret_[A-Za-z0-9_-]{16,}/ },
  { rule: 'PAYMENT_KEY', re: /\b(?:sk|rk)_live_[0-9A-Za-z]{16,}/ },
  { rule: 'CLOUD_KEY', re: /\bAKIA[0-9A-Z]{16}\b/ },
  { rule: 'SOURCE_HOST_TOKEN', re: /\b(?:gh[pousr]_[A-Za-z0-9]{36,}|github_pat_[A-Za-z0-9_]{50,})/ },
  { rule: 'CHAT_TOKEN', re: /\bxox[abprs]-[A-Za-z0-9-]{20,}/ },
];
const JWT = /\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/g;
const ASSIGNED = /\b([A-Z][A-Z0-9_]*(?:SECRET|SERVICE_ROLE_KEY|SIGNING_KEY|PRIVATE_KEY|API_KEY|PASSWORD|TOKEN))\s*[:=]\s*["']?([A-Za-z0-9+/=_.-]{16,})/g;
const DB_URL = /\bpostgres(?:ql)?:\/\/[^\s:@/]+:([^\s@/]+)@([^\s/:?#]+)/g;
const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '0.0.0.0', '::1', 'host', 'hostname', 'db']);
// Names under these endings are reserved by RFC 2606 / 6761 and can never be a real server, so a password in front of one is a fixture.
const RESERVED_HOST = /\.(?:example|invalid|test|localhost)$/i;

/**
 * @param {string} file repo-relative path with forward slashes
 * @param {string} text
 * @returns {Array<{ file: string, line: number, rule: string, hint: string }>}
 */
export function scanText(file, text) {
  /** @type {Array<{ file: string, line: number, rule: string, hint: string }>} */ const found = [];
  const client = CLIENT_DIR.test(file);
  text.split('\n').forEach((l, k) => {
    const add = (rule, hint) => found.push({ file, line: k + 1, rule, hint });
    for (const s of SIMPLE) { const m = s.re.exec(l); if (m) add(s.rule, mask(m[0])); }
    for (const m of l.matchAll(JWT)) if (jwtRole(m[0]) === 'service_role') add('SERVICE_KEY_JWT', mask(m[0]));
    for (const m of l.matchAll(ASSIGNED)) if (!PLACEHOLDER.test(m[2])) add('SECRET_ASSIGNED', `${m[1]} = ${mask(m[2])}`);
    for (const m of l.matchAll(DB_URL)) if (!LOCAL_HOSTS.has(m[2]) && !RESERVED_HOST.test(m[2]) && !PLACEHOLDER.test(m[1])) add('DB_URL_PASSWORD', `host ${m[2]}, password ${mask(m[1])}`);
    if (client && /service[_-]?role/i.test(l)) add('SERVICE_KEY_IN_CLIENT', 'the name of the service key appears in client code');
  });
  return found;
}

/** @param {string} rel */
export function envFileProblem(rel) {
  const base = rel.split('/').pop() ?? '';
  return (base === '.env' || base.startsWith('.env.')) && base !== '.env.example';
}

/** @param {string} dir @param {string} root @param {string[]} acc */
function walk(dir, root, acc) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, e.name);
    if (e.isDirectory()) { if (!SKIP_DIRS.has(e.name)) walk(full, root, acc); continue; }
    if (e.isFile() && !SKIP_FILES.has(e.name)) acc.push(path.relative(root, full).split(path.sep).join('/'));
  }
}

/** @param {string} root */
export function scanTree(root) {
  /** @type {string[]} */ const files = [];
  walk(root, root, files);
  files.sort();
  /** @type {Array<{ file: string, line: number, rule: string, hint: string }>} */ const findings = [];
  let scanned = 0;
  for (const f of files) {
    if (envFileProblem(f)) findings.push({ file: f, line: 0, rule: 'ENV_FILE_COMMITTED', hint: 'only .env.example may be kept in the repository' });
    const buf = fs.readFileSync(path.join(root, f));
    if (buf.subarray(0, 8000).includes(0)) continue;
    scanned++;
    findings.push(...scanText(f, buf.toString('utf8')));
  }
  return { scanned, findings };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const r = scanTree(root);
  for (const f of r.findings) process.stderr.write(`${f.file}:${f.line}  ${f.rule}  ${f.hint}\n`);
  process.stdout.write(`secret-scan: ${r.scanned} files, ${r.findings.length} findings\n`);
  process.exit(r.findings.length ? 1 : 0);
}
