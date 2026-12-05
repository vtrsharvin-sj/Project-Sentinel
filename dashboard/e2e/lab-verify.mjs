// Full browser verification of the live Sentinel Lab (Playwright, headless Chromium).
//
//   cd dashboard/e2e && node lab-verify.mjs [--url=...] [--combos=desktop-light,desktop-dark,mobile-light,mobile-dark]
//                                           [--out=out/verify] [--pause=45]
//
// For each viewport (1440x900, 375x812) and theme (light, dark): landing, three built-in scenarios
// (the Bad deployment one is approved by hand), the AI author with a sentence, "Ask AI to diagnose",
// History, Figures and Docs. Asserts: no console errors, no horizontal overflow, no failed requests
// or HTTP errors, and that neither the Adaption key / model id (read from ./.env, never printed) nor
// any generic key pattern appears in a page's HTML or in any network response body.
// Screenshots go to <out> (git-ignored). Exit code 1 on any problem.
import { mkdirSync, readFileSync, existsSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, resolve } from 'node:path'
import { chromium } from 'playwright'

const here = dirname(fileURLToPath(import.meta.url))
const args = process.argv.slice(2)
const opt = (n, d) => args.find((a) => a.startsWith(`--${n}=`))?.slice(n.length + 3) ?? d
const base = (opt('url', 'https://vtrsharvin-sj.github.io/Project-Sentinel/')).replace(/\/?$/, '/')
const outDir = resolve(here, opt('out', 'out/verify'))
const pauseSec = Number(opt('pause', '45'))
const SENTENCE = 'my orders API leaks memory after the 3 pm deploy'
mkdirSync(outDir, { recursive: true })

const COMBOS = {
  'desktop-light': { viewport: { width: 1440, height: 900 }, theme: 'light' },
  'desktop-dark': { viewport: { width: 1440, height: 900 }, theme: 'dark' },
  'mobile-light': { viewport: { width: 375, height: 812 }, theme: 'light', mobile: true },
  'mobile-dark': { viewport: { width: 375, height: 812 }, theme: 'dark', mobile: true },
}
const wanted = opt('combos', Object.keys(COMBOS).join(',')).split(',')

