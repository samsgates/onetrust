import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

// In development the console proxies API calls to the control plane. In production the
// console is served by nginx, which proxies /v1 to the API (see deploy/).
export default defineConfig({
  plugins: [react()],
  server: {
    port: 5173,
    proxy: { '/v1': { target: process.env.API_URL ?? 'http://localhost:8080', changeOrigin: false } }
  },
  build: { outDir: 'dist', sourcemap: false, chunkSizeWarningLimit: 900 },
  test: { environment: 'jsdom', globals: false }
} as any);
