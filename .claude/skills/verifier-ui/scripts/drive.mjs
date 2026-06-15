// MFlow UI verification driver — drives the real app per role/task through Playwright.
//
// Auth is form login: reads { "<email>": "<password>", ... } from MFLOW_CREDS
// (default /tmp/mflow-creds.json). Screenshots go to MFLOW_SHOTS (default /tmp/mflow-shots).
// Run from a dir where `playwright` resolves (e.g. a temp `npm i playwright` dir):
//   MFLOW_CREDS=/tmp/mflow-creds.json node drive.mjs <command> [args]
//
// Commands:
//   complete <email> <taskTitle> ['{"fail":true}']  — open the role's ready task, fill its form, submit
//   sieverun <email>                                 — full sub-lot add/edit/delete/validate/complete on Sieve Run
//   reopen   <email> <taskTitle>                     — reopen a recently-completed task; show re-lock + prefill
//   config   <email>                                 — /config: edit a PSD range + show audit history
//   lotsizeAndRestore <email>                        — /config: edit lot size 2->3->2 + restore PSD range
//   admin    <email>                                 — /admin: show held jobs; open (but DON'T execute) close/purge gates
//
// Task titles match TaskCard's TASK_DISPLAY map (e.g. "Sieve Run", "Trial Run (2kg)", "QC Gate 1").
import { chromium } from 'playwright'
import { readFileSync } from 'fs'
const APP = process.env.MFLOW_APP || 'http://localhost:5173'
const SHOT = process.env.MFLOW_SHOTS || '/tmp/mflow-shots'
const creds = JSON.parse(readFileSync(process.env.MFLOW_CREDS || '/tmp/mflow-creds.json', 'utf8'))
// In-spec ragi PSD values (default spec: 6/6 in range, recovery 99.75 -> PSD pass).
const PSD = { '425': '0.05', '300': '0.7', '212': '7.5', '150': '11', '118': '13', 'Passed': '67.5' }

const log = (...a) => console.log(...a)
async function visible(page) { return (await page.locator('body').innerText()).replace(/\n+/g, ' | ').slice(0, 900) }

async function signIn(page, email) {
  const pw = creds[email]; if (!pw) throw new Error('no password for ' + email + ' in creds file')
  await page.goto(APP, { waitUntil: 'domcontentloaded' })
  await page.locator('input[type=email]').fill(email)
  await page.locator('input[type=password]').fill(pw)
  await page.locator('button[type=submit]').click()
  await page.waitForFunction(() => !document.querySelector('input[type=password]') || document.body.innerText.includes('Invalid email'), { timeout: 15000 })
  if (await page.locator('text=Invalid email or password').count()) throw new Error('login rejected ' + email)
  await page.waitForLoadState('networkidle')
}

// Expand the (first) task card whose text contains `title`, then start it if it's "Ready".
async function openTask(page, title) {
  const card = page.locator('div.border-l-4', { hasText: title }).first()
  await card.waitFor({ timeout: 10000 })
  await card.locator('text=' + title).first().click() // expand
  await page.waitForTimeout(400)
  if (await card.locator('button', { hasText: /Start Task|Start Milling/ }).count()) {
    await card.locator('button', { hasText: /Start Task|Start Milling/ }).click()
    await page.waitForTimeout(800)
  }
  return card
}

