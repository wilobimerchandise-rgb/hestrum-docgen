// @ts-check
// Starts the Signature and Stamp screen. The three addresses come from <meta> tags in index.html: the project address, the PUBLIC key, and the signature-upload
// function. The public key is meant to be in a web page (what it can do is set by the database rules). The service key must never be put here.
import { createAuth } from './auth.js';
import { createApi } from './api.js';
import { createScreen } from './signature.js';

/** @param {string} name @returns {string} */
function meta(name) {
  const v = document.querySelector(`meta[name="${name}"]`)?.getAttribute('content') ?? '';
  return v.trim();
}

const supabaseUrl = meta('hestrum-supabase-url');
const anonKey = meta('hestrum-anon-key');
const functionUrl = meta('hestrum-signature-function');
const status = document.getElementById('status');
const app = document.getElementById('app');

if (!/^https?:\/\//.test(supabaseUrl) || !/^https?:\/\//.test(functionUrl) || anonKey === '') {
  if (status) status.textContent = 'This page is not set up yet. The project address, public key and function address are missing.';
  app?.setAttribute('aria-busy', 'false');
} else {
  const auth = createAuth({ authUrl: `${new URL(supabaseUrl).origin}/auth/v1`, anonKey });
  const api = createApi({ supabaseUrl, anonKey, functionUrl, auth });
  createScreen({ doc: document, win: window, api, auth }).start();
}
