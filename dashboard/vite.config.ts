import { defineConfig } from 'vitest/config'
import react from '@vitejs/plugin-react'

// The same .env at the repository root feeds the dashboard (VITE_CLERK_PUBLISHABLE_KEY).
export default defineConfig({
  plugins: [react()],
  envDir: '../',
  server: {
    port: 5173,
    proxy: {
      '/api': { target: 'http://localhost:8000', changeOrigin: true, ws: true },
    },
  },
  test: {
    environment: 'jsdom',
    globals: true,
    setupFiles: ['./src/test-setup.ts'],
  },
})
