import { Refusal, MAX_DOWNLOAD } from './policy.mjs'

/**
 * What every bank/site connector shares: a locked-down browser on the site's own origin, the
 * BankID same-device hand-off, bounded downloads, screenshots and closing. A connector (northmill,
 * avanza, hallon, ...) adds only its login steps, its read-only navigation and its export.
 */

/**
 * Launch Chromium with a context that only ever navigates to `allowedUrl` documents, dismisses
 * dialogs and (by default) closes popups, open `startUrl` and run the site's own login steps. `steps(page,
 * stage)` names each step for the failure log. Returns `makePage(browser, page)`.
 */
export async function openSite(chromium, { name, allowedUrl, startUrl, locale = 'sv-SE', closePopups = true, steps, makePage }) {
  const browser = await chromium.launch({ headless: true })
  let current = 'context'
  try {
    // Some sites' CDNs reject the default HeadlessChrome user agent.
    const context = await browser.newContext({ acceptDownloads: true, viewport: { width: 1100, height: 850 },
      userAgent: `Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${browser.version()} Safari/537.36`,
      locale, serviceWorkers: 'block' })
    await context.route('**/*', async route => {
      const req = route.request()
      if (req.isNavigationRequest() && req.resourceType() === 'document' && !allowedUrl(req.url())) return route.abort()
      return route.continue()
    })
    const page = await context.newPage()
    page.setDefaultTimeout(8000)
    page.on('dialog', dialog => { void dialog.dismiss() })
    // Popups are closed, unless the site delivers files through them (Hallon's receipts).
    if (closePopups) context.on('page', popup => { if (popup !== page) void popup.close() })
    current = 'start'
    await page.goto(startUrl, { waitUntil: 'domcontentloaded', timeout: 25_000 })
    await steps(page, stage => { current = stage })
    return makePage(browser, page)
  } catch (error) {
    console.warn(`${name} browser open failed`, { stage: current, name: error.name })
    await browser.close(); throw error
  }
}

/**
 * The body of a download, refused above MAX_DOWNLOAD (or null with `quiet`). The copy Playwright
 * saved on disk is deleted whatever the outcome: the body is in memory from here, and a refused
 * file (too large, not a statement, another company's) must not stay behind until the browser
 * closes.
 */
export async function readDownload(download, { quiet = false } = {}) {
  try {
    const stream = await download.createReadStream()
    if (!stream) { if (quiet) return null; throw new Refusal('DOWNLOAD_FAILED', 502) }
    const chunks = []; let size = 0
    for await (const chunk of stream) {
      size += chunk.length
      if (size > MAX_DOWNLOAD) { stream.destroy(); if (quiet) return null; throw new Refusal('FILE_TOO_LARGE', 413) }
      chunks.push(chunk)
    }
    return Buffer.concat(chunks)
  } finally {
    await download.delete().catch(() => {})
  }
}

const LAUNCH = /^bankid:\/\/\/\?autostarttoken=([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})(?:&|$)/i

/** Rebuild the BankID launch URL from its token alone: nothing else from the page is passed on. */
export function sameDeviceLaunchUrl(raw) {
  const match = LAUNCH.exec(String(raw || ''))
  return match ? `bankid:///?autostarttoken=${match[1].toLowerCase()}&redirect=null` : null
}

/**
 * Click the site's "BankID på den här enheten": the site navigates to bankid:///?autostarttoken=...,
 * which a headless browser cannot open, so the navigation is caught and its token returned for
 * the user's own device.
 */
export async function catchBankIdLaunch(page, click) {
  const cdp = await page.context().newCDPSession(page)
  try {
    await cdp.send('Page.enable')
    let launchUrl = null
    const caught = new Promise(resolve => {
      cdp.on('Page.frameRequestedNavigation', event => {
        const url = sameDeviceLaunchUrl(event.url)
        if (url) { launchUrl = url; resolve() }
      })
    })
    await click()
    await Promise.race([caught, new Promise(resolve => setTimeout(resolve, 8000))])
    if (!launchUrl) throw new Refusal('BANK_LAYOUT_CHANGED', 409)
    return launchUrl
  } finally { await cdp.detach().catch(() => {}) }
}

/**
 * The logged-in (or logging-in) page of one session. Subclasses implement status(), action() and
 * sameDeviceChoice() (plus revealSameDeviceChoice() when the QR view hides it), and set qr().
 */
export class SitePage {
  constructor(browser, page, allowedUrl) {
    this.browser = browser; this.page = page; this.allowedUrl = allowedUrl; this.actions = new Map()
  }
  /** The QR code while logging in (a locator); the screen shows only it then. */
  qr() { return null }
  async screen() {
    if (!this.allowedUrl(this.page.url())) throw new Refusal('BANK_ORIGIN_CHANGED', 502)
    const qr = this.qr()
    if (qr && await qr.isVisible().catch(() => false)) return qr.screenshot({ type: 'png', animations: 'disabled', timeout: 5000 })
    return this.page.screenshot({ type: 'png', animations: 'disabled', timeout: 5000 })
  }
  async revealSameDeviceChoice() {}
  async sameDevice() {
    if ((await this.status()).state !== 'login') throw new Refusal('NOT_IN_LOGIN', 409)
    await this.revealSameDeviceChoice()
    return catchBankIdLaunch(this.page, () => this.sameDeviceChoice().click())
  }
  async close() { await this.browser.close() }
}

/** Option checks shared by the connectors' parseOptions. */
export const optionChecks = {
  date(value, code = 'INVALID_FROM_DATE') {
    if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) throw new Refusal(code)
    return value
  },
  accountNumber(value) {
    if (typeof value !== 'string' || !/^\d{4,12}$/.test(value)) throw new Refusal('ACCOUNT_NUMBER_REQUIRED')
    return value
  },
}
