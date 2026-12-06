// Browser checks and screenshots (Playwright, chromium).
//
//   cd dashboard/e2e && npm install && npx playwright install chromium
//   node shots.mjs [--no-build] [--public] [--only=home,incident] [--out=../../docs/screenshots]
//
// Signed-in pages: builds the dashboard with `--mode e2e` (Clerk replaced by a stub, see
// ../vite.config.ts), serves it with `vite preview` and answers every /api call from
// ./mockApi.mjs (most fixtures captured from the live API, the rest labelled sample data there). Screenshots: desktop 1440x900 and
// mobile 375x812, light and dark. Console errors, failed requests and horizontal overflow
// are listed per page; the process exits 1 when any are found.
// --public also screenshots the real Clerk sign-in page of the deployed dashboard.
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
const flag = (n) => args.includes(`--${n}`)
const opt = (n, d) => args.find((a) => a.startsWith(`--${n}=`))?.split('=')[1] ?? d
const outDir = resolve(here, opt('out', '../../docs/screenshots'))
const extraDir = resolve(here, 'out')
const only = opt('only', '')?.split(',').filter(Boolean)
const PORT = 4173
const BASE = `http://127.0.0.1:${PORT}`
const PUBLIC_URL = process.env.SENTINEL_PUBLIC_URL ?? 'https://8080-agreljgcqcu3gwamun3ywq7ski.instabox.tech'

// `keep: true` pages go to docs/screenshots, the rest to e2e/out (git-ignored).
const PAGES = [
  { name: 'home', path: '/', keep: true, ready: 'main' },
  { name: 'problems', path: '/incidents', keep: true },
  { name: 'problem-detail', path: '/incidents/41', keep: true, ready: 'text=Approve' },
  { name: 'incident-proof', path: '/incidents/40/proof', keep: true, ready: '[data-testid="incident-proof"]' },
  { name: 'incident-proof-in-progress', path: '/incidents/41/proof', ready: '[data-testid="proof-in-progress"]' },
  { name: 'demo', path: '/demo', keep: true },
  // Task 21.1. `mode: 'clean'` removes the sample live problem so the buttons are usable.
  // The AI answer, the injection and incident 42 are SAMPLE DATA from mockApi.mjs.
  { name: 'demo-quick-scenarios', path: '/demo', keep: true, mode: 'clean', ready: '[data-testid="demo-quick"]' },
  { name: 'create', path: '/create', keep: true, mode: 'clean', ready: '[data-testid="create-page"]' },
  {
    name: 'create-plan',
    path: '/create',
    keep: true,
    mode: 'clean',
    act: async (page) => {
      await page.getByTestId('create-text').fill('My checkout service leaks memory after the 3 pm release')
      await page.getByTestId('design-btn').click()
      await page.getByTestId('plan-card').waitFor()
    },
  },
  {
    name: 'create-result',
    path: '/create',
    keep: true,
    mode: 'clean',
    act: async (page) => {
      await page.getByTestId('create-text').fill('My checkout service leaks memory after the 3 pm release')
      await page.getByTestId('design-btn').click()
      await page.getByTestId('inject-btn').click()
      await page.getByRole('button', { name: 'Yes, inject it' }).click()
      await page.getByTestId('comparison-card').waitFor({ timeout: 10000 })
    },
  },
  { name: 'reliability', path: '/reliability', keep: true },
  {
    name: 'ask-sentinel',
    path: '/copilot',
    keep: true,
    act: async (page) => {
      await page.getByLabel('Question').fill('Why is orders-api slow?')
      await page.getByRole('button', { name: 'Ask', exact: true }).click()
      await page.getByText('faulty image tag').first().waitFor()
    },
  },
  { name: 'guide', path: '/guide', keep: true },
  { name: 'services', path: '/overview' },
  { name: 'approvals', path: '/approvals' },
  { name: 'dependency-map', path: '/dependency-map', keep: true, ready: '.react-flow__node' },
  { name: 'insights', path: '/insights' },
  { name: 'audit', path: '/audit' },
  { name: 'control', path: '/control' },
]
const SIZES = { desktop: { width: 1440, height: 900 }, mobile: { width: 375, height: 812 } }
const THEMES = ['light', 'dark']

