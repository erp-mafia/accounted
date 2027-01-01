import { createHash } from 'node:crypto'
import { Refusal } from './policy.mjs'
import { openSite, optionChecks } from './site.mjs'
import { PortalPage, amount, pdfText } from './portal.mjs'

/**
 * Mitt Tele2 (privatkund): BankID login, then the invoices under Fakturor. Read-only: the worker
 * never pays, changes a subscription or a setting. The result is a JSON bundle of the invoice PDFs
 * with what could be read from them; the app files each one in the Inkorg as a supplier invoice
 * from Tele2, where it is matched to the invoice already registered or registered anew.
 */
export const TELE2_INVOICES_URL = 'https://www.tele2.se/mitt-tele2/fakturor'
const QR_SELECTOR = 'img[alt*="QR" i]'
const MAX_INVOICES = 24
// An unpaid (or overdue) row: "Obetald Förfaller 28 december Email-Faktura … 100 kr Till betalning".
const UNPAID_ROW = /^\s*(?:obetald|förfallen|påminnelse|inkasso)\b/i
const SITE_HOSTS = new Set(['tele2.se', 'www.tele2.se', 'api-web.tele2.se', 'identity.tele2.com'])

/** Tele2's own https origins: the site, its API (where the PDFs may come from) and its login service. */
export function allowedTele2Url(raw) {
  try {
    const url = new URL(raw)
    return url.protocol === 'https:' && !url.username && !url.password && SITE_HOSTS.has(url.hostname) && (!url.port || url.port === '443')
  } catch { return false }
}

const DATE = '(\\d{4}-\\d{2}-\\d{2})'
const MONEY = '(-?[\\d ]+[.,]\\d{2})'
const first = (text, pattern) => new RegExp(pattern, 'i').exec(text)?.[1] ?? null

/**
 * What can be read from a Tele2 invoice PDF: number, invoice and due dates, the amount to pay, its
 * VAT and the OCR reference. Fields not found are null; null altogether when the text is not a
 * Tele2 invoice (no Tele2, or no invoice wording). The Inkorg reads the PDF itself as well, so a
 * partly read invoice is still worth filing.
 */
export function parseTele2Invoice(text) {
  const t = String(text || '').replace(/[  ]/g, ' ')
  if (!/tele2/i.test(t) || !/faktura/i.test(t)) return null
  const total = amount(first(t, `(?:Att betala|Summa att betala|Totalt att betala|Belopp att betala)\\s*(?:SEK|kr)?\\s*:?\\s*${MONEY}`) ?? undefined)
  // "Varav moms", or "Moms" opening a line: never the "exkl. moms" subtotal.
  const vat = amount(first(t, `(?:Varav moms|(?:^|\\n)\\s*Moms)\\s*(?:25\\s*%)?\\s*(?:SEK|kr)?\\s*:?\\s*${MONEY}`) ?? undefined)
  return {
    number: first(t, 'Fakturanummer\\s*:?\\s*(\\d{5,20})'),
    date: first(t, `Fakturadatum\\s*:?\\s*${DATE}`),
    dueDate: first(t, `(?:Förfallodatum|Förfallodag|Betala senast)\\s*:?\\s*${DATE}`),
    total,
    vat: vat !== null && total !== null && Math.abs(vat) >= Math.abs(total) ? null : vat,
    ocr: first(t, 'OCR(?:-nummer|-referens)?\\s*:?\\s*(\\d{5,25})'),
    // The payee as the invoice prints it, so the Inkorg can match the supplier and its giro.
    orgNumber: first(t, '(?:Org(?:anisations)?\\.?\\s*-?\\s*(?:nr|nummer)\\.?)\\s*:?\\s*(\\d{6}-?\\d{4})')?.replace(/^(\d{6})-?(\d{4})$/, '$1-$2') ?? null,
    plusgiro: first(t, '(?:Plusgiro|PlusGiro|PG)\\s*(?:nr\\.?)?\\s*:?\\s*(\\d{1,7}-\\d)\\b'),
    bankgiro: first(t, '(?:Bankgiro|BankGiro|BG)\\s*(?:nr\\.?)?\\s*:?\\s*(\\d{3,4}-\\d{4})\\b'),
  }
}

/** The invoice number in a list row's text: an unbroken run of 6-15 digits (amounts have a comma, phone numbers spaces). */
export function rowInvoiceNumber(label) {
  return /(?:^|\s)(\d{6,15})(?=\s|$)/.exec(String(label || ''))?.[1] ?? null
}

