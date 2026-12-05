import { defineConfig } from 'vitest/config'
import react from '@vitejs/plugin-react'

// The same .env at the repository root feeds the dashboard (VITE_CLERK_PUBLISHABLE_KEY).
// `vite build --mode e2e` swaps @clerk/react for a signed-in stub so the browser checks in
// e2e/ can render the signed-in pages without a person. It is never used for the real image.
export default defineConfig(({ mode }) => ({
  plugins: [react()],
  envDir: '../',
  resolve:
    mode === 'e2e'
      ? { alias: { '@clerk/react': '/e2e/clerk-stub.tsx' } }
      : undefined,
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
    exclude: ['node_modules/**', 'e2e/**', 'dist/**', 'dist-e2e/**'],
  },
}))
