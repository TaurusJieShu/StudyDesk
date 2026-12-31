import path from 'node:path';
import { fileURLToPath } from 'node:url';
import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

const root = path.dirname(fileURLToPath(import.meta.url));

export default defineConfig({
  root: path.resolve(root, 'src/renderer'),
  base: './',
  plugins: [react()],
  build: {
    outDir: path.resolve(root, 'dist/renderer'),
    emptyOutDir: true,
    target: 'chrome140',
    license: true,
    // The main renderer includes the bundled offline editor and its fonts.
    chunkSizeWarningLimit: 1600,
    // Keep formula fonts on the same local origin as the renderer under its CSP.
    assetsInlineLimit: (file) => (/\.(woff2?|ttf)$/i.test(file) ? false : undefined),
    rollupOptions: {
      output: {
        manualChunks(id) {
          if (id.includes('/node_modules/katex/')) return 'katex';
        }
      },
      input: {
        index: path.resolve(root, 'src/renderer/index.html'),
        selector: path.resolve(root, 'src/renderer/selector.html'),
        notePrint: path.resolve(root, 'src/renderer/note-print.html')
      }
    }
  }
});
