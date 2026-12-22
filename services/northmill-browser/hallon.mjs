import { createHash } from 'node:crypto'
import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { Refusal } from './policy.mjs'
import { openSite, optionChecks } from './site.mjs'
import { PortalPage, amount, pdfText } from './portal.mjs'

export { isPdf } from './portal.mjs'

/**
 * Hallon (Hi3G) Mina sidor: BankID login, then the receipts (kvitton with their specification
 * page) under Betalningar. Read-only: the worker never pays, changes a subscription or a setting.
 * The result is a JSON bundle of receipt PDFs with their parsed amounts; the app registers each
 * one as an utlägg (expense claim) and skips receipts it already has.
 */
export const HALLON_PAYMENTS_URL = 'https://www.hallon.se/mina-sidor/betalningar'
const QR_SELECTOR = 'img[alt*="QR" i]'
const MAX_RECEIPTS = 60
const MONTHS = ['januari', 'februari', 'mars', 'april', 'maj', 'juni', 'juli', 'augusti', 'september', 'oktober', 'november', 'december']

export function allowedHallonUrl(raw) {
  try {
    const url = new URL(raw)
    return url.protocol === 'https:' && !url.username && !url.password &&
      (url.hostname === 'hallon.se' || url.hostname === 'www.hallon.se') && (!url.port || url.port === '443')
  } catch { return false }
}

/**
 * The facts of a Hallon receipt or invoice from its PDF text: number, date, total and VAT, the
 * phone number and period it covers. Null when the text is not a Hallon document with a total.
 */
export function parseHallonReceipt(text) {
  const t = String(text || '').replace(/ /g, ' ')
  if (!/hallon/i.test(t) || !/HI3G/i.test(t)) return null
  const kind = /\bKVITTO\b/.test(t) ? 'receipt' : /\bFAKTURA\b/i.test(t) ? 'invoice' : null
  const number = /(?:Kvittonummer|Fakturanummer)\s*:?\s*(\d{4,20})/i.exec(t)?.[1] ?? null
  const date = /(?:^|\n)\s*(?:Datum|Fakturadatum)\s*:?\s*(\d{4}-\d{2}-\d{2})/i.exec(t)?.[1] ?? null
  const phone = /(?:Avser nummer|Telefonnummer)\s*:?\s*(0\d{6,11})/i.exec(t)?.[1] ?? null
  const period = /(\d{4}-\d{2}-\d{2})\s*-\s*(\d{4}-\d{2}-\d{2})/.exec(t)
  // "Varav moms: Totalt:" with both amounts on the next line (receipt), or explicit labels (invoice).
  const pair = /Varav moms:\s*Totalt:\s*([\d ]+[.,]\d{2})\s*kr\s*([\d ]+[.,]\d{2})\s*kr/i.exec(t)
  const total = amount(pair?.[2] ?? /(?:Totalt|Att betala|Summa att betala)\s*:?\s*([\d ]+[.,]\d{2})\s*kr/i.exec(t)?.[1])
  const vat = amount(pair?.[1] ?? /(?:Varav moms|Moms)\s*(?:25\s*%)?\s*:?\s*([\d ]+[.,]\d{2})\s*kr/i.exec(t)?.[1])
  if (!kind || !number || !date || !(total > 0) || vat === null || vat < 0 || vat >= total) return null
  return { kind, number, date, total, vat, phone, periodFrom: period?.[1] ?? null, periodTo: period?.[2] ?? null,
    hasSpecification: /Specifikation/i.test(t) }
}

/**
 * Hallon's "detaljerad specifikation" of a payment: the same kvittonummer and date as its receipt,
 * with the traffic per number. Null for anything else (a receipt has "KVITTO", this does not).
 */
export function parseHallonSpecification(text) {
  const t = String(text || '').replace(/ /g, ' ')
  if (!/HI3G/i.test(t) || /\bKVITTO\b/.test(t) || !/Denna specifikation avser/i.test(t)) return null
  // unpdf reads the header labels first ("Kvittonummer\nDatum\n80000003\n2026-12-01"), pdftotext pairs them.
  const number = /Kvittonummer\s*:?\s*(?:Datum\s*:?\s*)?(\d{4,20})/i.exec(t)?.[1] ?? null
  const date = /Datum\s*:?\s*(?:\d{4,20}\s+)?(\d{4}-\d{2}-\d{2})/i.exec(t)?.[1] ?? null
  const total = amount(/Totalt inkl\. moms\s*([\d ]+[.,]\d{2})/i.exec(t)?.[1])
  if (!number || !date || total === null) return null
  return { number, date, total }
}

