// Screenshots of Sentinel Lab for the README (Playwright, headless Chromium, desktop 1440x900).
//
//   cd dashboard/e2e && node lab-shots.mjs [--url=https://vtrsharvin-sj.github.io/Project-Sentinel/]
//
// Writes docs/screenshots/lab-{landing,playground,figures}-{light,dark}.png. Static pages only:
// no AI calls are made, so nothing here depends on the sandbox server being awake.
import { mkdirSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, resolve } from 'node:path'
import { chromium } from 'playwright'

const here = dirname(fileURLToPath(import.meta.url))
const args = process.argv.slice(2)
const opt = (n, d) => args.find((a) => a.startsWith(`--${n}=`))?.slice(n.length + 3) ?? d
const URL_ = opt('url', 'https://vtrsharvin-sj.github.io/Project-Sentinel/')
const base = URL_.endsWith('/') ? URL_ : `${URL_}/`
const outDir = resolve(here, '../../docs/screenshots')
mkdirSync(outDir, { recursive: true })

const browser = await chromium.launch()
const problems = []
for (const theme of ['light', 'dark']) {
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 }, colorScheme: theme })
  await ctx.addInitScript((t) => { try { localStorage.setItem('sentinel-lab.theme', t) } catch { /* ignore */ } }, theme)
  const page = await ctx.newPage()
  page.on('console', (m) => { if (m.type() === 'error') problems.push(`${theme} console error: ${m.text().slice(0, 160)}`) })
  page.on('pageerror', (e) => problems.push(`${theme} page error: ${String(e).slice(0, 160)}`))
  for (const [name, route, wait] of [
    ['landing', '', 'h1'],
    ['playground', '#/playground', 'text=Pick a problem'],
    ['figures', '#/figures', 'img'],
  ]) {
    await page.goto(`${base}${route}`, { waitUntil: 'networkidle' })
    await page.waitForSelector(wait)
    await page.waitForTimeout(800)
    const file = resolve(outDir, `lab-${name}-${theme}.png`)
    await page.screenshot({ path: file })
    console.log('screenshot', `lab-${name}-${theme}.png`)
  }
  await ctx.close()
}
await browser.close()
console.log(problems.length ? `PROBLEMS:\n- ${problems.join('\n- ')}` : 'No console errors.')
process.exit(problems.length ? 1 : 0)
