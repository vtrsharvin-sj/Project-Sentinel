// Regression check for the Dependency map (Playwright, chromium).
//   cd dashboard/e2e && node map-check.mjs [--no-build] [--shots]
// Builds the dashboard in e2e mode (Clerk stubbed), serves it with `vite preview` and answers /api/* from
// mockApi.mjs, whose graph.json and services.json were captured from the LIVE public read-only API.
// Asserts, in desktop/mobile x light/dark: 4 nodes and 3 edges rendered with non-zero size, a canvas with
// non-zero height, the error budget badge, the drawer opens on click, and no console errors.
// --shots writes docs/screenshots/dependency-map-<size>-<theme>.png (captured from the live API data).
import { spawn, spawnSync } from 'node:child_process'
import { mkdirSync, rmSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join, resolve } from 'node:path'
import http from 'node:http'
import { chromium } from 'playwright'
import sharp from 'sharp'
import { createMock } from './mockApi.mjs'

const here = dirname(fileURLToPath(import.meta.url))
const dashboardDir = resolve(here, '..')
const args = process.argv.slice(2)
const PORT = 4175
const BASE = `http://127.0.0.1:${PORT}`
const SIZES = { desktop: { width: 1440, height: 900 }, mobile: { width: 375, height: 812 } }
const failures = []
const check = (label, ok, extra = '') => {
  if (!ok) failures.push(`${label} ${extra}`)
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${label} ${ok ? '' : extra}`)
}
const waitForServer = (url, ms = 20000) =>
  new Promise((ok, fail) => {
    const end = Date.now() + ms
    const once = () => http.get(url, (r) => (r.resume(), ok())).on('error', () => (Date.now() > end ? fail(new Error('preview did not start')) : setTimeout(once, 300)))
    once()
  })

if (!args.includes('--no-build')) {
  rmSync(join(dashboardDir, 'dist-e2e'), { recursive: true, force: true })
  const b = spawnSync(process.execPath, [join(dashboardDir, 'node_modules/vite/bin/vite.js'), 'build', '--mode', 'e2e', '--outDir', 'dist-e2e'], {
    cwd: dashboardDir,
    env: { ...process.env, VITE_CLERK_PUBLISHABLE_KEY: 'pk_test_e2e_stub' },
    stdio: 'ignore',
  })
  if (b.status !== 0) throw new Error('e2e build failed')
}
const server = spawn(process.execPath, [join(dashboardDir, 'node_modules/vite/bin/vite.js'), 'preview', '--outDir', 'dist-e2e', '--host', '127.0.0.1', '--port', String(PORT), '--strictPort'], { cwd: dashboardDir, stdio: 'ignore' })
const browser = await chromium.launch()
try {
  await waitForServer(BASE)
  const mock = createMock()
  for (const [sizeName, viewport] of Object.entries(SIZES)) {
    for (const theme of ['light', 'dark']) {
      const tag = `${sizeName}-${theme}`
      const ctx = await browser.newContext({ viewport, isMobile: sizeName === 'mobile', hasTouch: sizeName === 'mobile', colorScheme: theme })
      await ctx.addInitScript(([t]) => {
        localStorage.setItem('sentinel.theme', t)
        localStorage.setItem('sentinel.onboarding.v1', JSON.stringify({ done: { signin: true, services: true }, dismissed: false, tourSeen: true }))
      }, [theme])
      await ctx.route('**/api/**', (route) => {
        const req = route.request()
        const hit = mock.handle(req.method(), new URL(req.url()))
        return hit ? route.fulfill({ status: hit[0], contentType: 'application/json', body: JSON.stringify(hit[1]) }) : route.fulfill({ status: 404, contentType: 'application/json', body: '{}' })
      })
      await ctx.routeWebSocket(/\/api\/ws/, () => {})
      const page = await ctx.newPage()
      const errors = []
      page.on('console', (m) => m.type() === 'error' && errors.push(m.text().slice(0, 200)))
      page.on('pageerror', (e) => errors.push(String(e.message).slice(0, 200)))
      await page.goto(`${BASE}/dependency-map`, { waitUntil: 'networkidle' })
      await page.locator('.react-flow__node').first().waitFor({ timeout: 8000 }).catch(() => {})
      await page.waitForTimeout(1200)
      const m = await page.evaluate(() => {
        const size = (el) => { const r = el.getBoundingClientRect(); return { w: r.width, h: r.height } }
        const nodes = [...document.querySelectorAll('.react-flow__node')]
        const edges = [...document.querySelectorAll('.react-flow__edge-path')]
        const rf = document.querySelector('.react-flow')
        const vw = document.documentElement.clientWidth
        return {
          nodes: nodes.length,
          nodesVisible: nodes.every((n) => size(n).w > 0 && size(n).h > 0),
          edges: edges.length,
          edgesVisible: edges.every((e) => { const b = e.getBBox(); return b.width > 0 || b.height > 0 }),
          // base.css svg { max-width: 100% } once shrank React Flow's edge <svg> to width 0, so no edge was painted.
          edgeSvgW: Math.min(...edges.map((e) => e.closest('svg').getBoundingClientRect().width), Infinity),
          canvas: rf ? size(rf) : null,
          budget: document.body.innerText.includes('Error budget 72%'),
          overflow: document.documentElement.scrollWidth > vw + 1,
          positions: new Set(nodes.map((n) => n.style.transform)).size,
        }
      })
      check(`[${tag}] 4 nodes`, m.nodes === 4, `got ${m.nodes}`)
      check(`[${tag}] nodes have non-zero size`, m.nodesVisible)
      check(`[${tag}] 3 edges with geometry`, m.edges === 3 && m.edgesVisible, `got ${m.edges}`)
      check(`[${tag}] edge SVG layer has non-zero width (edges are painted)`, m.edgeSvgW > 0, `got ${m.edgeSvgW}`)
      check(`[${tag}] nodes at 4 distinct positions`, m.positions === 4, `got ${m.positions}`)
      check(`[${tag}] canvas height > 300 px`, !!m.canvas && m.canvas.h > 300 && m.canvas.w > 200, JSON.stringify(m.canvas))
      check(`[${tag}] error budget badge shown`, m.budget)
      check(`[${tag}] no horizontal overflow`, !m.overflow)
      if (args.includes('--shots')) {
        const out = resolve(here, '../../docs/screenshots')
        mkdirSync(out, { recursive: true })
        // The app shell scrolls inside .content, so grow the viewport to the content height first.
        const h = await page.evaluate(() => { const c = document.querySelector('.content'); return c ? c.scrollHeight + (window.innerHeight - c.clientHeight) : document.documentElement.scrollHeight })
        await page.setViewportSize({ width: viewport.width, height: Math.min(Math.max(h, viewport.height), 4000) })
        await page.waitForTimeout(600)
        const buf = await page.screenshot({ fullPage: true, animations: 'disabled' })
        await page.setViewportSize(viewport)
        await page.waitForTimeout(400)
        await sharp(buf).png({ palette: true, quality: 85, compressionLevel: 9, effort: 8 }).toFile(join(out, `dependency-map-${tag}.png`))
      }
      await page.getByTestId('node-orders-api').click()
      check(`[${tag}] drawer opens on node click`, await page.getByTestId('service-drawer').isVisible().catch(() => false))
      await page.waitForTimeout(500)
      check(`[${tag}] no console errors`, errors.length === 0, errors.join(' | '))
      await ctx.close()
    }
  }
} finally {
  await browser.close()
  server.kill()
}
if (failures.length) {
  console.log(`\n${failures.length} check(s) failed`)
  process.exit(1)
}
console.log('\nDependency map checks passed.')