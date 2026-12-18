// Migration check gate (Playbook: "migrations are the only way to change production").
//
//   node scripts/migration-check.mjs                   checks the names and order of db/migrations
//   node scripts/migration-check.mjs --base <git ref>  also fails if a migration that already exists at <git ref> was edited, renamed or deleted
//
// Why: every file in db/migrations is run as SQL, in order. A stray test or README in that folder would be executed; a gap or a repeated number
// means two people disagree about the order; and an edited migration means the code on GitHub no longer describes what production already ran.
// A migration that has been applied is final: the fix is always a new, later migration.
// Applying every migration to a fresh database is checked separately by db/tests/bootstrap.test.mjs, which runs in npm test.
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const NAME = /^(\d{4})_[a-z0-9]+(?:_[a-z0-9]+)*\.sql$/;
const ZERO_SHA = /^0{7,40}$/;

/**
 * @param {string[]} names the file names found in db/migrations
 * @param {(name: string) => string} read the text of one file
 * @returns {string[]} problems, empty when everything is in order
 */
export function checkMigrations(names, read) {
  /** @type {string[]} */ const problems = [];
  const sorted = [...names].sort();
  /** @type {number[]} */ const numbers = [];
  for (const n of sorted) {
    const m = NAME.exec(n);
    if (!m) { problems.push(`${n}: not a migration. Only files named 0000_name.sql belong in db/migrations (every file there is run as SQL)`); continue; }
    numbers.push(Number(m[1]));
    if (read(n).trim() === '') problems.push(`${n}: the file is empty`);
  }
  const pad = (v) => String(v).padStart(4, '0');
  let expected = 0;
  let prev = -1;
  for (const num of numbers) {
    if (num === prev) problems.push(`number ${pad(num)} is used by more than one file`);
    else {
      if (num !== expected) problems.push(`numbering is not continuous: expected ${pad(expected)} but found ${pad(num)}`);
      expected = num + 1;
    }
    prev = num;
  }
  return problems;
}

/**
 * @param {string} nameStatus output of  git diff --name-status --no-renames
 * @returns {string[]} problems: any change to an existing migration other than adding a new file
 */
export function checkChanges(nameStatus) {
  /** @type {string[]} */ const problems = [];
  for (const line of nameStatus.split('\n')) {
    if (line.trim() === '') continue;
    const [status, file] = line.split('\t');
    if (!file || !file.startsWith('db/migrations/')) continue;
    if (status !== 'A') problems.push(`${file}: ${status === 'D' ? 'deleted' : 'edited'} although it already exists on the base branch. A migration that exists is final; write a new, later migration instead`);
  }
  return problems;
}

/** @param {string} root @param {string} base */
function changesSince(root, base) {
  if (ZERO_SHA.test(base)) return { skipped: 'the base is the empty commit (a new branch), so there is nothing to compare with', problems: [] };
  const out = execFileSync('git', ['diff', '--name-status', '--no-renames', `${base}...HEAD`, '--', 'db/migrations'], { cwd: root, encoding: 'utf8' });
  return { skipped: null, problems: checkChanges(out) };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const dir = path.join(root, 'db', 'migrations');
  const names = fs.readdirSync(dir);
  const problems = checkMigrations(names, (n) => fs.readFileSync(path.join(dir, n), 'utf8'));
  const baseAt = process.argv.indexOf('--base');
  let note = '';
  if (baseAt >= 0) {
    const base = process.argv[baseAt + 1];
    if (!base) { process.stderr.write('--base needs a git ref\n'); process.exit(2); }
    try {
      const r = changesSince(root, base);
      problems.push(...r.problems);
      note = r.skipped ? ` (history check skipped: ${r.skipped})` : ` (history compared with ${base})`;
    } catch (e) {
      // A base that cannot be read must never pass silently.
      process.stderr.write(`could not compare with ${base}: ${e instanceof Error ? e.message.split('\n')[0] : String(e)}\n`);
      process.exit(2);
    }
  }
  for (const p of problems) process.stderr.write(`${p}\n`);
  process.stdout.write(`migration-check: ${names.length} files, ${problems.length} problems${note}\n`);
  process.exit(problems.length ? 1 : 0);
}
