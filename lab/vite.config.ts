import { loadEnv } from 'vite'
import { defineConfig } from 'vitest/config'
import react from '@vitejs/plugin-react'

/**
 * The Lab is a static site. `VITE_BASE` sets the public path (GitHub Pages serves a project site
 * from /<repo>/). The default matches https://vtrsharvin-sj.github.io/Project-Sentinel/.
 * Use VITE_BASE=/ for a root deployment or a local preview.
 */
export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, process.cwd(), 'VITE_')
  const raw = process.env.VITE_BASE ?? env.VITE_BASE ?? '/Project-Sentinel/'
  const base = raw === '' ? '/' : `${raw.startsWith('/') ? '' : '/'}${raw}${raw.endsWith('/') ? '' : '/'}`
  return {
    base,
    plugins: [react()],
    build: { sourcemap: false, chunkSizeWarningLimit: 900 },
    test: {
      environment: 'jsdom',
      globals: true,
      setupFiles: ['./src/test-setup.ts'],
      exclude: ['node_modules/**', 'dist/**'],
    },
  }
})