/** The bundle handed to the app. `key` is the invoice number, or the PDF's hash when none was read. */
export function invoiceBundle(invoices) {
  return Buffer.from(JSON.stringify({
    source: 'tele2',
    invoices: invoices.map(i => {
      const sha256 = createHash('sha256').update(i.pdf).digest('hex')
      return {
        key: i.number ?? `sha256:${sha256}`,
        number: i.number, date: i.date, dueDate: i.dueDate, total: i.total, vat: i.vat, ocr: i.ocr,
        orgNumber: i.orgNumber ?? null, plusgiro: i.plusgiro ?? null, bankgiro: i.bankgiro ?? null,
        fileName: `Tele2 - ${i.number ?? i.date ?? sha256.slice(0, 12)}.pdf`,
        sha256, pdf: i.pdf.toString('base64'),
      }
    }),
  }))
}

/** Tele2's portal settings for the shared PortalPage. */
export const TELE2_PORTAL = Object.freeze({
  name: 'Tele2',
  allowedUrl: allowedTele2Url,
  homePath: /^\/mitt-tele2/i,
  qrSelector: QR_SELECTOR,
  // Controls that open an invoice or its PDF. Paying never matches (WRITE_WORDS).
  documentLabel: /ladda ner|hämta faktura|visa faktura|pdf|specifikation/i,
  // Read-only list controls: more rows, older invoices, the list's own tab.
  moreLabel: /^(?:Visa (?:fler|mer|alla|äldre)(?: [a-zåäö ]+)?|Ladda fler|Tidigare fakturor|Äldre fakturor|Fakturor|Betalningar)$/i,
  // Help and terms, not the person's invoices.
  skipLabel: /fakturahjälp|förstå|villkor|prislista|avtal|guide|frågor|e-faktura|autogiro|till betalning/i,
  contentPattern: /(\d+[,.]\d{2}\s*kr|\d+\s*kr\b|faktura|betalning)/i,
  rowNumber: rowInvoiceNumber,
  // Mitt Tele2's login (choice of BankID, QR, "open the BankID app" wait) lives under /mitt-tele2 too.
  loginVisible: async page => {
    if (await page.getByRole('button', { name: /bankid|logga in/i }).first().isVisible()) return true
    return page.getByText(/bankid-appen|väntar på bankid|legitimera dig|logga in på mitt tele2/i).first().isVisible()
  },
  // A row ("Faktura 9100000001 1 249,00 kr") names the invoice too: amounts decide first.
  rowsFirst: true,
})

export class Tele2Adapter {
  constructor(chromium) { this.chromium = chromium }
  open(_organizationNumber, options = {}) {
    return openSite(this.chromium, {
      // Fakturor redirects to the BankID login and back after it.
      name: 'Tele2', allowedUrl: allowedTele2Url, startUrl: TELE2_INVOICES_URL, locale: 'sv-SE', closePopups: false,
      steps: async (page, stage) => {
        stage('cookies')
        await page.locator('#onetrust-reject-all-handler').click({ timeout: 6000 }).catch(() => { /* No banner when already chosen. */ })
        stage('qr')
        await page.getByRole('button', { name: /BankID på annan enhet/ }).first().click({ timeout: 15_000 })
        await page.locator(QR_SELECTOR).first().waitFor({ state: 'visible', timeout: 15_000 })
      },
      makePage: (browser, page) => new Tele2Page(browser, page, { fromDate: options.fromDate, knownNumbers: options.knownNumbers }),
    })
  }
}

export class Tele2Page extends PortalPage {
  constructor(browser, page, { fromDate, knownNumbers = [], debugDir = process.env.TELE2_DEBUG_DIR } = {}) {
    super(browser, page, { ...TELE2_PORTAL, debugDir })
    this.known = new Set(knownNumbers)
    this.fromDate = /^\d{4}-\d{2}-\d{2}$/.test(fromDate || '') ? fromDate : null
  }
  // Two steps: the QR view's "Använd BankID på denna enhet" only goes back to the first view,
  // whose "Öppna BankID" starts BankID (bankid:///?autostarttoken=...).
  openBankId() { return this.page.getByRole('button', { name: /^Öppna BankID$/ }).first() }
  async revealSameDeviceChoice() {
    if (await this.openBankId().isVisible().catch(() => false)) return
    await this.page.getByRole('button', { name: /BankID på denna enhet/ }).first().click({ timeout: 5000 })
    await this.openBankId().waitFor({ state: 'visible', timeout: 5000 })
  }
  sameDeviceChoice() { return this.openBankId() }
  /** The opened rows' "Ladda ner fakturan" controls, in list order. */
  downloadButtons() {
    return this.page.locator('main').locator('a,button,[role="button"],[role="link"]').filter({ hasText: /^\s*Ladda ner fakturan?\s*$/i }).filter({ visible: true })
  }