// taskTitle -> form filler. Add a new entry when a task gets a new form.
const FILLERS = {
  async 'Grain Inspection'(card, page, opt) {
    await card.locator('button', { hasText: opt?.fail ? '✕ Reject' : '✓ Pass' }).click()
    await card.locator('button', { hasText: 'Submit Inspection' }).click()
  },
  async 'Pre-Run Mill Clean'(card) { await card.locator('button', { hasText: 'Mark Done' }).click() },
  async 'Mill Setup'(card) {
    await card.locator('input[placeholder="e.g. 0.5"]').fill('0.5')
    await card.locator('input[placeholder="e.g. 1440"]').fill('1440')
    await card.locator('button', { hasText: 'Complete Setup' }).click()
  },
  async 'Trial Run (2kg)'(card) { await card.locator('button', { hasText: 'Mark Done' }).click() },
  async 'Trial PSD Check'(card, page, opt) {
    if (opt?.notTested) {
      await card.locator('button', { hasText: 'Mark as not tested' }).click(); await page.waitForTimeout(300)
      await card.locator('input').last().fill('lab unavailable — sampled next batch')
      await card.locator('button', { hasText: /Save \(Not Tested\)/ }).click()
    } else {
      for (const l of ['425', '300', '212', '150', '118', 'Passed'])
        await card.locator('label', { hasText: l + (l === 'Passed' ? '' : ' µm') }).first().locator('input[type=number]').fill(PSD[l])
      await card.locator('button', { hasText: /Save Trial PSD/ }).click()
    }
  },
  async 'Sieve Setup'(card) { await card.locator('button', { hasText: 'Confirm Setup' }).click() },
  async 'Confirm Mesh Fitted'(card) {
    await card.locator('button', { hasText: 'Intact' }).click()
    await card.locator('button', { hasText: 'Confirm & Continue' }).click()
  },
  async 'Pre-Run Sieve Clean'(card) {
    for (const it of ['Sieve body wiped down', 'Mesh brushed clean', 'Collection tray cleared'])
      await card.locator('label', { hasText: it }).locator('input[type=checkbox]').check()
    await card.locator('button', { hasText: 'Mark Clean Done' }).click()
  },
  async 'Post-Run Sieve Clean'(card) { await FILLERS['Pre-Run Sieve Clean'](card) },
  async 'Sieve Run'(card) { await card.locator('button', { hasText: 'Complete Sieve Run' }).click() },
  async 'Log Choker Output'(card) {
    await card.locator('label', { hasText: 'Choker output' }).locator('input').fill('1')
    await card.locator('button', { hasText: 'Save Choker Log' }).click()
  },
  async 'Flour Moisture Test'(card, page, opt) {
    await card.locator('input[type=number]').fill(opt?.moisture ?? '11.5')
    await card.locator('button', { hasText: opt?.fail ? '✕ Fail' : '✓ Pass' }).click()
    await card.locator('button', { hasText: 'Submit' }).click()
  },
  async 'QC Gate 1'(card) {
    for (const l of ['425', '300', '212', '150', '118', 'Passed'])
      await card.locator('label', { hasText: l + (l === 'Passed' ? '' : ' µm') }).first().locator('input[type=number]').fill(PSD[l])
    for (const it of ['Moisture test passed', 'No foreign matter observed', 'Drums labelled correctly'])
      await card.locator('label', { hasText: it }).locator('input[type=checkbox]').check()
    await card.locator('button', { hasText: 'Release' }).click()
    await card.locator('button', { hasText: 'Submit QC Gate' }).click()
  },
}

function withPage(fn) {
  return async (...args) => {
    const browser = await chromium.launch(); const page = await browser.newPage()
    const errs = []
    page.on('console', m => m.type() === 'error' && errs.push(m.text()))
    page.on('pageerror', e => errs.push('pageerror:' + e.message))
    try { await fn(page, errs, ...args) }
    finally { if (errs.length) log('CONSOLE ERRORS:', JSON.stringify(errs.slice(0, 8))); await browser.close() }
  }
}
const snapper = (page, prefix) => async (tag) => {
  const p = `${SHOT}/${prefix}-${tag}.png`
  await page.screenshot({ path: p, fullPage: true })
  log(tag, '::', (await visible(page)).slice(0, 500))
}

const complete = withPage(async (page, errs, email, title, optJson) => {
  const opt = optJson && optJson.startsWith('{') ? JSON.parse(optJson) : null
  await signIn(page, email)
  const card = await openTask(page, title)
  const filler = FILLERS[title]; if (!filler) throw new Error('no filler for "' + title + '"')
  await filler(card, page, opt)
  await page.waitForTimeout(1500)
  await page.screenshot({ path: `${SHOT}/done-${title.replace(/\W+/g, '_')}.png`, fullPage: true })
  log('AFTER', title, '->', await visible(page))
})