/** `<root>/<år>/<MM - månad>`, the bookkeeping folder layout. */
export function monthFolder(root, date) {
  const [year, month] = date.split('-')
  return join(root, year, `${month} - ${MONTHS[Number(month) - 1]}`)
}

const ARCHIVE_NAME = /^Utlägg - Hallon - (\d{2,3})\.pdf$/
export const specificationName = file => file.replace(/\.pdf$/, ' - specifikation.pdf')

/**
 * Store each receipt as `Utlägg - Hallon - NN.pdf` in its month folder, numbered after the files
 * already there. A receipt whose number is already in the folder (read from the existing PDFs)
 * is not stored again. Returns the file name per receipt number.
 */
export async function archiveReceipts(root, receipts, { read = pdfText } = {}) {
  const names = new Map()
  const byFolder = new Map()
  for (const receipt of [...receipts].sort((a, b) => a.date.localeCompare(b.date) || a.number.localeCompare(b.number))) {
    const folder = monthFolder(root, receipt.date)
    if (!byFolder.has(folder)) byFolder.set(folder, [])
    byFolder.get(folder).push(receipt)
  }
  for (const [folder, list] of byFolder) {
    await mkdir(folder, { recursive: true })
    const known = new Map()
    let next = 1
    for (const name of await readdir(folder)) {
      const match = ARCHIVE_NAME.exec(name)
      if (!match) continue
      next = Math.max(next, Number(match[1]) + 1)
      try {
        const parsed = parseHallonReceipt(await read(await readFile(join(folder, name))))
        if (parsed) known.set(parsed.number, name)
      } catch { /* An unreadable file only costs its dedupe; it keeps its number. */ }
    }
    const present = new Set(await readdir(folder))
    for (const receipt of list) {
      let file = known.get(receipt.number)
      const archived = !file
      if (!file) {
        file = `Utlägg - Hallon - ${String(next++).padStart(2, '0')}.pdf`
        await writeFile(join(folder, file), receipt.pdf, { flag: 'wx' })
        known.set(receipt.number, file)
      }
      // The detailed specification sits next to its receipt under the same number.
      let specFile = null
      if (receipt.specPdf) {
        specFile = specificationName(file)
        if (!present.has(specFile)) await writeFile(join(folder, specFile), receipt.specPdf, { flag: 'wx' })
      }
      names.set(receipt.number, { file, archived, specFile })
    }
  }
  return names
}

/** The bundle handed to the app: parsed facts plus the PDF itself. */
export function receiptBundle(receipts, archive = new Map()) {
  return Buffer.from(JSON.stringify({
    source: 'hallon',
    receipts: receipts.map(r => ({
      number: r.number, kind: r.kind, date: r.date, total: r.total, vat: r.vat, phone: r.phone,
      periodFrom: r.periodFrom, periodTo: r.periodTo, hasSpecification: r.hasSpecification,
      fileName: archive.get(r.number)?.file ?? `Hallon - ${r.number}.pdf`,
      archived: archive.get(r.number)?.archived ?? false,
      sha256: createHash('sha256').update(r.pdf).digest('hex'),
      pdf: r.pdf.toString('base64'),
      ...(r.specPdf ? {
        specFileName: archive.get(r.number)?.specFile ?? `Hallon - ${r.number} - specifikation.pdf`,
        specSha256: createHash('sha256').update(r.specPdf).digest('hex'),
        specPdf: r.specPdf.toString('base64'),
      } : {}),
    })),
  }))
}

export class HallonAdapter {
  constructor(chromium, { archiveDir = process.env.HALLON_ARCHIVE_DIR } = {}) { this.chromium = chromium; this.archiveDir = archiveDir || null }
  open(_organizationNumber, options = {}) {
    return openSite(this.chromium, {
      // Mina sidor redirects to the login page and back after BankID.
      name: 'Hallon', allowedUrl: allowedHallonUrl, startUrl: HALLON_PAYMENTS_URL, locale: 'sv-SE', closePopups: false,
      steps: async (page, stage) => {
        stage('cookies')
        await page.locator('#onetrust-reject-all-handler').click({ timeout: 6000 }).catch(() => { /* No banner when already chosen. */ })
        stage('qr')
        await page.getByRole('tab', { name: 'Privat' }).click({ timeout: 3000 }).catch(() => {})
        await page.getByRole('button', { name: /Mobilt BankID/ }).first().click({ timeout: 15_000 })
        await page.locator(QR_SELECTOR).first().waitFor({ state: 'visible', timeout: 15_000 })
      },
      makePage: (browser, page) => new HallonPage(browser, page, { fromDate: options.fromDate, knownNumbers: options.knownNumbers, archiveDir: this.archiveDir }),
    })
  }
}

