import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { App } from './App.tsx';
import { SessionProvider } from './state/session.tsx';
import { readConfig } from './config.ts';
import './app.css';

const root = document.getElementById('root');
if (root === null) throw new Error('root element missing');
const config = readConfig(document);
if (config === null) {
  const p = document.createElement('p');
  p.className = 'state';
  p.textContent = 'This app is not set up yet. The project address and public key are missing.';
  root.append(p);
} else {
  createRoot(root).render(<StrictMode><SessionProvider config={config}><App /></SessionProvider></StrictMode>);
}
