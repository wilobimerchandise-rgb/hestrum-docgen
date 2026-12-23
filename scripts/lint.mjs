// Lint gate (Playbook, engineering rules): the build fails on  var, innerHTML, console.log, to-do and fix-me markers and commented-out code.
// No dependencies. A small scanner separates code from comments and string contents first, so a rule never fires on a word inside a string or a
// regular expression, and a URL such as https://x.y is never mistaken for a comment.
//
//   node scripts/lint.mjs          checks src/, web/, supabase/, scripts/ and app/ (test files are not shipped code and are skipped)
//
// A rule can be waived only by an entry in ALLOW below: file, rule and a written reason. An entry that no longer matches anything fails the
// build too, so a waiver cannot outlive the code it excused.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// The marker words are built from pieces so that this file does not contain them in one piece.
const join = (...parts) => parts.join('');
const MARK_A = join('TO', 'DO');
const MARK_B = join('FIX', 'ME');
const MARKER = new RegExp(`\\b(?:${MARK_A}|${MARK_B})\\b`);

export const RULES = ['VAR', 'INNER_HTML', 'CONSOLE_LOG', MARK_A, MARK_B, 'COMMENTED_CODE'];

/** Written waivers. Each one needs a reason a reviewer can judge. */
export const ALLOW = [
  { file: 'supabase/functions/share/index.ts', rule: 'CONSOLE_LOG', reason: 'The edge runtime collects stdout as its log stream; this one line is the structured JSON logger.' },
  { file: 'supabase/functions/pdf-link/index.ts', rule: 'CONSOLE_LOG', reason: 'The edge runtime collects stdout as its log stream; this one line is the structured JSON logger.' },
  { file: 'supabase/functions/signature-upload/index.ts', rule: 'CONSOLE_LOG', reason: 'The edge runtime collects stdout as its log stream; this one line is the structured JSON logger.' },
  { file: 'supabase/functions/sync/index.ts', rule: 'CONSOLE_LOG', reason: 'The edge runtime collects stdout as its log stream; this one line is the structured JSON logger.' },
  { file: 'scripts/make-lease-key.mjs', rule: 'CONSOLE_LOG', reason: 'A command-line tool whose only job is to print the new key pair for the operator to copy into the secrets manager.' },
];

const SCRIPT_EXT = new Set(['.js', '.mjs', '.cjs', '.ts', '.tsx']);
const ROOTS = ['src', 'web', 'supabase', 'scripts', 'app'];
const SKIP_DIRS = new Set(['node_modules', 'dist', 'build', '.git']);
const TEST_FILE = /\.test\.[cm]?[jt]s$/;
const REGEX_AFTER_WORD = new Set(['return', 'typeof', 'case', 'delete', 'void', 'throw', 'in', 'of', 'instanceof', 'new', 'else', 'do', 'yield', 'await']);

/** @param {string} s */
const blank = (s) => s.replace(/[^\n]/g, ' ');

/** @param {string} t @param {number} i  t[i] is the opening backtick; returns the index after the closing one */
function skipTemplate(t, i) {
  i++;
  while (i < t.length) {
    const ch = t[i];
    if (ch === '\\') { i += 2; continue; }
    if (ch === '`') return i + 1;
    if (ch === '$' && t[i + 1] === '{') { i = skipExpression(t, i + 2); continue; }
    i++;
  }
  return i;
}

/** @param {string} t @param {number} i  just after "${"; returns the index after the matching "}" */
function skipExpression(t, i) {
  let depth = 1;
  while (i < t.length) {
    const ch = t[i];
    if (ch === '`') { i = skipTemplate(t, i); continue; }
    if (ch === '\'' || ch === '"') { i = skipQuoted(t, i); continue; }
    if (ch === '{') depth++;
    else if (ch === '}' && --depth === 0) return i + 1;
    i++;
  }
  return i;
}

/** @param {string} t @param {number} i  t[i] is a quote; returns the index after the closing quote, or at the line end if unterminated */
function skipQuoted(t, i) {
  const q = t[i];
  let j = i + 1;
  while (j < t.length && t[j] !== q && t[j] !== '\n') { if (t[j] === '\\') j++; j++; }
  return t[j] === q ? j + 1 : j;
}

