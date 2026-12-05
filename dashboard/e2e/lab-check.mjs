// Browser check of Sentinel Lab (Playwright, headless Chromium).
//
//   cd dashboard/e2e && node lab-check.mjs [--url=https://vtrsharvin-sj.github.io/Project-Sentinel/] [--tag=pages]
//
// Opens the playground, runs the default built-in scenario to the end, asks the AI for a second
// opinion, then creates a scenario from a sentence with the AI author. Records every console
// error, failed request and sandbox response (status and CORS header only, never bodies with
// secrets), and saves screenshots to docs/screenshots/lab-<tag>-*.png. Exit code 1 on problems.
import { mkdirSync, writeFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, resolve } from 'node:path'
import { chromium } from 'playwright'

const here = dirname(fileURLToPath(import.meta.url))
const args = process.argv.slice(2)
const opt = (n, d) => args.find((a) => a.startsWith(`--${n}=`))?.slice(n.length + 3) ?? d
const URL_ = opt('url', 'https://vtrsharvin-sj.github.io/Project-Sentinel/')
const tag = opt('tag', 'pages')
const outDir = resolve(here, opt('out', '../../docs/screenshots'))
mkdirSync(outDir, { recursive: true })
const SENTENCE = 'Our payment service slowly leaks memory after every deploy and keeps getting restarted'

const browser = await chromium.launch()
const page = await browser.newPage({ viewport: { width: 1440, height: 900 } })
const problems = []
const sandbox = []
page.on('console', (m) => { if (m.type() === 'error') problems.push(`console error: ${m.text().slice(0, 200)}`) })
page.on('pageerror', (e) => problems.push(`page error: ${String(e).slice(0, 200)}`))
page.on('requestfailed', (r) => problems.push(`request failed: ${r.method()} ${r.url().slice(0, 120)} ${r.failure()?.errorText}`))
page.on('request', (r) => {
  if (r.url().includes('/api/sandbox/analyze')) {
    mkdirSync(resolve(here, 'out'), { recursive: true })
    writeFileSync(resolve(here, 'out', 'analyze-payload.json'), r.postData() ?? '')
  }
})
page.on('response', async (r) => {
  const u = r.url()
  if (u.includes('/api/sandbox')) {
    sandbox.push({ method: r.request().method(), path: new URL(u).pathname, status: r.status(), cors: r.headers()['access-control-allow-origin'] ?? null })
  } else if (r.status() >= 400) {
    problems.push(`HTTP ${r.status()} ${u.slice(0, 120)}`)
  }
})

const shot = async (name) => { await page.screenshot({ path: resolve(outDir, `lab-${tag}-${name}.png`) }); console.log('screenshot', `lab-${tag}-${name}.png`) }

const base = URL_.endsWith('/') ? URL_ : `${URL_}/`
const resp = await page.goto(base, { waitUntil: 'networkidle' })
console.log('landing HTTP', resp?.status(), 'title:', await page.title())
await page.waitForSelector('h1')
await shot('landing')

await page.goto(`${base}#/playground`, { waitUntil: 'networkidle' })
await page.waitForSelector('text=Pick a problem')
console.log('scenario cards:', await page.locator('.scenario-card').count())
// AI badge once /status answered
await page.waitForTimeout(1500)
console.log('AI badges:', JSON.stringify({ ai: await page.locator('.badge.ai').count(), offline: await page.getByText('Offline mode').count() }))

// 1. built-in scenario: run at 16x until finished
await page.getByRole('button', { name: '16x' }).click()
await page.getByRole('button', { name: 'Start', exact: true }).click()
const t0 = Date.now()
await page.waitForFunction(() => { const b = [...document.querySelectorAll('button')].find((x) => /Finish/.test(x.textContent || '')); return b && b.disabled }, null, { timeout: 180000 })
console.log(`built-in scenario finished in ${Math.round((Date.now() - t0) / 1000)} s`)
await page.locator('.chart-box').first().evaluate((el) => el.scrollIntoView({ block: 'center' }))
await page.waitForTimeout(400)
await shot('run-finished')

// 2. AI second opinion (rerun to the detection point so the button is available again)
await page.getByRole('button', { name: /Reset/ }).click()
await page.getByRole('button', { name: '16x' }).click()
await page.getByRole('button', { name: 'Start', exact: true }).click()
const ask = page.getByRole('button', { name: /Ask AI to diagnose/ })
await page.waitForFunction(() => { const b = [...document.querySelectorAll('button')].find((x) => /Ask AI to diagnose/.test(x.textContent || '')); return b && !b.disabled }, null, { timeout: 120000 })
await page.getByRole('button', { name: /Pause/ }).click().catch(() => {})
await ask.click()
await page.waitForSelector('text=AI vs rules', { timeout: 90000 })
const aiSays = await page.getByText('AI says').count()
console.log('AI second opinion shown, "AI says" panels:', aiSays)
await shot('ai-second-opinion')

// 3. AI author
await page.getByRole('button', { name: /Reset/ }).click()
await page.getByLabel(/What goes wrong/).fill(SENTENCE)
await page.getByRole('button', { name: /Create with/ }).click()
await page.waitForSelector('.callout[role=status] strong', { timeout: 90000 })
const callout = (await page.locator('.callout[role=status]').first().innerText()).replace(/\s+/g, ' ')
console.log('author result:', callout.slice(0, 260))
const aiAuthored = /Written by the AI/.test(callout)
console.log('authored by AI:', aiAuthored)
await page.getByRole('button', { name: 'Start', exact: true }).click()
await page.waitForTimeout(4000)
await shot('ai-author')

await browser.close()
console.log('sandbox calls:', JSON.stringify(sandbox))
const badSandbox = sandbox.filter((s) => s.status !== 200 || !s.cors)
if (badSandbox.length) problems.push(`sandbox calls not 200 or without CORS header: ${JSON.stringify(badSandbox)}`)
if (!aiAuthored) problems.push('author did not return an AI scenario')
if (!aiSays) problems.push('AI second opinion not shown as AI')
console.log(problems.length ? `PROBLEMS (${problems.length}):\n- ${problems.join('\n- ')}` : 'No console errors, failed requests or unexpected HTTP errors.')
process.exit(problems.length ? 1 : 0)
