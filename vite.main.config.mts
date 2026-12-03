import { defineConfig } from 'vite';

// Native modules and the Agent SDK stay outside the bundle and load from
// node_modules at runtime. The SDK is ESM and locates its own files, so it is
// loaded with a dynamic import() rather than bundled.
export default defineConfig({
  build: {
    rollupOptions: {
      external: ['better-sqlite3', 'node-pty', '@anthropic-ai/claude-agent-sdk'],
      // Main and preload entries are both index.ts; name the outputs apart.
      output: { entryFileNames: 'main.cjs' },
    },
  },
});