/** True when a "/" here starts a regular expression and not a division. @param {string} codeSoFar */
function slashStartsRegex(codeSoFar) {
  const trimmed = codeSoFar.replace(/\s+$/, '');
  if (trimmed === '') return true;
  const last = trimmed[trimmed.length - 1];
  if (/[)\]}]/.test(last)) return false;
  if (/[\w$]/.test(last)) {
    const word = /[\w$]+$/.exec(trimmed)?.[0] ?? '';
    return REGEX_AFTER_WORD.has(word);
  }
  return true;
}

/**
 * Splits a script into: code (comments and the insides of strings, templates and regular expressions blanked, same length, same line breaks)
 * and the list of comments.
 * @param {string} text
 * @returns {{ code: string, comments: Array<{ line: number, text: string }> }}
 */
export function scan(text) {
  /** @type {string[]} */ const out = [];
  /** @type {Array<{ line: number, text: string }>} */ const comments = [];
  const n = text.length;
  let i = 0;
  let line = 1;
  const emit = (s) => { out.push(s); line += (s.match(/\n/g) ?? []).length; };
  while (i < n) {
    const c = text[i];
    const d = text[i + 1];
    if (c === '/' && d === '/') {
      let j = text.indexOf('\n', i); if (j < 0) j = n;
      comments.push({ line, text: text.slice(i + 2, j) });
      emit(blank(text.slice(i, j))); i = j; continue;
    }
    if (c === '/' && d === '*') {
      const close = text.indexOf('*/', i + 2);
      const end = close < 0 ? n : close + 2;
      const body = text.slice(i + 2, close < 0 ? n : close).split('\n');
      body.forEach((b, k) => comments.push({ line: line + k, text: b }));
      emit(blank(text.slice(i, end))); i = end; continue;
    }
    if (c === '\'' || c === '"') {
      const end = skipQuoted(text, i);
      emit(c + blank(text.slice(i + 1, Math.max(i + 1, end - 1))) + (text[end - 1] === c && end - 1 > i ? c : '')); i = end; continue;
    }
    if (c === '`') {
      const end = skipTemplate(text, i);
      emit('`' + blank(text.slice(i + 1, Math.max(i + 1, end - 1))) + '`'); i = end; continue;
    }
    if (c === '/' && slashStartsRegex(out.join(''))) {
      let j = i + 1; let inClass = false; let closed = false;
      while (j < n && text[j] !== '\n') {
        const ch = text[j];
        if (ch === '\\') { j += 2; continue; }
        if (ch === '[') inClass = true; else if (ch === ']') inClass = false;
        else if (ch === '/' && !inClass) { closed = true; break; }
        j++;
      }
      if (closed) {
        let end = j + 1; while (end < n && /[a-z]/i.test(text[end])) end++;
        emit('/' + blank(text.slice(i + 1, j)) + '/' + text.slice(j + 1, end)); i = end; continue;
      }
    }
    emit(c); i++;
  }
  return { code: out.join(''), comments };
}

