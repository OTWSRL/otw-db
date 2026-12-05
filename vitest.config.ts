import { defineConfig } from 'vitest/config'

// Workspace packages resolve to their TypeScript source, not their build. Tests run on the
// server side, whose conditions Vite takes from `ssr.resolve`; its defaults follow.
const conditions = ['@otwdesign/source', 'module', 'node', 'development|production']

export default defineConfig({
  resolve: { conditions },
  ssr: { resolve: { conditions } },
  test: {
    include: ['packages/*/test/**/*.test.ts'],
    exclude: ['**/node_modules/**', 'e2e/**'],
    globalSetup: ['./test/databases.ts'],
    testTimeout: 15_000,
    // A hook starts an embedded PostgreSQL (PGlite's WebAssembly) or opens servers' connections:
    // on a busy CI runner, past the 10 seconds Vitest gives a hook by default.
    hookTimeout: 30_000,
  },
})
