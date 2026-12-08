import { createHash } from 'node:crypto'
import { Refusal, allowedBankUrl, validCsv } from './policy.mjs'
import { openSite, readDownload, SitePage } from './site.mjs'

export const LOGIN_URL = 'https://www.northmill.com/se/foretag/app/portal/login'
const COMPANY_PREFIX = 'LoginCompanyPortalSelectCompanyView_'
const QR_ID = 'PortalLoginView_ScanStepQrCodeQrCodeImage'
const READ_LABEL = /^(?:Företagskonto(?:\s[\s\S]{0,140})?|Konton|Kontoöversikt|Transaktioner|Visa alla transaktioner|Visa transaktioner|Visa alla & exportera|Kontoutdrag)$/i
/** The business account's card on the dashboard ("Företagskonto …"). */
const BUSINESS_CARD = /^Företagskonto(?:\s|$)/i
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

export class NorthmillAdapter {
  constructor(chromium) { this.chromium = chromium }
  open(organizationNumber) {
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
      makePage: (browser, page) => new BankPage(browser, page, organizationNumber),
    })
  }
}

/** Only published read navigation controls are exposed, never coordinates or scripts. */
export class BankPage extends SitePage {
  constructor(browser, page, organizationNumber) {
    super(browser, page, allowedBankUrl)
    this.organizationNumber = organizationNumber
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
    const card = [...this.actions.values()].find(action => BUSINESS_CARD.test(action.label))
    return card?.locator ?? null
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
   * Straight to the CSV once logged in: walk the read-only steps (at most eight), then export.
   * Null while still at the login step; a step it does not recognise leaves the manual buttons.
   */
  async autoExport() {
    for (let step = 0; step < 8; step++) {
      const { state, canExport } = await this.status()
      if (state !== 'accounts') return null
      if (canExport) return this.action({ type: 'export' })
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
}

/** Northmill företag: BankID, the company's business account, its CSV statement. */
export const connector = {
  id: 'northmill',
  Adapter: NorthmillAdapter,
  fileType: 'csv',
  parseOptions(body) {
    if (Object.keys(body).length > 0) throw new Refusal('INVALID_ACTION')
    return {}
  },
}
