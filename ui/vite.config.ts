/// <reference types="vitest" />
import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

export default defineConfig({
  plugins: [
    react(),
    {
      name: 'faultmesh-content-security-policy',
      apply: 'build',
      transformIndexHtml: {
        order: 'pre',
        handler: () => [{
          tag: 'meta',
          attrs: {
            'http-equiv': 'Content-Security-Policy',
            content: "default-src 'self'; script-src 'self'; worker-src 'self' blob:; "
              + "style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self' data:; "
              + "connect-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'",
          },
          injectTo: 'head-prepend',
        }],
      },
    },
  ],
  base: './', // Ensures relative assets so index.html loads offline / in Electron file://
  server: {
    port: 5173,
    host: true,
  },
  test: {
    globals: true,
    environment: 'jsdom',
    setupFiles: ['./src/test/setup.ts'],
    exclude: ['electron/**/*.test.cjs', 'node_modules/**', 'dist/**'],
  },
});
