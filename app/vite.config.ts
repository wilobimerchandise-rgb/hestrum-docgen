import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

// The app is a static site: `npm run build:app` writes it to dist/app, ready to host on any plain file host. Nothing in it is secret.
export default defineConfig({
  root: import.meta.dirname,
  base: './',
  plugins: [react()],
  build: { outDir: '../dist/app', emptyOutDir: true, target: 'es2022', sourcemap: false, cssCodeSplit: false, modulePreload: { polyfill: false }, reportCompressedSize: true },
});