/** The kvittonummer in a payment row's text: an unbroken 8-12 digit run (phone numbers are spaced). */
export function rowReceiptNumber(label) {
  return /(?:^|\s)(\d{8,12})(?=\s|$)/.exec(String(label || ''))?.[1] ?? null
}

/** Rows still to open: on or after fromDate (when the row's date is known) and not already registered. */
export function rowsToOpen(rows, { fromDate = null, known = new Set() } = {}) {
  return rows.filter(r => (!fromDate || !r.date || r.date >= fromDate) && !(r.documentNumber && known.has(r.documentNumber)))
}

/** Hallon's portal settings for the shared PortalPage. */
export const HALLON_PORTAL = Object.freeze({
  name: 'Hallon',
  allowedUrl: allowedHallonUrl,
  homePath: /^\/mina-sidor/i,
  qrSelector: QR_SELECTOR,
  // Controls that open a receipt, an invoice or its specification. Paying or changing never matches.
  documentLabel: /kvitto|specifikation|faktura|ladda ner|pdf/i,
  // Read-only list controls: more rows, another period, the payments tab itself.
  moreLabel: /^(?:Visa (?:fler|mer|alla|äldre)(?: [a-zåäö ]+)?|Ladda fler|Tidigare betalningar|Betalningar|Kvitton|Fakturor)$/i,
  skipLabel: /abonnemang \(pdf\)|villkor|smartklocka/i,
  contentPattern: /(\d+[,.]\d{2}\s*kr|kvitto|betalning)/i,
  rowNumber: rowReceiptNumber,
})

export class HallonPage extends PortalPage {
  constructor(browser, page, { fromDate, knownNumbers = [], archiveDir, debugDir = process.env.HALLON_DEBUG_DIR } = {}) {
    super(browser, page, { ...HALLON_PORTAL, debugDir })
    this.archiveDir = archiveDir
    this.known = new Set(knownNumbers)
    this.fromDate = /^\d{4}-\d{2}-\d{2}$/.test(fromDate || '') ? fromDate : null
  }
  /** The QR view hides the same-device choice: cancel it (back to the login choices) first. */
  async revealSameDeviceChoice() {
    const choice = this.sameDeviceChoice()
    if (await choice.isVisible().catch(() => false)) return
    await this.page.getByRole('button', { name: /^Avbryt$/ }).first().click({ timeout: 5000 })
    await choice.waitFor({ state: 'visible', timeout: 8000 })
  }
  // Clicking it also leaves the QR view, so a later screen() shows the waiting page.
  sameDeviceChoice() { return this.page.getByRole('button', { name: /BankID på denna enhet/ }).first() }

