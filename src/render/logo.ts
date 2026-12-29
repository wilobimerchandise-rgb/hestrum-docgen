// Loads the business logo for the PDF worker. The logo is a PNG file: by default the one shipped in the repository (assets/brand), or the file named
// by RENDER_LOGO_FILE. The word "none" turns the logo off on purpose. A file that is missing or is not a sound PNG stops the worker before it
// starts any job (exit code 2), so a document is never printed without its logo by accident.
import fs from 'node:fs';
import { checkLogo } from './template.ts';

export const DEFAULT_LOGO_FILE = new URL('../../assets/brand/hps-logo-256.png', import.meta.url);

type Reader = (target: string | URL) => Uint8Array;

export function loadLogo(setting: string | undefined, read: Reader = (t) => fs.readFileSync(t)): Uint8Array | null {
  const v = (setting ?? '').trim();
  if (v === 'none') return null;
  let bytes: Uint8Array;
  try { bytes = new Uint8Array(read(v === '' ? DEFAULT_LOGO_FILE : v)); } catch { throw new Error('LOGO_UNREADABLE'); }
  try { checkLogo(bytes); } catch { throw new Error('LOGO_INVALID'); }
  return bytes;
}
