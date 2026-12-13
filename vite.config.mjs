import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';
export default defineConfig({ plugins: [react(), tailwindcss()], root: '.', build: { outDir: 'public-build' }, server: { host: '127.0.0.1', port: 38772, proxy: { '/api': 'http://127.0.0.1:38771' } } });
