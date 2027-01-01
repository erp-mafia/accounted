import { createHash } from 'node:crypto'
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { Refusal, MAX_DOWNLOAD } from './policy.mjs'
import { readDownload, SitePage } from './site.mjs'

/**
 * What the document portals share (Hallon's receipts, Tele2's invoices): a BankID login, then
 * read-only browsing of the person's own pages, where every PDF the site sends to this browser is
 * kept. A portal page gives its own `portal` settings and its own collect({ stay }), which reads
 * the kept PDFs into the JSON bundle the app reviews.
 *
 * portal settings:
 *   name          for logs ("Hallon")
 *   allowedUrl    the site's own https origins (navigation, responses, PDF links)
 *   homePath      the logged-in area's path prefix (/^\/mina-sidor/i)
 *   qrSelector    the BankID QR image while logging in
 *   loginVisible  optional (page) => Promise<boolean>: the login (or BankID wait) view is showing, for
 *                 sites whose login lives under the logged-in area's own path
 *   documentLabel controls that open a document (a receipt, an invoice, its PDF)
 *   moreLabel     read-only list controls (more rows, older ones, the list's own tab)
 *   skipLabel     document-looking controls that are not the person's documents (terms)
 *   contentPattern what the list shows once rendered (amounts or document words)
 *   rowNumber     a row's document number from its text, or null
 *   rowsFirst     a control with an amount is a row even when it names a document (default false)
 *   debugDir      dev diagnosis directory (screenshots, masked outlines), or null
 */
export const WRITE_WORDS = /betala|swish|kort|avsluta|ändra|byt|uppgradera|köp|beställ|lägg till|ta bort|spärra|logga ut|säg upp/i
export const isPdf = buffer => buffer.length > 4 && buffer.subarray(0, 5).toString('latin1') === '%PDF-'

let unpdf
export async function pdfText(buffer) {
  unpdf ??= await import('unpdf')
  const pdf = await unpdf.getDocumentProxy(new Uint8Array(buffer))
  const { text } = await unpdf.extractText(pdf, { mergePages: true })
  return text
}

/** A money amount as the documents print it ("1 234,50"), rounded to öre; null when absent or unreadable. */
export const amount = raw => {
  if (raw === undefined) return null
  const value = Number(String(raw).replace(/\s/g, '').replace(',', '.'))
  return Number.isFinite(value) ? Math.round(value * 100) / 100 : null
}

export class PortalPage extends SitePage {
  constructor(browser, page, portal) {
    super(browser, page, portal.allowedUrl)
    this.portal = portal
    this.debugDir = portal.debugDir || null
    this.pdfs = new Map()
    this.requests = new Map()
    this.fieldNames = new Set()
    this.watch()
  }

