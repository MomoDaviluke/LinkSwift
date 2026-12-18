import { resolve } from 'node:path';
import { defineConfig, externalizeDepsPlugin } from 'electron-vite';
import production from '../../electron.vite.config';

// Separate entry point only. The normal build has no test switch, fixture or extra IPC.
export default defineConfig({
  main: {
    plugins: [externalizeDepsPlugin()],
    build: {
      rollupOptions: {
        input: {
          index: resolve(__dirname, 'session.ts'),
          'download-worker': resolve(__dirname, '../../src/main/download/worker-entry.ts')
        }
      }
    }
  },
  preload: production.preload,
  renderer: production.renderer
});