/** Does one line of comment text read as a line of program code? @param {string} raw */
export function looksLikeCode(raw) {
  const s = raw.replace(/^\s*\*+\s?/, '').trim();
  if (s === '' || s.startsWith('@')) return false;
  if (/^(?:const|let|var)\s+[\w$]+\s*(?::[^=]+)?=/.test(s)) return true;
  if (/^(?:const|let|var)\s+[{[]/.test(s) && /=/.test(s)) return true;
  if (/^import\s.+\sfrom\s['"]/.test(s) || /^import\s*['"]/.test(s)) return true;
  if (/^export\s+(?:default|const|let|function|async|class|\{)/.test(s)) return true;
  if (/^(?:if|for|while|switch|catch)\s*\(.*\)\s*\{?$/.test(s)) return true;
  if (/^(?:else\s*\{|\}\s*else\b.*\{|try\s*\{|\}\s*catch\b.*\{|\}\s*finally\s*\{)$/.test(s)) return true;
  if (/^return\b.*;$/.test(s) || /^(?:throw|await)\s.+;$/.test(s)) return true;
  if (/^[\w$.[\]'"]+\s*(?:[-+*/|&]?=)\s*.+;$/.test(s)) return true;
  if (/^(?:await\s+)?[\w$.]+\([^)]*\);$/.test(s)) return true;
  return false;
}

/**
 * @param {string} file repo-relative path with forward slashes
 * @param {string} text
 * @returns {Array<{ file: string, line: number, rule: string, text: string }>}
 */
export function lintText(file, text) {
  /** @type {Array<{ file: string, line: number, rule: string, text: string }>} */ const found = [];
  const rawLines = text.split('\n');
  const add = (line, rule) => found.push({ file, line, rule, text: (rawLines[line - 1] ?? '').trim().slice(0, 120) });

  rawLines.forEach((l, k) => {
    const m = MARKER.exec(l);
    if (m) add(k + 1, m[0]);
  });

  const ext = path.extname(file);
  if (ext === '.html') {
    rawLines.forEach((l, k) => {
      if (/\binnerHTML\b/.test(l)) add(k + 1, 'INNER_HTML');
    });
    for (const m of text.matchAll(/<!--([\s\S]*?)-->/g)) {
      if (/<\/?[a-z][a-z0-9-]*(?:\s[^>]*)?>/i.test(m[1])) add(text.slice(0, m.index).split('\n').length, 'COMMENTED_CODE');
    }
    return found;
  }

  const { code, comments } = scan(text);
  code.split('\n').forEach((l, k) => {
    if (/\bvar\s+[\w$[{]/.test(l)) add(k + 1, 'VAR');
    if (/\binnerHTML\b/.test(l)) add(k + 1, 'INNER_HTML');
    if (/\bconsole\s*\.\s*log\b/.test(l)) add(k + 1, 'CONSOLE_LOG');
  });
  for (const c of comments) if (looksLikeCode(c.text)) add(c.line, 'COMMENTED_CODE');
  return found;
}

/** @param {string} dir @param {string} root @param {string[]} acc */
function walk(dir, root, acc) {
  if (!fs.existsSync(dir)) return;
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, e.name);
    if (e.isDirectory()) { if (!SKIP_DIRS.has(e.name)) walk(full, root, acc); continue; }
    const rel = path.relative(root, full).split(path.sep).join('/');
    const ext = path.extname(e.name);
    if (!(SCRIPT_EXT.has(ext) || ext === '.html')) continue;
    if (TEST_FILE.test(e.name)) continue;
    acc.push(rel);
  }
}

/**
 * @param {string} root
 * @param {{ allow?: Array<{ file: string, rule: string, reason: string }>, roots?: string[] }} [opts]
 */
export function lintTree(root, opts = {}) {
  const allow = opts.allow ?? ALLOW;
  /** @type {string[]} */ const files = [];
  for (const r of opts.roots ?? ROOTS) walk(path.join(root, r), root, files);
  files.sort();
  const all = files.flatMap((f) => lintText(f, fs.readFileSync(path.join(root, f), 'utf8')));
  const waived = new Set();
  const violations = all.filter((v) => {
    const idx = allow.findIndex((a) => a.file === v.file && a.rule === v.rule);
    if (idx < 0) return true;
    waived.add(idx); return false;
  });
  const problems = [];
  allow.forEach((a, idx) => {
    if (typeof a.reason !== 'string' || a.reason.trim().length < 10) problems.push(`waiver for ${a.file} ${a.rule} has no real reason`);
    if (!waived.has(idx)) problems.push(`waiver for ${a.file} ${a.rule} matches nothing and must be removed`);
  });
  return { filesChecked: files.length, violations, waivers: waived.size, problems };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const r = lintTree(root);
  for (const v of r.violations) process.stderr.write(`${v.file}:${v.line}  ${v.rule}  ${v.text}\n`);
  for (const p of r.problems) process.stderr.write(`${p}\n`);
  process.stdout.write(`lint: ${r.filesChecked} files, ${r.violations.length} violations, ${r.waivers} waived, ${r.problems.length} waiver problems\n`);
  process.exit(r.violations.length || r.problems.length ? 1 : 0);
}