const sieverun = withPage(async (page, errs, email) => {
  page.on('dialog', d => d.accept()) // accept delete confirm()
  await signIn(page, email)
  const card = await openTask(page, 'Sieve Run')
  const snap = snapper(page, 'sieverun')
  await page.waitForTimeout(600); await snap('01-start')
  const addLot = async (drums, quality, notes) => {
    await card.locator('button', { hasText: '+ Add sub-lot' }).click(); await page.waitForTimeout(200)
    const ed = card.locator('div.border-blue-200')
    await ed.locator('input[type=number]').fill(String(drums))
    if (quality) await ed.locator('button', { hasText: new RegExp('^' + quality + '$', 'i') }).click()
    if (notes) await ed.locator('input:not([type=number])').fill(notes)
    await ed.locator('button', { hasText: 'Save sub-lot' }).click(); await page.waitForTimeout(500)
  }
  await addLot(2, 'normal'); await snap('02-added-normal')
  await addLot(5, 'coarse', 'edges coarse'); await snap('03-added-coarse')
  await card.locator('div', { hasText: /^#1 ·/ }).locator('button', { hasText: 'edit' }).first().click(); await page.waitForTimeout(200)
  const ed = card.locator('div.border-blue-200')
  await ed.locator('input[type=number]').fill('3')
  await ed.locator('button', { hasText: 'Save sub-lot' }).click(); await page.waitForTimeout(500); await snap('04-edited-1-to-3')
  await card.locator('button', { hasText: '+ Add sub-lot' }).click(); await page.waitForTimeout(200)
  const ed2 = card.locator('div.border-blue-200')
  await ed2.locator('input[type=number]').fill('0')
  log('PROBE drumCount=0 -> Save disabled?', await ed2.locator('button', { hasText: 'Save sub-lot' }).isDisabled())
  await ed2.locator('button', { hasText: 'Cancel' }).click(); await page.waitForTimeout(200)
  await card.locator('div', { hasText: /^#2 ·/ }).locator('button', { hasText: 'delete' }).first().click()
  await page.waitForTimeout(600); await snap('05-deleted-2')
  await card.locator('button', { hasText: 'Complete Sieve Run' }).click()
  await page.waitForTimeout(1500); await snap('06-completed')
})

const reopen = withPage(async (page, errs, email, title) => {
  await signIn(page, email)
  const snap = snapper(page, 'reopen')
  await snap('01-before')
  const row = page.locator('div', { hasText: title }).filter({ has: page.locator('button', { hasText: 'Reopen' }) }).last()
  await row.locator('button', { hasText: 'Reopen' }).click(); await page.waitForTimeout(1500)
  await snap('02-after-reopen') // successor should re-lock (vanish); task back to in_progress
  const card = page.locator('div.border-l-4', { hasText: title }).first()
  await card.locator('text=' + title).first().click(); await page.waitForTimeout(800)
  await snap('03-prefill') // reopened form prefilled from prior completionData
})

const config = withPage(async (page, errs, email) => {
  await signIn(page, email)
  await page.goto(APP + '/config', { waitUntil: 'networkidle' })
  const snap = snapper(page, 'config')
  await snap('01-load')
  log('has "edit lot size"?', await page.locator('button', { hasText: 'edit lot size' }).count())
  log('has "edit PSD ranges"?', await page.locator('button', { hasText: 'edit PSD ranges' }).count())
  await page.locator('button', { hasText: 'edit PSD ranges' }).click(); await page.waitForTimeout(300)
  await page.locator('div.text-xs', { hasText: '425 µm' }).first().locator('input[type=number]').nth(1).fill('0.2')
  await snap('02-edited-range')
  await page.locator('button', { hasText: 'Save ranges' }).click(); await page.waitForTimeout(1000)
  await page.locator('button', { hasText: 'history' }).first().click(); await page.waitForTimeout(800)
  await snap('03-history')
})

const lotsizeAndRestore = withPage(async (page, errs, email) => {
  await signIn(page, email)
  await page.goto(APP + '/config', { waitUntil: 'networkidle' })
  await page.locator('button', { hasText: 'edit lot size' }).click(); await page.waitForTimeout(300)
  await page.locator('input[type=number]').last().fill('3')
  await page.getByRole('button', { name: 'Save', exact: true }).click(); await page.waitForTimeout(800)
  await page.locator('button', { hasText: 'edit lot size' }).click(); await page.waitForTimeout(300)
  await page.locator('input[type=number]').last().fill('2')
  await page.getByRole('button', { name: 'Save', exact: true }).click(); await page.waitForTimeout(800)
  await page.locator('button', { hasText: 'edit PSD ranges' }).click(); await page.waitForTimeout(300)
  await page.locator('div.text-xs', { hasText: '425 µm' }).first().locator('input[type=number]').nth(1).fill('0.1')
  await page.locator('button', { hasText: 'Save ranges' }).click(); await page.waitForTimeout(800)
  await page.locator('button', { hasText: 'history' }).first().click(); await page.waitForTimeout(800)
  await page.screenshot({ path: `${SHOT}/config-final-history.png`, fullPage: true })
  log('final history ::', (await visible(page)).slice(0, 600))
})

// READ-ONLY: shows held jobs and opens (then cancels) the close/purge confirm gates.
// It intentionally never clicks "Confirm close" / "Yes, proceed" — those mass-delete live data.
const admin = withPage(async (page, errs, email) => {
  await signIn(page, email)
  await page.goto(APP + '/admin', { waitUntil: 'networkidle' }); await page.waitForTimeout(800)
  const snap = snapper(page, 'admin')
  await snap('01-held-and-stats')
  if (await page.locator('button', { hasText: 'Close held job' }).count()) {
    await page.locator('button', { hasText: 'Close held job' }).first().click(); await page.waitForTimeout(300)
    await page.locator('input[placeholder="reason (required)"]').fill('verify (read-only)')
    await snap('02-close-reason-open')
    await page.locator('div', { hasText: /Close held job|Confirm close/ }).locator('button', { hasText: 'Cancel' }).first().click(); await page.waitForTimeout(300)
  }
  await page.locator('button', { hasText: 'Purge test data' }).first().click(); await page.waitForTimeout(300)
  await snap('03-purge-confirm-open')
  await page.locator('button', { hasText: 'Cancel' }).first().click(); await page.waitForTimeout(300)
  log('NOTE: did NOT execute Confirm close / Yes, proceed (destructive — left to user).')
})

const [cmd, ...args] = process.argv.slice(2)
const fns = { complete, sieverun, reopen, config, lotsizeAndRestore, admin }
if (!fns[cmd]) { console.error('unknown command:', cmd, '\navailable:', Object.keys(fns).join(', ')); process.exit(1) }
fns[cmd](...args).catch(e => { console.error('FAIL:', e.message); process.exit(1) })
