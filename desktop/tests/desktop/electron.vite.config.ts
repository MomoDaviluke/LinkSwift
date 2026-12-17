import { resolve } from 'node:path';
import { defineConfig } from 'electron-vite';
import production from '../../electron.vite.config';

// Separate entry point only. The normal build has no test switch, fixture or extra IPC.
export default defineConfig({
  main: {
    build: { rollupOptions: { input: { index: resolve(__dirname, 'session.ts') } } }
  },
  preload: production.preload,
  renderer: production.renderer
});