function waitForServer(url, ms = 20000) {
  const end = Date.now() + ms
  return new Promise((ok, fail) => {
    const tryOnce = () =>
      http
        .get(url, (r) => (r.resume(), ok()))
        .on('error', () => (Date.now() > end ? fail(new Error('preview server did not start')) : setTimeout(tryOnce, 300)))
    tryOnce()
  })
}

async function save(page, file) {
  // The app shell scrolls inside .content, so grow the viewport to the content height first.
  const h = await page.evaluate(() => {
    const c = document.querySelector('.content')
    return c ? c.scrollHeight + (window.innerHeight - c.clientHeight) : document.documentElement.scrollHeight
  })
  const vp = page.viewportSize()
  await page.setViewportSize({ width: vp.width, height: Math.min(Math.max(h, vp.height), 8000) })
  await page.waitForTimeout(400)
  const buf = await page.screenshot({ fullPage: true, animations: 'disabled' })
  const out = await sharp(buf).png({ palette: true, quality: 85, compressionLevel: 9, effort: 8 }).toBuffer()
  await sharp(out).toFile(file)
  return out.length
}

function watch(page, bucket) {
  page.on('console', (m) => {
    if (m.type() === 'error') bucket.push(`console.error: ${m.text().slice(0, 300)}`)
  })
  page.on('pageerror', (e) => bucket.push(`pageerror: ${String(e.message).slice(0, 300)}`))
  page.on('requestfailed', (r) => bucket.push(`requestfailed: ${r.url().slice(0, 120)} ${r.failure()?.errorText}`))
  page.on('response', (r) => {
    if (r.status() >= 400 && r.url().startsWith(BASE)) bucket.push(`http ${r.status()}: ${r.url().slice(0, 120)}`)
  })
}

async function overflowOf(page) {
  return page.evaluate(() => {
    const de = document.documentElement
    const vw = de.clientWidth
    const wide = [...document.querySelectorAll('body *')]
      .filter((el) => {
        const r = el.getBoundingClientRect()
        return r.width > 0 && r.right > vw + 1 && getComputedStyle(el).position !== 'fixed'
      })
      .slice(0, 3)
      .map((el) => `${el.tagName.toLowerCase()}.${String(el.className).split(' ')[0]}`)
    return de.scrollWidth > vw + 1 ? { scrollWidth: de.scrollWidth, vw, wide } : null
  })
}

async function signedIn(browser, problems) {
  const mock = createMock()
  const stats = []
  for (const [sizeName, viewport] of Object.entries(SIZES)) {
    for (const theme of THEMES) {
      const ctx = await browser.newContext({
        viewport,
        isMobile: sizeName === 'mobile',
        hasTouch: sizeName === 'mobile',
        colorScheme: theme,
        deviceScaleFactor: 1,
      })
      await ctx.addInitScript(
        ([t]) => {
          localStorage.setItem('sentinel.theme', t)
          localStorage.setItem('sentinel.onboarding.v1', JSON.stringify({ done: { signin: true, services: true }, dismissed: false, tourSeen: true }))
        },
        [theme],
      )
      await ctx.route('**/api/**', (route) => {
        const req = route.request()
        const url = new URL(req.url())
        const hit = mock.handle(req.method(), url)
        if (!hit) return route.fulfill({ status: 404, contentType: 'application/json', body: '{"detail":"not mocked"}' })
        return route.fulfill({ status: hit[0], contentType: 'application/json', body: JSON.stringify(hit[1]) })
      })
      await ctx.routeWebSocket(/\/api\/ws/, () => {
        /* accept the connection and stay silent: the app shows "live" */
      })
      for (const pg of PAGES) {
        if (only?.length && !only.includes(pg.name)) continue
        const page = await ctx.newPage()
        const bucket = []
        watch(page, bucket)
        mock.setMode(pg.mode ?? 'busy')
        await page.goto(BASE + pg.path, { waitUntil: 'networkidle' })
        if (pg.ready) await page.locator(pg.ready).first().waitFor({ timeout: 8000 }).catch(() => bucket.push(`not found: ${pg.ready}`))
        if (pg.act) await pg.act(page).catch((e) => bucket.push(`act failed: ${e.message.split('\n')[0]}`))
        await page.waitForTimeout(1500) // charts animate in
        const ov = await overflowOf(page)
        if (ov) bucket.push(`horizontal overflow: ${JSON.stringify(ov)}`)
        const dir = pg.keep ? outDir : extraDir
        mkdirSync(dir, { recursive: true })
        const label = `${pg.name}-${sizeName}-${theme}`
        const bytes = await save(page, join(dir, `${label}.png`))
        stats.push({ label, kb: Math.round(bytes / 1024) })
        if (bucket.length) problems.push({ label, issues: [...new Set(bucket)] })
        await page.close()
      }
      await ctx.close()
    }
  }
  return stats
}