  /**
   * Collect the invoices. Automatic run: open Fakturor, expand it, try its invoice controls, and
   * when it has none open each row that is not known yet and try the controls it shows. Manual run
   * (stay): the person has navigated; try the current page's controls and use every PDF seen so far.
   */
  async collect({ stay = false } = {}) {
    const page = this.page
    if (!stay && !/^\/mitt-tele2\/fakturor\/?$/i.test(new URL(page.url()).pathname)) {
      await page.goto(TELE2_INVOICES_URL, { waitUntil: 'domcontentloaded', timeout: 25_000 })
    }
    await this.waitForContent()
    await this.expandList()
    await this.debugSnapshot('invoices')
    const list = await this.controls()
    this.logList('invoices page', list)
    // Manual run, or a page without rows: the page's own document controls.
    if (stay || list.row.length === 0) for (const control of list.documents.slice(0, MAX_INVOICES)) await this.tryControl(control)
    else {
      // Fetched to be paid: the unpaid rows only. Each opened row offers "Ladda ner fakturan";
      // nothing else in it (autogiro, e-faktura, Till betalning) is clicked.
      const unpaid = list.row.filter(r => UNPAID_ROW.test(r.label) && !(r.documentNumber && this.known.has(r.documentNumber)))
      console.log('Tele2 rows', { total: list.row.length, unpaid: unpaid.length })
      if (list.row.length > 0 && unpaid.length === 0) throw new Refusal('NO_NEW_RECEIPTS', 409)
      for (const row of unpaid.slice(0, MAX_INVOICES)) {
        const before = await this.downloadButtons().count()
        // Left edge: the row's status text, away from its "Till betalning" button. A row that
        // closed instead (it was open already) is opened again.
        await row.locator.click({ position: { x: 12, y: 12 }, timeout: 5000 }).catch(() => {})
        await this.downloadButtons().nth(before).waitFor({ state: 'visible', timeout: 6000 }).catch(() => {})
        if (await this.downloadButtons().count() < before) {
          await row.locator.click({ position: { x: 12, y: 12 }, timeout: 5000 }).catch(() => {})
          await this.downloadButtons().nth(before - 1).waitFor({ state: 'visible', timeout: 6000 }).catch(() => {})
        }
      }
      await this.debugSnapshot('invoice')
      const buttons = await this.downloadButtons().count()
      console.log('Tele2 download buttons', { buttons })
      for (let i = 0; i < Math.min(buttons, MAX_INVOICES); i++) {
        await this.tryControl({ locator: this.downloadButtons().nth(i), href: null }, { wait: 12_000 })
      }
      console.log('Tele2 downloads', { pdfs: this.pdfs.size })
    }
    const invoices = []
    let others = 0
    for (const pdf of this.pdfs.values()) {
      let parsed = null
      try { parsed = parseTele2Invoice(await pdfText(pdf)) } catch { /* Not a readable PDF. */ }
      if (!parsed) { others++; await this.debugPdf(pdf); continue }
      if (this.fromDate && parsed.date && parsed.date < this.fromDate) continue
      // An invoice filed before is handed over too: the review shows it as already there, and
      // choosing it again opens (and completes) its Inkorg item. Only duplicates are dropped.
      if (parsed.number && invoices.some(i => i.number === parsed.number)) continue
      invoices.push({ ...parsed, pdf })
    }
    console.log('Tele2 invoices', { pdfs: this.pdfs.size, notInvoices: others, invoices: invoices.length, withNumber: invoices.filter(i => i.number).length, fromDate: this.fromDate })
    if (invoices.length === 0) {
      // The session stays open: the person can navigate to an invoice and fetch again.
      throw new Refusal('NO_RECEIPTS', 409)
    }
    return invoiceBundle(invoices)
  }
}

/** Mitt Tele2: BankID, invoices as a JSON bundle of PDFs; the app files them in the Inkorg. */
export const connector = {
  id: 'tele2',
  Adapter: Tele2Adapter,
  fileType: 'json',
  parseOptions(body) {
    const options = {}
    if (body.fromDate !== undefined) options.fromDate = optionChecks.date(body.fromDate)
    if (body.knownNumbers !== undefined) {
      if (!Array.isArray(body.knownNumbers) || body.knownNumbers.length > 200 || !body.knownNumbers.every(n => typeof n === 'string' && /^\d{5,20}$/.test(n))) throw new Refusal('INVALID_KNOWN_NUMBERS')
      options.knownNumbers = body.knownNumbers
    }
    return options
  },
}
