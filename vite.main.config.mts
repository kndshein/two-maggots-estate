import { defineConfig } from 'vite';
import { RUNTIME_MODULES } from './runtime-modules.mjs';

// Native modules and the Agent SDK stay outside the bundle and load from
// node_modules at runtime. The SDK is ESM and locates its own files, so it is
// loaded with a dynamic import() rather than bundled.
export default defineConfig({
  build: {
    rollupOptions: {
      external: RUNTIME_MODULES,
      // Main and preload entries are both index.ts; name the outputs apart.
      output: { entryFileNames: 'main.cjs' },
    },
  },
});