async function publicSignIn(browser, problems) {
  const stats = []
  for (const [sizeName, viewport] of Object.entries(SIZES)) {
    for (const theme of THEMES) {
      const ctx = await browser.newContext({ viewport, isMobile: sizeName === 'mobile', colorScheme: theme, deviceScaleFactor: 1 })
      await ctx.addInitScript(([t]) => localStorage.setItem('sentinel.theme', t), [theme])
      const page = await ctx.newPage()
      const bucket = []
      page.on('console', (m) => m.type() === 'error' && bucket.push(`console.error: ${m.text().slice(0, 300)}`))
      page.on('pageerror', (e) => bucket.push(`pageerror: ${String(e.message).slice(0, 300)}`))
      await page.goto(PUBLIC_URL, { waitUntil: 'load', timeout: 60000 })
      await page.locator('.cl-rootBox, .cl-signIn-root, input[name="identifier"]').first().waitFor({ timeout: 20000 }).catch(() => bucket.push('Clerk sign-in form did not appear'))
      await page.waitForTimeout(1000)
      const ov = await overflowOf(page)
      if (ov) bucket.push(`horizontal overflow: ${JSON.stringify(ov)}`)
      mkdirSync(outDir, { recursive: true })
      const label = `sign-in-${sizeName}-${theme}`
      stats.push({ label, kb: Math.round((await save(page, join(outDir, `${label}.png`))) / 1024) })
      if (bucket.length) problems.push({ label, issues: [...new Set(bucket)] })
      await ctx.close()
    }
  }
  return stats
}

async function main() {
  const problems = []
  let server
  if (!flag('public') || flag('with-app')) {
    if (!flag('no-build')) {
      rmSync(join(dashboardDir, 'dist-e2e'), { recursive: true, force: true })
      const b = spawnSync(process.execPath, [join(dashboardDir, 'node_modules/vite/bin/vite.js'), 'build', '--mode', 'e2e', '--outDir', 'dist-e2e'], {
        cwd: dashboardDir,
        env: { ...process.env, VITE_CLERK_PUBLISHABLE_KEY: 'pk_test_e2e_stub' },
        stdio: 'inherit',
      })
      if (b.status !== 0) throw new Error('e2e build failed')
    }
    server = spawn(process.execPath, [join(dashboardDir, 'node_modules/vite/bin/vite.js'), 'preview', '--outDir', 'dist-e2e', '--host', '127.0.0.1', '--port', String(PORT), '--strictPort'], { cwd: dashboardDir, stdio: 'ignore' })
    await waitForServer(BASE)
  }
  const browser = await chromium.launch()
  try {
    const stats = []
    if (!flag('public') || flag('with-app')) stats.push(...(await signedIn(browser, problems)))
    if (flag('public')) stats.push(...(await publicSignIn(browser, problems)))
    console.log(stats.map((s) => `${s.label}.png ${s.kb} KB`).join('\n'))
  } finally {
    await browser.close()
    server?.kill()
  }
  if (problems.length) {
    console.log('\nISSUES')
    for (const p of problems) console.log(`- ${p.label}\n    ${p.issues.join('\n    ')}`)
    process.exitCode = 1
  } else console.log('\nNo console errors, failed requests or horizontal overflow.')
}

main().catch((e) => {
  console.error(e)
  process.exit(2)
})