  /**
   * Collect the receipts. Automatic run: open Betalningar, expand it, try receipt controls and then
   * each payment row (looking for a receipt control inside what it opens). Manual run (stay): the
   * person has navigated; try the current page's receipt controls and use every PDF seen so far.
   */
  async collect({ stay = false } = {}) {
    const page = this.page
    if (!stay && !/\/mina-sidor\/betalningar/i.test(new URL(page.url()).pathname)) {
      await page.goto(HALLON_PAYMENTS_URL, { waitUntil: 'domcontentloaded', timeout: 25_000 })
    }
    await this.waitForContent()
    await this.expandList()
    await this.debugSnapshot('payments')
    const first = await this.controls()
    this.logList('payments page', first)
    for (const control of first.documents.slice(0, MAX_RECEIPTS)) await this.tryControl(control)
    if (!stay) {
      // Payment rows: open only new ones (newer than the last run, number not registered), each
      // straight by its own link, and press the detail page's PDF buttons.
      const open = rowsToOpen(first.row, { fromDate: this.fromDate, known: this.known })
      if (first.row.length > 0 && open.length === 0) {
        // Every payment on the list was fetched before: nothing new. The card says so and closes
        // the session instead of offering a review with nothing in it (NO_RECEIPTS means the
        // person should navigate to the receipts; this is not that).
        console.log('Hallon rows', { total: first.row.length, toOpen: 0, fromDate: this.fromDate, known: this.known.size })
        throw new Refusal('NO_NEW_RECEIPTS', 409)
      }
      console.log('Hallon rows', { total: first.row.length, toOpen: open.length, fromDate: this.fromDate, known: this.known.size })
      const listUrl = page.url()
      for (const [i, row] of open.slice(0, MAX_RECEIPTS).entries()) {
        const href = row.href ? new URL(row.href, page.url()).href : null
        if (href && allowedHallonUrl(href) && /^\/mina-sidor\/betalningar\/./.test(new URL(href).pathname)) {
          await page.goto(href, { waitUntil: 'domcontentloaded', timeout: 25_000 })
        } else {
          // No link: click the row on the list itself.
          if (page.url() !== listUrl) { await page.goto(listUrl, { waitUntil: 'domcontentloaded', timeout: 25_000 }); await this.waitForContent() }
          const again = (await this.controls()).row.find(r => r.label === row.label)
          if (!again) continue
          await again.locator.click({ timeout: 5000 }).catch(() => {})
        }
        await page.getByRole('button', { name: /specifikation/i }).first().waitFor({ state: 'visible', timeout: 15_000 }).catch(() => {})
        if (i === 0) await this.debugSnapshot('row')
        const before = this.pdfs.size
        const controls = (await this.controls()).documents.slice(0, 4)
        for (const control of controls) await this.tryControl(control)
        // Both PDFs of the payment, or give up after a few seconds.
        for (let waited = 0; waited < 4000 && this.pdfs.size < before + controls.length; waited += 250) await page.waitForTimeout(250)
      }
    }
    const receipts = []
    const specs = new Map()
    let unreadable = 0
    for (const pdf of this.pdfs.values()) {
      let parsed = null
      let text = ''
      try { text = await pdfText(pdf); parsed = parseHallonReceipt(text) } catch { /* Not a readable PDF. */ }
      const spec = parsed ? null : parseHallonSpecification(text)
      if (spec) { specs.set(spec.number, pdf); continue }
      if (!parsed) {
        unreadable++
        // Dev diagnosis: keep PDFs that are not receipts (e.g. a separate specification) to inspect them.
        await this.debugPdf(pdf)
        continue
      }
      if (this.fromDate && parsed.date < this.fromDate) continue
      if (this.known.has(parsed.number)) continue
      if (receipts.some(r => r.number === parsed.number)) continue
      receipts.push({ ...parsed, pdf })
    }
    for (const receipt of receipts) if (specs.has(receipt.number)) receipt.specPdf = specs.get(receipt.number)
    console.log('Hallon receipts', { pdfs: this.pdfs.size, specifications: specs.size, notReceipts: unreadable, receipts: receipts.length, withSpecification: receipts.filter(r => r.specPdf).length, fromDate: this.fromDate })
    if (receipts.length === 0) {
      // The session stays open: the person can navigate to the receipts and fetch again.
      throw new Refusal('NO_RECEIPTS', 409)
    }
    let archive = new Map()
    if (this.archiveDir) {
      // Filing in the bookkeeping folder is a convenience: a failure there must not lose the review.
      try { archive = await archiveReceipts(this.archiveDir, receipts) } catch (error) { console.warn('Hallon archive failed', { code: error?.code, name: error?.name }) }
    }
    return receiptBundle(receipts, archive)
  }
}

/** Hallon Mina sidor: BankID, receipts (kvitton) as a JSON bundle of PDFs; the app registers them as utlägg. */
export const connector = {
  id: 'hallon',
  Adapter: HallonAdapter,
  fileType: 'json',
  parseOptions(body) {
    const options = {}
    if (body.fromDate !== undefined) options.fromDate = optionChecks.date(body.fromDate)
    if (body.knownNumbers !== undefined) {
      if (!Array.isArray(body.knownNumbers) || body.knownNumbers.length > 200 || !body.knownNumbers.every(n => typeof n === 'string' && /^\d{4,20}$/.test(n))) throw new Refusal('INVALID_KNOWN_NUMBERS')
      options.knownNumbers = body.knownNumbers
    }
    return options
  },
}
