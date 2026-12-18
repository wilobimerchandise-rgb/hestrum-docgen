// Writes src/render/stamp-fit.json: the measured longest business name that fits the stamp (Playbook 11.11, T-71).
// Run: npm run stamp-fit. The test compares the file with a fresh measurement, so a font or layout change forces a regenerate.
import fs from 'node:fs';
import { stampFitRecord } from '../src/render/stamp.ts';

const out = new URL('../src/render/stamp-fit.json', import.meta.url);
fs.writeFileSync(out, `${JSON.stringify(stampFitRecord(), null, 2)}\n`);
process.stdout.write(`wrote ${out.pathname}\n`);
