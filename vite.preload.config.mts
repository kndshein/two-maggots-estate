import { defineConfig } from 'vite';

export default defineConfig({
  build: {
    rollupOptions: {
      // Main loads this by name (see src/main/index.ts).
      output: { entryFileNames: 'preload.cjs' },
    },
  },
});
