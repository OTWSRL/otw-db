import { fileURLToPath } from 'node:url'
import react from '@vitejs/plugin-react'
import { defineConfig } from 'vite'

/**
 * One stylesheet, and the script in two files named by their content: the app, and the SQL editor
 * (CodeMirror), which the app fetches when the first editor opens. The base is a placeholder that
 * scripts/pack-assets.mjs turns into %OTW_DB_BASE%, which the server fills in with wherever the
 * host mounts it; only the page names it, since a script fetches its other file from beside itself.
 */
export default defineConfig({
  plugins: [react()],
  resolve: {
    alias: {
      // The core's file formats, shared with the server; a plain module with nothing from Node.
      '@otwdesign/db-core/format': fileURLToPath(new URL('../core/src/format.ts', import.meta.url)),
      // An import's batch format and limits, shared with the server the same way.
      '@otwdesign/db-core/import': fileURLToPath(
        new URL('../core/src/import/shared.ts', import.meta.url),
      ),
    },
  },
  base: '/__OTW_DB_BASE__/',
  experimental: {
    // Scripts are served as they are, the base not filled in: what one names is beside it.
    renderBuiltUrl: (_file, { hostType }) => (hostType === 'js' ? { relative: true } : undefined),
  },
  build: {
    outDir: 'dist/app',
    emptyOutDir: true,
    assetsInlineLimit: 0,
    cssCodeSplit: false,
    modulePreload: false,
    // The editor's file is 405 KB (131 KB gzipped), kept a year by browsers.
    chunkSizeWarningLimit: 500,
  },
})
