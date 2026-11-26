import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
export default defineConfig({
  plugins: [react()], clearScreen: false,
  server: { port: 1420, strictPort: true },
  // The 3D map's three.js chunk (~575 kB) loads lazily from the local app bundle, so it stays above Vite's default warning size.
  build: { target: 'es2022', chunkSizeWarningLimit: 700 },
});
