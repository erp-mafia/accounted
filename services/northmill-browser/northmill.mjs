import { createHash } from 'node:crypto'
import { Refusal, allowedBankUrl, validCsv } from './policy.mjs'
import { openSite, readDownload, SitePage, optionChecks } from './site.mjs'

export const LOGIN_URL = 'https://www.northmill.com/se/foretag/app/portal/login'
/** The start page after login: every account's card. */
const START_URL = 'https://www.northmill.com/se/foretag/app/portal/feed'
const ACCOUNTS_URL = 'https://www.northmill.com/se/foretag/app/portal/transactional/accounts'
const COMPANY_PREFIX = 'LoginCompanyPortalSelectCompanyView_'
const QR_ID = 'PortalLoginView_ScanStepQrCodeQrCodeImage'
const READ_LABEL = /^(?:[A-Za-zÅÄÖåäö]*konto(?:\s[\s\S]{0,140})?|Konton|Kontoöversikt|Transaktioner|Visa alla transaktioner|Visa transaktioner|Visa alla & exportera|Kontoutdrag)$/i
/** An account card on the dashboard: "Företagskonto …", "Sparkonto …" (not the menu's Konton/Kontoutdrag). */
const ACCOUNT_CARD = /^([A-Za-zÅÄÖåäö]*konto)(?:\s|$)/i

/** The account cards among the discovered actions, once each, with the account type and any number shown. */
export function accountCards(actions) {
  const seen = new Set()
  const cards = []
  for (const [id, { label }] of actions) {
    const type = ACCOUNT_CARD.exec(label)?.[1]
    if (!type || seen.has(label)) continue
    seen.add(label)
    const number = /(\d{4})[-\s]?(\d{5,10})\b/.exec(label)
    cards.push({ id, label: label.slice(0, 120), type, ...(number ? { clearing: number[1], number: number[2] } : {}) })
  }
  return cards
}

/**
 * The card to open for the chosen account. A savings account opens the savings card (none: no
 * card). Any other account never opens a savings card: the card whose own number is the chosen
 * one, else the business account, else the first other card. Numbers compare whole, never as a
 * substring of a label's digits (a savings card's rate and balance are digits too).
 */
export function chooseAccountCard(cards, { accountNumber = null, accountType = null } = {}) {
  const savings = c => /^Sparkonto$/i.test(c.type)
  if (accountType === 'savings') return cards.find(savings) ?? null
  const others = cards.filter(c => !savings(c))
  const named = accountNumber
    ? others.find(c => c.number && (c.number === accountNumber || `${c.clearing ?? ''}${c.number}` === accountNumber))
    : null
  return named ?? others.find(c => /^Företagskonto$/i.test(c.type)) ?? others[0] ?? null
}

