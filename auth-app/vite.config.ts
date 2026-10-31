import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

// Served by Express at https://scraper.youthnic.shop/auth-app/
export default defineConfig({
  plugins: [react()],
  base: '/auth-app/',
  server: {
    port: 5173,
    proxy: {
      '/api': 'http://127.0.0.1:8080',
      '/login': 'http://127.0.0.1:8080',
      '/logout': 'http://127.0.0.1:8080',
    },
  },
  build: {
    outDir: 'dist',
    emptyOutDir: true,
  },
});