  /**
   * For the whole session: every PDF the site sends to this browser (download, popup, fetch) is
   * kept, so a document the person opens through the read-only navigation counts as well. Request
   * paths and field names of the site's data responses are noted for diagnosis (never values).
   */
  watch() {
    const context = this.page.context()
    const keep = buffer => {
      if (!isPdf(buffer) || buffer.length > MAX_DOWNLOAD) return
      this.pdfs.set(createHash('sha256').update(buffer).digest('hex'), buffer)
    }
    this.keep = keep
    context.on('response', async response => {
      try {
        const url = response.url()
        if (!this.portal.allowedUrl(url)) return
        const type = response.headers()['content-type'] || ''
        const path = new URL(url).pathname
        if (!/\.(?:js|css|woff2?|png|svg|jpe?g|webp|ico)$/i.test(path) && !/^\/_next\/static/.test(path)) {
          const key = `${response.request().method()} ${path.replace(/\d{4,}/g, '<n>').replace(/[0-9a-f-]{32,36}/gi, '<id>')} ${type.split(';')[0]}`
          this.requests.set(key, (this.requests.get(key) || 0) + 1)
        }
        if (/pdf|octet-stream/i.test(type) && response.ok()) { keep(await response.body()); return }
        if (/json|x-component/i.test(type) && response.ok()) {
          const full = (await response.body()).toString('utf8')
          // A PDF handed over inside JSON as base64 ("JVBERi0" is "%PDF-").
          for (const m of full.matchAll(/"(JVBERi0[A-Za-z0-9+/=\\]{200,})"/g)) keep(Buffer.from(m[1].replace(/\\\//g, '/'), 'base64'))
          const text = full.slice(0, 2_000_000)
          for (const m of text.matchAll(/"([A-Za-z_]*(?:receipt|kvitto|invoice|faktura|pdf|document|payment|betalning|download)[A-Za-z_]*)"\s*:/gi)) this.fieldNames.add(m[1])
        }
      } catch { /* Bodies of redirects and aborted requests are not available. */ }
    })
    const onDownload = async download => {
      try {
        const body = await readDownload(download, { quiet: true })
        if (body) keep(body)
      } catch { /* A failed download is simply not counted. */ }
    }
    this.page.on('download', onDownload)
    context.on('page', popup => {
      if (popup === this.page) return
      popup.on('download', onDownload)
      // A PDF opened as a blob: tab (built in the page from an API response): read it there.
      void popup.waitForLoadState('domcontentloaded', { timeout: 6000 }).then(async () => {
        if (!popup.url().startsWith('blob:')) return
        const base64 = await popup.evaluate(async url => {
          const bytes = new Uint8Array(await (await fetch(url)).arrayBuffer())
          let out = ''
          for (let i = 0; i < bytes.length; i += 0x8000) out += String.fromCharCode(...bytes.subarray(i, i + 0x8000))
          return btoa(out)
        }, popup.url())
        keep(Buffer.from(base64, 'base64'))
      }).catch(() => { /* Not a readable blob tab. */ })
      // A document opened in a new tab: its PDF response is caught above; then the tab closes.
      setTimeout(() => { void popup.close().catch(() => {}) }, 8000)
    })
  }

  loggedIn() {
    const url = new URL(this.page.url())
    return this.portal.allowedUrl(url.href) && this.portal.homePath.test(url.pathname)
  }
  async status() {
    if (!this.portal.allowedUrl(this.page.url())) throw new Refusal('BANK_ORIGIN_CHANGED', 502)
    const loggedIn = this.loggedIn() && !(await this.loginShowing())
    return { state: loggedIn ? 'accounts' : 'login', actions: loggedIn ? await this.discover() : [], canExport: loggedIn }
  }
  qr() { return this.page.locator(this.portal.qrSelector).first() }
  /** The QR code, or the site's own login or BankID wait view, is on screen. */
  async loginShowing() {
    if (await this.qr().isVisible().catch(() => false)) return true
    return this.portal.loginVisible ? this.portal.loginVisible(this.page).catch(() => false) : false
  }
  /** Where the page is, for the log: path with numbers masked, and whether a login view shows. */
  async where() {
    return { path: new URL(this.page.url()).pathname.replace(/\d{4,}/g, '<n>'), loginPath: !this.loggedIn(), loginView: await this.loginShowing() }
  }

  async action(input) {
    if (input?.type === 'navigate' && typeof input.id === 'string' && Object.keys(input).length === 2) {
      if ((await this.status()).state !== 'accounts') throw new Refusal('BANK_LAYOUT_CHANGED', 409)
      const action = this.actions.get(input.id)
      if (!action) throw new Refusal('BANK_LAYOUT_CHANGED', 409)
      await action.locator.click({ timeout: 5000 })
      await this.page.waitForLoadState('domcontentloaded').catch(() => {})
      await this.page.waitForTimeout(1500)
      return null
    }
    if (input?.type !== 'export' || Object.keys(input).length !== 1) throw new Refusal('INVALID_ACTION')
    if ((await this.status()).state !== 'accounts') {
      console.warn(`${this.portal.name} export refused: not logged in`, await this.where())
      await this.debugSnapshot('export-not-logged-in')
      throw new Refusal('BANK_LAYOUT_CHANGED', 409)
    }
    return this.collect({ stay: true })
  }
  /** null: not logged in (yet); the caller may try again once the status says so. */
  async autoExport() {
    if ((await this.status()).state !== 'accounts') {
      console.log(`${this.portal.name} automatic export: not logged in yet`, await this.where())
      await this.debugSnapshot('auto-not-logged-in')
      return null
    }
    return this.collect({ stay: false })
  }

  /**
   * Visible controls inside the page's main content (header, navigation and footer excluded,
   * except the logged-in area's own menu): document controls, "show more" controls, clickable
   * rows and read-only links within the logged-in area for manual navigation.
   */
  async controls() {
    const { allowedUrl, homePath, moreLabel, documentLabel, skipLabel, rowNumber, rowsFirst = false } = this.portal
    const candidates = this.page.locator('a,button,[role="button"],[role="link"],[role="tab"],[role="row"],li[tabindex],div[tabindex]')
    const rows = await candidates.evaluateAll(els => {
      const dateHeadings = [...document.querySelectorAll('main *, [role="main"] *')].filter(e => e.children.length === 0 && /^\s*\d{4}-\d{2}-\d{2}\s*$/.test(e.textContent || ''))
      return els.slice(0, 800).map((el, index) => {
      const rect = el.getBoundingClientRect()
      const style = getComputedStyle(el)
      const visible = rect.width > 0 && rect.height > 0 && style.visibility !== 'hidden' && style.display !== 'none'
      const label = ((el.innerText || '') + ' ' + (el.getAttribute('aria-label') || '') + ' ' + (el.getAttribute('title') || '')).trim().replace(/\s+/g, ' ')
      const chrome = Boolean(el.closest('footer,[role="contentinfo"],#onetrust-consent-sdk,#onetrust-banner-sdk'))
      const inMain = Boolean(el.closest('main,[role="main"]'))
      // A list grouped under date headings ("2026-12-01"): the last one before the row.
      let date = null
      for (const heading of dateHeadings) {
        if (heading.compareDocumentPosition(el) & Node.DOCUMENT_POSITION_FOLLOWING) date = heading.textContent.trim()
        else break
      }
      return { index, visible: visible && !el.disabled, label, href: el.getAttribute('href'), download: el.hasAttribute('download'), chrome, inMain, tag: el.tagName, date }
      })
    })
    const documents = [], more = [], row = [], nav = []
    for (const c of rows) {
      if (!c.visible || !c.label || c.chrome || WRITE_WORDS.test(c.label)) continue
      const href = c.href ? (() => { try { return new URL(c.href, this.page.url()) } catch { return null } })() : null
      if (href && !allowedUrl(href.href)) continue
      const home = href && homePath.test(href.pathname)
      const item = { ...c, locator: candidates.nth(c.index) }
      const isRow = c.inMain && /\d/.test(c.label) && /kr\b/i.test(c.label) && c.label.length < 160
      const isDocument = c.inMain && (documentLabel.test(c.label) || c.download || (href && /\.pdf$/i.test(href.pathname))) && !skipLabel.test(c.label)
      if (c.inMain && moreLabel.test(c.label)) more.push(item)
      else if (isRow && (rowsFirst || !isDocument)) row.push({ ...item, documentNumber: rowNumber(c.label) })
      else if (isDocument) documents.push(item)
      if (home && c.label.length < 60) nav.push(item)
    }
    return { documents, more, row, nav }
  }
  async discover() {
    this.actions.clear()
    const { documents, row, nav, more } = await this.controls()
    const out = []
    const add = (control, label) => {
      const id = createHash('sha256').update(`${control.index}:${control.href}:${control.label}`).digest('hex').slice(0, 24)
      if (this.actions.has(id)) return
      this.actions.set(id, { locator: control.locator, label })
      out.push({ id, label: label.slice(0, 80) })
    }
    for (const c of nav.slice(0, 12)) add(c, c.label)
    for (const c of [...more, ...documents, ...row].slice(0, 24)) add(c, c.label)
    return out
  }

  /** Dev diagnosis (debugDir): full-page screenshot and the main content's outline. */
  async debugSnapshot(tag) {
    if (!this.debugDir) return
    try {
      await mkdir(this.debugDir, { recursive: true, mode: 0o700 })
      const stamp = new Date().toISOString().replace(/[:.]/g, '-')
      await this.page.screenshot({ path: join(this.debugDir, `${stamp}-${tag}.png`), fullPage: true, animations: 'disabled', timeout: 10_000 })
      const outline = await this.page.evaluate(() => {
        const root = document.querySelector('main,[role="main"]') || document.body
        return [...root.querySelectorAll('*')].filter(e => e.children.length === 0 || ['A', 'BUTTON'].includes(e.tagName)).slice(0, 1500).map(e => ({
          tag: e.tagName, role: e.getAttribute('role'), aria: e.getAttribute('aria-label'), href: e.getAttribute('href'),
          cls: String(e.className?.baseVal ?? e.className ?? '').slice(0, 50), text: (e.innerText || '').trim().replace(/\s+/g, ' ').slice(0, 80),
        })).filter(x => x.text || x.href || x.aria)
      })
      await writeFile(join(this.debugDir, `${stamp}-${tag}.json`), JSON.stringify({ url: new URL(this.page.url()).pathname, requests: [...this.requests], fieldNames: [...this.fieldNames], outline }, null, 1), { mode: 0o600 })
    } catch (error) { console.warn(`${this.portal.name} debug snapshot failed`, { name: error?.name, code: error?.code }) }
  }
  /** Dev diagnosis: keep a PDF that was not recognised, to inspect it. */
  async debugPdf(pdf) {
    if (!this.debugDir) return
    await writeFile(join(this.debugDir, `other-${createHash('sha256').update(pdf).digest('hex').slice(0, 12)}.pdf`), pdf, { mode: 0o600 }).catch(() => {})
  }

  /** The logged-in pages render their lists after hydration: wait for the portal's content pattern in the main content. */
  async waitForContent() {
    await this.page.waitForLoadState('networkidle', { timeout: 15_000 }).catch(() => {})
    await this.page.waitForFunction(source => {
      const main = document.querySelector('main,[role="main"]')
      return main && new RegExp(source, 'i').test(main.innerText || '')
    }, this.portal.contentPattern.source, { timeout: 20_000 }).catch(() => {})
    await this.page.waitForTimeout(1000)
  }

  /** Expand the list with its read-only "show more" controls (at most five rounds). */
  async expandList() {
    for (let i = 0; i < 5; i++) {
      const { more } = await this.controls()
      const next = more.find(c => /visa|ladda|tidigare|äldre/i.test(c.label))
      if (!next) break
      await next.locator.click().catch(() => {})
      await this.waitForContent()
    }
  }

  /** Open a document control: a same-site PDF link is fetched directly, anything else is clicked and its PDF awaited. */
  async tryControl(control, { wait = 5000 } = {}) {
    const page = this.page
    const href = control.href ? new URL(control.href, page.url()).href : null
    if (href && this.portal.allowedUrl(href) && (control.download || /\.pdf$|pdf|kvitto|receipt|invoice|faktura/i.test(new URL(href).pathname))) {
      const response = await page.request.get(href, { timeout: 15_000 }).catch(() => null)
      if (response?.ok()) this.keep(await response.body())
      return
    }
    const before = this.pdfs.size
    const at = page.url()
    await control.locator.click({ timeout: 5000 }).catch(() => {})
    for (let waited = 0; waited < wait && this.pdfs.size === before; waited += 250) await page.waitForTimeout(250)
    return at
  }

  /** The list page's shape for the log: counts, digit-masked labels, request paths and field names. */
  logList(what, found) {
    console.log(`${this.portal.name} ${what}`, { path: new URL(this.page.url()).pathname.replace(/\d{4,}/g, '<n>'), documentControls: found.documents.length, rows: found.row.length,
      labels: [...new Set([...found.documents, ...found.row].map(c => c.label.replace(/\d/g, '9').slice(0, 40)))].slice(0, 12),
      requests: [...this.requests.keys()].slice(0, 40), fieldNames: [...this.fieldNames].slice(0, 30) })
  }
}