/** The statement's own account from its "Kontonummer" line: clearing and number, digits only. */
export function statementAccount(file) {
  const line = file.toString('utf8').replace(/^\uFEFF/, '').split(/\r?\n/).slice(0, 10).find(l => /^"?Kontonummer/i.test(l))
  const value = line?.split(',').slice(1).join('').replace(/"/g, '').trim() ?? ''
  const match = /^(\d{4,5})\D+(\d{5,12})$/.exec(value)
  if (match) return { clearing: match[1], number: match[2] }
  const digits = value.replace(/\D/g, '')
  return /^\d{6,25}$/.test(digits) ? { clearing: null, number: digits } : null
}

/**
 * A control discover() may offer: a link only to an approved read URL (its label never vouches for
 * where it goes: a "Transaktioner" anchor may point at pay-and-transfer); a control without a link
 * by its read-only label.
 */
export function readOnlyControl({ href, label, pageUrl }) {
  if (href) return readOnlyLink(new URL(href, pageUrl).href)
  return READ_LABEL.test(label)
}

export function readOnlyLink(raw) {
  if (!allowedBankUrl(raw)) return false
  const url = new URL(raw)
  return /^\/se\/foretag\/app\/portal\/(?:feed|transactional\/accounts|transactional\/account-dashboard|transactional\/account\/transactions)\/?$/.test(url.pathname)
}

/**
 * Whether the statement is the chosen account's: its "Kontonummer" line ends with the number.
 * No chosen number: any account of the company.
 */
export function statementIsAccount(file, accountNumber) {
  if (!accountNumber) return true
  const line = file.toString('utf8').replace(/^\uFEFF/, '').split(/\r?\n/).slice(0, 10).find(l => /^"?Kontonummer/i.test(l))
  if (!line) return false
  return line.split(',').slice(1).join('').replace(/\D/g, '').endsWith(accountNumber)
}

/** The account balance on the statement's "Saldo" line (Saldo,"6345,55",SEK), or null. */
export function statementBalance(file) {
  const line = file.toString('utf8').replace(/^\uFEFF/, '').split(/\r?\n/).slice(0, 10).find(l => /^"?Saldo"?,/i.test(l))
  const match = /^"?Saldo"?,"?(-?[\d\s\u00a0.]*\d(?:,\d{1,2})?)"?/i.exec(line ?? '')
  if (!match) return null
  const value = Number(match[1].replace(/[\s\u00a0.]/g, '').replace(',', '.'))
  return Number.isFinite(value) ? value : null
}

const SAVINGS_PATH = /\/portal\/savings\/?$/

const MONTHS = { jan: 1, feb: 2, mar: 3, mars: 3, apr: 4, maj: 5, jun: 6, juni: 6, jul: 7, juli: 7, aug: 8, sep: 9, sept: 9, okt: 10, nov: 11, dec: 12 }

/** "03 dec. 2026" → "2026-12-03", or null. */
export function swedishDate(text) {
  const m = /(\d{1,2})\s+([a-zåäö]+)\.?\s+(\d{4})/i.exec(String(text || ''))
  const month = m && MONTHS[m[2].toLowerCase()]
  if (!month) return null
  return `${m[3]}-${String(month).padStart(2, '0')}-${m[1].padStart(2, '0')}`
}

/**
 * Savings rows from the page's items (newest first). Each item shows its amount and the balance
 * after it; the sign comes from the balance chain where the older row is known (balance minus the
 * older balance), else from the text (a minus, or a withdrawal "uttag").
 */
export function savingsRowsFrom(items) {
  const parsed = items.map(item => ({
    date: swedishDate(item.date), description: item.description || 'Sparkonto',
    amount: swedishAmount(item.amount), balance: swedishAmount(item.balance),
  }))
  if (parsed.some(r => !r.date || r.amount === null || r.balance === null)) return []
  return parsed.map((row, i) => {
    const older = parsed[i + 1]
    let amount = row.amount
    if (older) {
      const step = Math.round((row.balance - older.balance) * 100) / 100
      if (Math.abs(Math.abs(step) - Math.abs(amount)) < 0.005) amount = step
    } else if (amount > 0 && /uttag/i.test(row.description)) amount = -amount
    return { ...row, amount }
  })
}

/** "6 345,55 kr" / "-1 234,50 kr" → number, or null. */
export function swedishAmount(text) {
  const match = /(-|−)?\s*(\d[\d\s\u00a0]*(?:,\d{1,2})?)\s*kr/i.exec(String(text || ''))
  if (!match) return null
  const value = Number(match[2].replace(/[\s\u00a0]/g, '').replace(',', '.'))
  return Number.isFinite(value) ? (match[1] ? -value : value) : null
}

/** Bankgiro and OCR from the Kontoinformation sheet's text ("Bankgiro nummer\n463-9399\nOCR\n4021…"). */
export function savingsDetails(text) {
  const bankgiro = /Bankgiro\s*nummer\s*\n?\s*(\d{3,4}-\d{4})/i.exec(text)?.[1]
  const ocr = /\bOCR\s*\n?\s*(\d{4,25})\b/.exec(text)?.[1]
  return bankgiro && ocr ? { bankgiro, ocr } : null
}

/** A savings account's statement in Northmill's CSV shape: the OCR as Kontonummer, its balance, its rows. */
export function savingsStatement({ ocr, balance, organizationNumber, rows }) {
  const amount = n => `"${n.toFixed(2).replace('.', ',')}"`
  const lines = [
    `Kontonummer,${ocr}`, `Saldo,${amount(balance)},SEK`, 'Kontohavare,', `Org. Nr,${organizationNumber}`, 'Period,', '',
    'Bokföringsdag,Beskrivning,Belopp,Saldo,Valuta',
    ...rows.map(r => `${r.date},"${String(r.description).replace(/"/g, "'")}",${amount(r.amount)},${amount(r.balance)},SEK`),
  ]
  return Buffer.from(lines.join('\n') + '\n', 'utf8')
}

export class NorthmillAdapter {
  constructor(chromium) { this.chromium = chromium }
  open(organizationNumber, options = {}) {
    return openSite(this.chromium, {
      name: 'Northmill', allowedUrl: allowedBankUrl, startUrl: LOGIN_URL, locale: 'en-US',
      steps: async (page, stage) => {
        stage('cookies')
        await page.getByRole('button', { name: 'Deny All Cookies', exact: true }).click({ timeout: 6000 }).catch(() => { /* An existing necessary-cookie choice has no consent dialog. */ })
        stage('login')
        await page.getByText('Mobilt BankID', { exact: true }).click({ timeout: 15_000 })
        stage('qr')
        await page.getByTestId(QR_ID).waitFor({ state: 'visible', timeout: 15_000 })
      },
      makePage: (browser, page) => new BankPage(browser, page, organizationNumber, options.accountNumber, options.discover === true, options.accountType),
    })
  }
}

/** Only published read navigation controls are exposed, never coordinates or scripts. */
export class BankPage extends SitePage {
  constructor(browser, page, organizationNumber, accountNumber, discoverMode = false, accountType = null) {
    super(browser, page, allowedBankUrl)
    this.organizationNumber = organizationNumber
    // 'savings': Northmill's Sparkonto, which has no CSV export (see exportSavings).
    this.accountType = accountType
    this.savings = null
    // Adding an account: list the accounts after login and export only the one the person picks.
    this.discoverMode = discoverMode
    this.choices = []
    // Dev only: the portal's own JSON answers while adding an account, to learn where an account
    // without export (Sparkonto) keeps its number and rows.
    this.apiLog = []
    if (discoverMode && process.env.BANK_FETCH_DEBUG_DIR) {
      page.on('response', async response => {
        try {
          const request = response.request()
          if (!['xhr', 'fetch'].includes(request.resourceType()) || this.apiLog.length >= 80) return
          if (!/json/i.test(response.headers()['content-type'] || '')) return
          // Never keep login material: the identity/token and BankID answers, nor third-party trackers.
          const url = new URL(response.url())
          if (/\/(?:identity|connect|bank-id)\//i.test(url.pathname) || !/northmill\.(?:tech|com)$/.test(url.hostname)) return
          const body = await response.text()
          if (body.length > 300_000) return
          const redact = o => Array.isArray(o) ? o.map(redact) : o && typeof o === 'object'
            ? Object.fromEntries(Object.entries(o).map(([k, v]) => [k, /token|secret|password|qrcode/i.test(k) ? '<redacted>' : redact(v)])) : o
          this.apiLog.push({ method: request.method(), host: url.hostname, path: url.pathname, status: response.status(), body: redact(JSON.parse(body)) })
        } catch { /* Redirects and aborted requests have no body. */ }
      })
    }
    // With several accounts at Northmill: the one to export (digits, without clearing).
    this.accountNumber = /^\d{4,25}$/.test(accountNumber || '') ? accountNumber : null
  }
  /** Export another account in the same login: the next autoExport starts over from the start page. */
  retarget({ accountNumber, accountType = null }) {
    this.accountNumber = /^\d{4,25}$/.test(accountNumber || '') ? accountNumber : null
    this.accountType = accountType
    this.savings = null; this.balance = null; this.lastStep = null; this.actions.clear()
  }
  async toStart() {
    await this.page.goto(START_URL, { waitUntil: 'domcontentloaded', timeout: 25_000 })
    await this.page.locator('[data-testid^="CompanyPortalFeedView_"]').first().waitFor({ state: 'visible', timeout: 15_000 })
      .catch(() => { /* Logged out, or another start page: autoExport says which. */ })
  }
  async discover() {
    if (!allowedBankUrl(this.page.url())) throw new Refusal('BANK_ORIGIN_CHANGED', 502)
    this.actions.clear()
    const candidates = this.page.locator('a[href],button,[role="button"],[data-testid^="LoginCompanyPortalSelectCompanyView_Company"]')
    const count = await candidates.count()
    for (let index = 0; index < Math.min(count, 200); index++) {
      const locator = candidates.nth(index)
      if (!await locator.isVisible() || !await locator.isEnabled()) continue
      const label = (await locator.innerText()).trim().replace(/\s+/g, ' ')
      const href = await locator.getAttribute('href')
      const testId = await locator.getAttribute('data-testid') || ''
      const isCompany = /^LoginCompanyPortalSelectCompanyView_Company\d+ListItem$/.test(testId)
      const companyMatches = isCompany && label.replace(/\D/g, '').includes(this.organizationNumber)
      const companyContinue = testId === `${COMPANY_PREFIX}ShowModalButton`
      if (!(companyMatches || companyContinue || readOnlyControl({ href, label, pageUrl: this.page.url() }))) continue
      const id = createHash('sha256').update(`${index}:${testId}:${href}:${label}`).digest('hex').slice(0, 24)
      this.actions.set(id, { locator, label: label.slice(0, 180), match: { label, href, testId } })
    }
    return [...this.actions].map(([id, { label }]) => ({ id, label }))
  }
  /**
   * Clicks the element that passed discover()'s checks. The locator alone re-resolves by index at
   * click time, so a re-render in between could hand the click to a control never checked (Betala).
   * Bound to one element, re-checked, and refused when it changed or left the page.
   */
  async clickApproved(action) {
    const handle = await action.locator.elementHandle({ timeout: 2000 }).catch(() => null)
    if (!handle) throw new Refusal('BANK_LAYOUT_CHANGED', 409)
    try {
      const now = await handle.evaluate(el => ({ label: (el.innerText || '').trim().replace(/\s+/g, ' '),
        href: el.getAttribute('href'), testId: el.getAttribute('data-testid') || '' }))
      const { label, href, testId } = action.match
      if (now.label !== label || now.href !== href || now.testId !== testId) throw new Refusal('BANK_LAYOUT_CHANGED', 409)
      try { await handle.click({ timeout: 4000 }) } catch (error) {
        if (!await handle.evaluate(el => el.isConnected).catch(() => false)) throw new Refusal('BANK_LAYOUT_CHANGED', 409)
        throw error
      }
    } finally { await handle.dispose().catch(() => {}) }
  }
  async status() {
    const actions = await this.discover()
    const qr = await this.page.getByTestId(QR_ID).isVisible()
    const canExport = /\/portal\/transactional\/account\/transactions\/?$/.test(new URL(this.page.url()).pathname) &&
      await this.page.getByText('Exportera', { exact: true }).isVisible().catch(() => false)
    return { state: qr || /\/portal\/login\/?$/.test(new URL(this.page.url()).pathname) ? 'login' : 'accounts', actions, canExport }
  }
  qr() { return this.page.getByTestId(QR_ID) }
  async action(input) {
    if (input.type === 'choose' && typeof input.id === 'string' && Object.keys(input).length === 2) return this.chooseAccount(input.id)
    if (input.type === 'navigate' && typeof input.id === 'string' && Object.keys(input).length === 2) {
      await this.discover()
      const action = this.actions.get(input.id)
      if (!action) throw new Refusal('BANK_LAYOUT_CHANGED', 409)
      await this.clickApproved(action)
      return null
    }
    if (input.type !== 'export' || Object.keys(input).length !== 1) throw new Refusal('INVALID_ACTION')
    if (!(await this.status()).canExport) throw new Refusal('BANK_LAYOUT_CHANGED', 409)
    await this.page.getByText('Exportera', { exact: true }).click()
    const csv = this.page.getByText('CSV/Excel', { exact: true })
    await csv.waitFor({ state: 'visible' })
    const downloadPromise = this.page.waitForEvent('download', { timeout: 20_000 })
    const [, download] = await Promise.all([csv.click(), downloadPromise])
    const file = await readDownload(download)
    if (!validCsv(file)) throw new Refusal('INVALID_BANK_FILE', 422)
    const org = file.toString('utf8').split(/\r?\n/).slice(0, 10).find(line => /^"?Org\.?\s*Nr/i.test(line))
    if (!org || org.split(',').slice(1).join('').replace(/\D/g, '') !== this.organizationNumber) {
      throw new Refusal('COMPANY_MISMATCH', 409)
    }
    if (!statementIsAccount(file, this.accountNumber)) throw new Refusal('ACCOUNT_MISMATCH', 409)
    // The balance Northmill states for the account: stored on it by the app (Konton, the source picker).
    this.balance = statementBalance(file)
    return file
  }
  /**
   * The next read-only step towards the transaction list, in the order Northmill shows them: the
   * continue button once a company is chosen, the company with this organisation number, "Visa alla & exportera" on the
   * account dashboard, the Företagskonto card, Transaktioner. Null when none is on the page.
   */
  async nextStep() {
    // The company list and its button (ShowModalButton) come in either order: a chosen company
    // enables the button, or the button opens the list. Never the same one twice in a row.
    const proceed = this.page.getByTestId(`${COMPANY_PREFIX}ShowModalButton`)
    const proceedReady = await proceed.isVisible().catch(() => false) && await proceed.isEnabled().catch(() => false)
    let company = null
    const companies = this.page.locator('[data-testid^="LoginCompanyPortalSelectCompanyView_Company"][data-testid$="ListItem"]')
    for (let i = 0; i < Math.min(await companies.count(), 20); i++) {
      const item = companies.nth(i)
      if (!await item.isVisible().catch(() => false)) continue
      if ((await item.innerText()).replace(/\D/g, '').includes(this.organizationNumber)) { company = item; break }
    }
    if (proceedReady && this.lastStep !== 'proceed') { this.lastStep = 'proceed'; return proceed }
    if (company && this.lastStep !== 'company') { this.lastStep = 'company'; return company }
    this.lastStep = null
    // As in discover(), a label never vouches for where a link goes: a link to anything but an
    // approved read URL is passed over.
    for (const label of [/^Visa alla & exportera$/i, /^Visa alla transaktioner$/i, /^Transaktioner$/i]) {
      const controls = this.page.locator('a[href],button,[role="button"]').filter({ hasText: label })
      for (let i = 0; i < Math.min(await controls.count(), 10); i++) {
        const control = controls.nth(i)
        if (!await control.isVisible().catch(() => false)) continue
        if (!await this.readOnlyTarget(control)) continue
        return control
      }
    }
    await this.discover()
    const card = chooseAccountCard(accountCards(this.actions), { accountNumber: this.accountNumber, accountType: this.accountType })
    return card ? this.actions.get(card.id)?.locator ?? null : null
  }

  /** The company choice steps only (never into an account): proceed or the company row. */
  async companyStep() {
    const proceed = this.page.getByTestId(`${COMPANY_PREFIX}ShowModalButton`)
    if (await proceed.isVisible().catch(() => false) && await proceed.isEnabled().catch(() => false) && this.lastStep !== 'proceed') { this.lastStep = 'proceed'; return proceed }
    const companies = this.page.locator('[data-testid^="LoginCompanyPortalSelectCompanyView_Company"][data-testid$="ListItem"]')
    for (let i = 0; i < Math.min(await companies.count(), 20); i++) {
      const item = companies.nth(i)
      if (!await item.isVisible().catch(() => false)) continue
      if ((await item.innerText()).replace(/\D/g, '').includes(this.organizationNumber) && this.lastStep !== 'company') { this.lastStep = 'company'; return item }
    }
    this.lastStep = null
    return null
  }

  /**
   * Adding an account: once logged in, choose the company and read the account cards on the
   * dashboard (the accounts page when the start page shows none). Null while still at login.
   */
  async listAccounts() {
    let triedAccountsPage = false
    for (let step = 0; step < 10; step++) {
      const { state } = await this.status()
      if (state !== 'accounts') return null
      const cards = accountCards(this.actions)
      if (cards.length > 0) { this.choices = cards; return cards }
      const next = await this.companyStep()
      if (next) {
        await next.click({ timeout: 8000 })
      } else if (step >= 3 && !triedAccountsPage) {
        triedAccountsPage = true
        await this.page.goto(ACCOUNTS_URL, { waitUntil: 'domcontentloaded', timeout: 20_000 }).catch(() => {})
      }
      await this.page.waitForLoadState('domcontentloaded').catch(() => {})
      await this.page.waitForTimeout(1500)
    }
    throw new Refusal('NO_ACCOUNTS', 409)
  }

  /** The picked card (matched again by its label, the page may have re-rendered), then on to the export. */
  async chooseAccount(id) {
    const choice = this.choices.find(c => c.id === id)
    if (!choice) throw new Refusal('BANK_LAYOUT_CHANGED', 409)
    await this.discover()
    const card = accountCards(this.actions).find(c => c.label === choice.label)
    if (!card) throw new Refusal('BANK_LAYOUT_CHANGED', 409)
    if (choice.number) this.accountNumber = choice.number
    if (/^Sparkonto$/i.test(choice.type)) this.accountType = 'savings'
    await this.openCard(this.actions.get(card.id).locator)
    await this.page.waitForLoadState('domcontentloaded').catch(() => {})
    await this.page.waitForTimeout(1500)
    const file = await this.autoExport().catch(async error => {
      console.warn('Northmill chosen account export failed', { code: error?.code || error?.name, path: new URL(this.page.url()).pathname })
      // The account page may still be loading: let it settle so the dump shows the real page.
      await this.page.waitForLoadState('networkidle', { timeout: 10_000 }).catch(() => {})
      await this.page.getByText('Transaktioner', { exact: true }).first().waitFor({ state: 'visible', timeout: 10_000 }).catch(() => {})
      await this.debugDump('choose-failed')
      // Dev only: the account page's "Mer" menu items are read-only views; open each, dump, close.
      if (process.env.BANK_FETCH_DEBUG_DIR) {
        const more = this.page.getByTestId('TopAppHeader_Button')
        for (const item of ['account-details', 'documents']) {
          const entry = this.page.getByTestId(`CompanyPortalSavingsView_SavingsActionMenuItem${item}`)
          await more.click({ timeout: 5000 }).catch(() => {})
          if (!await entry.waitFor({ state: 'visible', timeout: 8000 }).then(() => true, () => false)) { await this.debugDump(`more-${item}-missing`); break }
          await entry.click({ timeout: 5000 }).catch(() => {})
          await this.page.waitForLoadState('networkidle', { timeout: 10_000 }).catch(() => {})
          await this.page.waitForTimeout(2500)
          await this.debugDump(`more-${item}`)
          // Close what it opened without leaving the account page (never history back).
          await this.page.keyboard.press('Escape').catch(() => {})
          await this.page.locator('[data-testid$="CloseButton"]:visible').first().click({ timeout: 2000 }).catch(() => {})
          await this.page.waitForTimeout(1200)
          if (!/\/savings\/?$/.test(new URL(this.page.url()).pathname)) break
        }
      }
      throw error
    })
    if (!file) throw new Refusal('BANK_LAYOUT_CHANGED', 409)
    return file
  }

  /**
   * Dev only (BANK_FETCH_DEBUG_DIR): every visible control on the page (text, role, path of its
   * link, test id) and a full screenshot, to teach the worker a page it does not know yet.
   */
  async debugDump(reason) {
    const dir = process.env.BANK_FETCH_DEBUG_DIR
    if (!dir) return
    try {
      const { writeFile } = await import('node:fs/promises')
      const { join } = await import('node:path')
      const stamp = new Date().toISOString().replace(/[:.]/g, '-')
      const controls = await this.page.locator('a,button,[role="button"],[role="tab"],[role="link"],[data-testid]').evaluateAll(els => els.slice(0, 300).map(el => {
        const r = el.getBoundingClientRect()
        const href = el.getAttribute('href')
        return {
          tag: el.tagName, role: el.getAttribute('role'), testid: el.getAttribute('data-testid'),
          text: (el.innerText || el.getAttribute('aria-label') || '').trim().replace(/\s+/g, ' ').slice(0, 120),
          path: href ? (() => { try { return new URL(href, location.href).pathname } catch { return href } })() : null,
          visible: r.width > 0 && r.height > 0, x: Math.round(r.x), y: Math.round(r.y),
        }
      }).filter(c => c.visible && (c.text || c.testid)))
      const base = join(dir, `northmill-${reason}-${stamp}`)
      await writeFile(`${base}.json`, JSON.stringify({ path: new URL(this.page.url()).pathname, controls, api: this.apiLog }, null, 1), { mode: 0o600 })
      const png = await this.page.screenshot({ type: 'png', fullPage: true, timeout: 5000 }).catch(() => null)
      if (png) await writeFile(`${base}.png`, png, { mode: 0o600 })
      console.log('Northmill debug dump written', { reason, controls: controls.length })
    } catch (error) { console.warn('Northmill debug dump failed', { name: error?.name }) }
  }

  /** False for a link to anything but an approved read URL; a control without a link passes. */
  async readOnlyTarget(locator) {
    const href = await locator.getAttribute('href').catch(() => null)
    return !href || readOnlyLink(new URL(href, this.page.url()).href)
  }

  /**
   * Open an account card. The dashboard shows its cards in a carousel: a card on a later slide is
   * off-screen or covered, so a plain click can fail. Then its own read-only link, then the card's
   * click handler directly (still the same read-only navigation the card does).
   */
  async openCard(locator) {
    // Checked again right before any click, the fallbacks included: the element may have changed.
    if (!await this.readOnlyTarget(locator)) throw new Refusal('BANK_LAYOUT_CHANGED', 409)
    try { await locator.click({ timeout: 4000 }); return } catch (error) {
      console.log('Northmill card click fell back', { reason: error?.name })
    }
    const href = await locator.getAttribute('href').catch(() => null)
    if (href && readOnlyLink(new URL(href, this.page.url()).href)) {
      await this.page.goto(new URL(href, this.page.url()).href, { waitUntil: 'domcontentloaded', timeout: 20_000 })
      return
    }
    await locator.dispatchEvent('click')
  }

  /**
   * Northmill's Sparkonto has no export: read its balance from the page, its Bankgiro and OCR from
   * "Mer" → Kontoinformation (a read-only sheet), and its rows from the page. The result is a
   * statement in Northmill's own CSV shape (Kontonummer = the OCR) so the import reads it like the
   * business account's. Without rows ("Du har inga transaktioner") it carries the balance only.
   */
  async exportSavings() {
    const page = this.page
    await page.waitForLoadState('networkidle', { timeout: 10_000 }).catch(() => {})
    await page.getByTestId('CompanyPortalSavingsView_TitleBarHeaderTitle').waitFor({ state: 'visible', timeout: 15_000 })
    const balanceText = await page.getByTestId('CompanyPortalSavingsView_ScreenHeaderTitle').innerText({ timeout: 5000 })
    const balance = swedishAmount(balanceText)
    if (balance === null) throw new Refusal('BANK_LAYOUT_CHANGED', 409)

    await page.getByTestId('TopAppHeader_Button').click({ timeout: 5000 })
    const details = page.getByTestId('CompanyPortalSavingsView_SavingsActionMenuItemaccount-details')
    await details.waitFor({ state: 'visible', timeout: 8000 })
    await details.click({ timeout: 5000 })
    const sheet = page.getByText('Kontoinformation', { exact: true }).last()
    await sheet.waitFor({ state: 'visible', timeout: 10_000 })
    await page.getByText(/^OCR$/).first().waitFor({ state: 'visible', timeout: 10_000 })
    const info = savingsDetails(await page.locator('body').innerText())
    await page.keyboard.press('Escape').catch(() => {})
    await page.locator('[data-testid$="CloseButton"]:visible').first().click({ timeout: 2000 }).catch(() => {})
    if (!info) throw new Refusal('BANK_LAYOUT_CHANGED', 409)
    if (this.accountNumber && info.ocr !== this.accountNumber) throw new Refusal('ACCOUNT_MISMATCH', 409)

    const empty = await page.getByText('Du har inga transaktioner', { exact: false }).first().isVisible().catch(() => false)
    const rows = empty ? [] : await this.savingsRows()
    if (!empty && rows.length === 0) {
      // Rows are shown but none could be read: keep the page (dev) and say so.
      await this.debugDump('savings-rows')
      throw new Refusal('SAVINGS_ROWS_UNSUPPORTED', 409)
    }
    this.savings = info
    this.balance = balance
    this.accountNumber = info.ocr
    return savingsStatement({ ...info, balance, organizationNumber: this.organizationNumber, rows })
  }

  /**
   * The savings account's rows: "Visa alla" (read-only) when offered, scrolled to the end, then
   * every transaction item's description, date, amount and the balance after it.
   */
  async savingsRows() {
    const page = this.page
    const showAll = page.getByTestId('CompanyPortalSavingsView_ShowAllButton')
    if (await showAll.isVisible().catch(() => false)) {
      await showAll.click({ timeout: 5000 }).catch(() => {})
      await page.waitForLoadState('networkidle', { timeout: 10_000 }).catch(() => {})
      await page.waitForTimeout(1500)
    }
    // Longer lists may load as they scroll: scroll until the count stops growing.
    let count = -1
    for (let i = 0; i < 20; i++) {
      const now = await page.locator('[data-testid*="TransactionsItem"][data-testid$="LeadingTitle"]').count()
      if (now === count) break
      count = now
      await page.mouse.wheel(0, 4000)
      await page.waitForTimeout(700)
    }
    const items = await page.locator('[data-testid*="TransactionsItem"][data-testid$="LeadingTitle"]').evaluateAll(titles => titles.map(title => {
      const base = title.getAttribute('data-testid').replace(/LeadingTitle$/, '')
      const text = suffix => (document.querySelector(`[data-testid="${base}${suffix}"]`)?.innerText || '').trim()
      return { base, description: text('LeadingTitle'), date: text('LeadingDescription'), amount: text('TrailingTitle'), balance: text('TrailingDescription') }
    }))
    const rows = savingsRowsFrom(items)
    if (items.length > 0 && rows.length !== items.length) {
      console.warn('Northmill savings rows not all read', { items: items.length, read: rows.length })
      await this.debugDump('savings-rows')
      throw new Refusal('SAVINGS_ROWS_UNSUPPORTED', 409)
    }
    return rows
  }

  /**
   * Straight to the CSV once logged in: walk the read-only steps (at most eight), then export.
   * Null while still at the login step; a step it does not recognise leaves the manual buttons.
   */
  async autoExport() {
    for (let step = 0; step < 8; step++) {
      const { state, canExport } = await this.status()
      if (state !== 'accounts') return null
      if (canExport) return this.action({ type: 'export' })
      if (SAVINGS_PATH.test(new URL(this.page.url()).pathname)) return this.exportSavings()
      let next = await this.nextStep()
      if (!next) {
        // The list or the dashboard may still be loading right after BankID; open what it shows then.
        await this.page.waitForTimeout(1500)
        next = await this.nextStep()
        if (!next) throw new Refusal('BANK_LAYOUT_CHANGED', 409)
      }
      await this.openCard(next)
      await this.page.waitForLoadState('domcontentloaded').catch(() => {})
      await this.page.waitForTimeout(1500)
    }
    throw new Refusal('BANK_LAYOUT_CHANGED', 409)
  }

  /** BankID on this device sits behind the QR step's close button (Stäng). */
  async revealSameDeviceChoice() {
    const choice = this.sameDeviceChoice()
    if (await choice.isVisible().catch(() => false)) return
    await this.page.getByTestId('PortalLoginView_ScanStepCloseButton').click({ timeout: 5000 }).catch(() => {})
    await choice.waitFor({ state: 'visible', timeout: 8000 })
  }
  sameDeviceChoice() { return this.page.getByTestId('PortalLoginView_LoginButtonsBankIdThisDevice') }
  /** The account a fetched statement is for (its Kontonummer line). */
  statementAccount(file) {
    // A savings account: its OCR (as Kontonummer) and Bankgiro, marked as savings.
    if (this.savings) return { clearing: null, number: this.savings.ocr, bankgiro: this.savings.bankgiro, kind: 'savings' }
    return statementAccount(file)
  }
}

/** Northmill företag: BankID, the company's accounts, CSV statements (Kontonummer, Saldo per row). */
export const connector = {
  id: 'northmill',
  Adapter: NorthmillAdapter,
  fileType: 'csv',
  parseOptions(body) {
    const options = {}
    if (body.discover !== undefined) {
      if (body.discover !== true || body.accountNumber !== undefined) throw new Refusal('INVALID_ACTION')
      options.discover = true
    }
    if (body.accountNumber !== undefined) {
      // A savings account is known by its OCR number (up to 25 digits), not a bank account number.
      if (body.accountType === 'savings') {
        if (typeof body.accountNumber !== 'string' || !/^\d{4,25}$/.test(body.accountNumber)) throw new Refusal('ACCOUNT_NUMBER_REQUIRED')
        options.accountNumber = body.accountNumber
      } else options.accountNumber = optionChecks.accountNumber(body.accountNumber)
    }
    if (body.accountType !== undefined) {
      if (body.accountType !== 'savings') throw new Refusal('INVALID_ACTION')
      options.accountType = 'savings'
    }
    return options
  },
}