// Sensitive literals from the git-ignored .env, compared silently.
const literals = []
const envPath = resolve(here, '../../.env')
if (existsSync(envPath)) {
  for (const line of readFileSync(envPath, 'utf8').split(/\r?\n/)) {
    const m = /^\s*(ADAPTION_API_KEY|ADAPTION_MODEL|NEXUS_API_KEY|CLERK_SECRET_KEY)\s*=\s*(.*)$/.exec(line)
    if (m) { const v = m[2].trim().replace(/^["']|["']$/g, ''); if (v.length >= 8) literals.push({ name: m[1], value: v }) }
  }
}
const PATTERNS = [/nvapi-[A-Za-z0-9_-]{8,}/, /ibssh_[A-Za-z0-9]{6,}/, /pt_live_[A-Za-z0-9]{6,}/, /\bsk_(live|test)_[A-Za-z0-9]{8,}/, /\bsk-[A-Za-z0-9]{16,}/, /-----BEGIN [A-Z ]*PRIVATE KEY-----/, /\bglm-\d/i]
const leaks = (text) => {
  const hit = []
  for (const l of literals) if (text.includes(l.value)) hit.push(`literal ${l.name}`)
  for (const p of PATTERNS) if (p.test(text)) hit.push(`pattern ${p}`)
  return hit
}

const problems = []
const summary = []
const browser = await chromium.launch()

async function overflow(page, label) {
  const o = await page.evaluate(() => ({ sw: document.documentElement.scrollWidth, cw: document.documentElement.clientWidth, bw: document.body.scrollWidth }))
  if (Math.max(o.sw, o.bw) > o.cw + 1) problems.push(`${label}: horizontal overflow (scrollWidth ${Math.max(o.sw, o.bw)} > ${o.cw})`)
}
async function pageLeaks(page, label) {
  const html = await page.content()
  const h = leaks(html)
  if (h.length) problems.push(`${label}: sensitive string in page HTML (${h.join(', ')})`)
}
const finishedNow = (page) => page.waitForFunction(() => { const b = [...document.querySelectorAll('button')].find((x) => /Finish/.test(x.textContent || '')); return !!b && b.disabled }, null, { timeout: 240000 })

let first = true
for (const name of wanted) {
  const c = COMBOS[name]
  if (!c) { problems.push(`unknown combo ${name}`); continue }
  if (!first && pauseSec > 0) { console.log(`(waiting ${pauseSec}s so the sandbox rate limit resets)`); await new Promise((r) => setTimeout(r, pauseSec * 1000)) }
  first = false
  const ctx = await browser.newContext({ viewport: c.viewport, colorScheme: c.theme, isMobile: !!c.mobile, hasTouch: !!c.mobile, deviceScaleFactor: 1 })
  await ctx.addInitScript((t) => { try { localStorage.setItem('sentinel-lab.theme', t) } catch { /* ignore */ } }, c.theme)
  const page = await ctx.newPage()
  const L = (s) => `[${name}] ${s}`
  const sandbox = []
  const bodiesChecked = { n: 0 }
  page.on('console', (m) => { if (m.type() === 'error' || m.type() === 'warning' && /error|failed/i.test(m.text())) problems.push(L(`console ${m.type()}: ${m.text().slice(0, 200)}`)) })
  page.on('pageerror', (e) => problems.push(L(`page error: ${String(e).slice(0, 200)}`)))
  page.on('requestfailed', (r) => problems.push(L(`request failed: ${r.method()} ${r.url().slice(0, 120)} ${r.failure()?.errorText}`)))
  page.on('response', async (r) => {
    const u = r.url()
    if (u.includes('/api/sandbox')) sandbox.push({ m: r.request().method(), p: new URL(u).pathname.replace('/api/sandbox', ''), s: r.status(), cors: !!r.headers()['access-control-allow-origin'] })
    if (r.status() >= 400) problems.push(L(`HTTP ${r.status()} ${u.slice(0, 120)}`))
    try {
      const ct = r.headers()['content-type'] ?? ''
      if (/json|text|javascript|css|html|xml|svg/.test(ct)) {
        const body = await r.text()
        bodiesChecked.n++
        const h = leaks(body)
        if (h.length) problems.push(L(`sensitive string in response ${new URL(u).pathname} (${h.join(', ')})`))
      }
    } catch { /* redirects or aborted bodies */ }
  })
  const shot = async (label, full = false) => { await page.screenshot({ path: resolve(outDir, `${name}-${label}.png`), fullPage: full }); }
  const scenarioResults = []

  // Landing
  const resp = await page.goto(base, { waitUntil: 'networkidle' })
  if (resp?.status() !== 200) problems.push(L(`landing HTTP ${resp?.status()}`))
  await page.waitForSelector('h1')
  await page.waitForTimeout(1200)
  await shot('01-landing'); await shot('01-landing-full', true)
  await overflow(page, L('landing')); await pageLeaks(page, L('landing'))
  const aiBadge = await page.locator('.badge.ai', { hasText: 'AI on' }).count()
  if (!aiBadge) problems.push(L('"AI on" badge not shown (sandbox offline?)'))

  // Playground
  await page.goto(`${base}#/playground`, { waitUntil: 'networkidle' })
  await page.waitForSelector('text=Pick a problem')
  await overflow(page, L('playground')); await shot('02-playground-start')
  await page.getByRole('button', { name: '16x' }).click()

  for (const sc of ['CPU hog', 'Crash', 'Bad deployment']) {
    await page.locator('.scenario-card', { hasText: new RegExp(`^${sc}`) }).first().click()
    await page.getByRole('button', { name: 'Reset' }).click()
    await page.getByRole('button', { name: '16x' }).click()
    await page.getByRole('button', { name: 'Start', exact: true }).click()
    let approved = false
    const t0 = Date.now()
    // wait for finish, approving any approval request on the way
    for (;;) {
      if (Date.now() - t0 > 240000) { problems.push(L(`${sc}: did not finish in 240 s`)); break }
      const ap = page.locator('#approval-card')
      if (await ap.count()) {
        if (!approved) { await ap.scrollIntoViewIfNeeded(); await shot(`03-approval-${sc.replace(/\s/g, '')}`); await overflow(page, L('approval card')) }
        await ap.getByRole('button', { name: 'Approve' }).click(); approved = true
      }
      const done = await page.evaluate(() => { const b = [...document.querySelectorAll('button')].find((x) => /Finish/.test(x.textContent || '')); return !!b && b.disabled })
      if (done) break
      await page.waitForTimeout(400)
    }
    scenarioResults.push(`${sc}: ${Math.round((Date.now() - t0) / 1000)}s${approved ? ' approved' : ''}`)
    await page.waitForTimeout(500)
    await shot(`04-run-${sc.replace(/\s/g, '')}`)
    if (sc === 'Bad deployment') await shot('04-run-BadDeployment-full', true)
    await overflow(page, L(`playground after ${sc}`))
  }
  // If the bad deployment never asked, force a rollback approval by hand so the approval path is covered.
  if (!scenarioResults.some((r) => /approved/.test(r))) {
    await page.locator('.scenario-card', { hasText: /^Bad deployment/ }).first().click()
    await page.getByRole('button', { name: 'Reset' }).click()
    await page.getByRole('button', { name: 'Start', exact: true }).click()
    await page.waitForTimeout(1500)
    await page.getByLabel('Action').selectOption('rollback')
    await page.getByRole('button', { name: 'Run it' }).click()
    await page.waitForSelector('#approval-card', { timeout: 30000 })
    await shot('03-approval-manual')
    await page.locator('#approval-card').getByRole('button', { name: 'Approve' }).click()
    scenarioResults.push('manual rollback approved')
    await finishedNow(page).catch(() => {})
  }

  // AI author + ask AI to diagnose
  await page.getByRole('button', { name: 'Reset' }).click()
  await page.getByLabel(/What goes wrong/).fill(SENTENCE)
  await page.getByRole('button', { name: /Create with/ }).click()
  await page.waitForSelector('.callout[role=status] strong', { timeout: 90000 })
  const callout = (await page.locator('.callout[role=status]').first().innerText()).replace(/\s+/g, ' ')
  const aiAuthored = /Written by the AI/.test(callout)
  if (!aiAuthored) problems.push(L(`author did not return an AI scenario: ${callout.slice(0, 160)}`))
  await page.locator('.callout[role=status]').first().scrollIntoViewIfNeeded()
  await shot('05-ai-author'); await overflow(page, L('after ai author'))
  await page.getByRole('button', { name: '16x' }).click()
  await page.getByRole('button', { name: 'Start', exact: true }).click()
  await page.waitForFunction(() => { const b = [...document.querySelectorAll('button')].find((x) => /Ask AI to diagnose/.test(x.textContent || '')); return b && !b.disabled }, null, { timeout: 150000 })
  await page.getByRole('button', { name: /Pause/ }).click().catch(() => {})
  await page.getByRole('button', { name: /Ask AI to diagnose/ }).click()
  await page.waitForSelector('text=AI vs rules', { timeout: 90000 })
  const aiSays = await page.getByText('AI says').count()
  if (!aiSays) problems.push(L('AI second opinion not shown as AI'))
  await page.getByText('AI vs rules').first().scrollIntoViewIfNeeded()
  await shot('06-ai-diagnose'); await shot('06-ai-diagnose-full', true); await overflow(page, L('after ai diagnose')); await pageLeaks(page, L('playground'))
  await page.getByRole('button', { name: /Resume/ }).click().catch(() => {})
  await page.getByRole('button', { name: /Finish/ }).click().catch(() => {})

  // History, Figures, Docs
  for (const [label, route, wait] of [['07-history', 'history', 'h1'], ['08-figures', 'figures', 'img'], ['09-docs', 'docs', 'h1']]) {
    await page.evaluate((r) => { location.hash = `#/${r}` }, route)
    await page.waitForSelector(wait)
    await page.waitForLoadState('networkidle')
    await page.waitForTimeout(1200)
    await shot(label); await shot(`${label}-full`, true)
    await overflow(page, L(label)); await pageLeaks(page, L(label))
  }
  const bad = sandbox.filter((s) => s.s !== 200 || !s.cors)
  if (bad.length) problems.push(L(`sandbox calls not 200 or without CORS header: ${JSON.stringify(bad)}`))
  summary.push(`${name}: scenarios [${scenarioResults.join('; ')}], aiAuthored=${aiAuthored}, aiSays=${aiSays}, sandbox=${sandbox.map((s) => `${s.m} ${s.p} ${s.s}`).join(', ')}, bodies checked=${bodiesChecked.n}`)
  await ctx.close()
}
await browser.close()
console.log(summary.join('\n'))
console.log(`literals checked: ${literals.map((l) => l.name).join(', ') || '(none)'}`)
console.log(problems.length ? `PROBLEMS (${problems.length}):\n- ${[...new Set(problems)].join('\n- ')}` : 'No console errors, overflow, failed requests, or sensitive strings.')
process.exit(problems.length ? 1 : 0)
