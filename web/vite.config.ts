import { defineConfig } from 'vite';

// The page is plain TypeScript and CSS; the build has no secrets in it (scripts/check-no-key.sh scans dist/).
export default defineConfig({
  root: new URL('.', import.meta.url).pathname,
  publicDir: 'public',
  build: { outDir: 'dist', emptyOutDir: true, target: 'es2022', sourcemap: false },
});
