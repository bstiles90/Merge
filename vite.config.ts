import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

export default defineConfig({
  plugins: [react()],
  // "1.0.0" (stable), "Beta abc1234" (CI builds) or "dev"
  define: {
    __MERGE_VERSION__: JSON.stringify(process.env.MERGE_VERSION || 'dev'),
    // Merge Intelligence Beta builds only (MERGE_INTELLIGENCE=1): the Intelligence page
    __MERGE_INTELLIGENCE__: JSON.stringify(process.env.MERGE_INTELLIGENCE === '1'),
  },
  base: './', // relative asset paths: the built console is served from inside the Merge app
  // the console, and the booth remote page another computer opens over the network
  build: { rollupOptions: { input: { main: 'index.html', remote: 'remote.html' } } },
  test: { environment: 'node', include: ['src/**/*.test.ts'] },
} as any);
