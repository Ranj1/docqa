import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

// In development the browser talks only to Vite (localhost:5173). Vite passes
// every /api request on to the API. To the browser it all looks like one site,
// so there is no CORS setup and the refresh-token cookie just works.
// In production a reverse proxy (nginx, a load balancer) does the same job.
//
// Streamed answers pass straight through: the API already sends
// "X-Accel-Buffering: no" and the proxy forwards that header as it is.
export default defineConfig({
  plugins: [react()],
  server: {
    port: 5173,
    proxy: {
      '/api': {
        target: process.env.API_URL ?? 'http://localhost:4000',
      },
    },
  },
});
