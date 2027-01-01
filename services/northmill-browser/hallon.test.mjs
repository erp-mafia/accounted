import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readdir, readFile, rm, writeFile, mkdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { allowedHallonUrl, parseHallonReceipt, parseHallonSpecification, rowReceiptNumber, rowsToOpen, monthFolder, archiveReceipts, receiptBundle, isPdf, HallonPage } from './hallon.mjs'

// Text as unpdf extracts it from a real Hallon receipt (names and numbers changed).
const receiptText = (number, date, total, vat, phone = '0700000001') => `hallon\nc/o HI3G Access AB\nBox 7012\nBox 30231\n121 07 Stockholm-Globen\nOrg.Nr 556593-4899\nKVITTO\nDatum : ${date}\nKvittonummer: ${number}\nAvser nummer: ${phone}\nTest Person\nÖversikt\nBeskrivning Period Pris exkl. moms Pris inkl. moms\nÖvrigt ${date} - 2026-11-30 3.60 kr ${total} kr\nVarav moms: Totalt:\n${vat} kr ${total} kr\nSida 2 (2)\nSpecifikation\nTelefonnummer: ${phone}, Test Person\nDatum Tid Tjänst exkl. moms inkl. moms\n${date} 02:48 Abonnemang För alla 5GB 3.60 ${total}\nTotalsumma 3.60 ${total}`

test('only hallon.se https origins are allowed', () => {
  assert.equal(allowedHallonUrl('https://www.hallon.se/mina-sidor/betalningar'), true)
  assert.equal(allowedHallonUrl('https://hallon.se/'), true)
  assert.equal(allowedHallonUrl('http://www.hallon.se/'), false)
  assert.equal(allowedHallonUrl('https://www.hallon.se.evil.example/'), false)
  assert.equal(allowedHallonUrl('https://user:pw@www.hallon.se/'), false)
})

test('a receipt yields number, date, total, VAT, phone and period', () => {
  assert.deepEqual(parseHallonReceipt(receiptText('80000001', '2026-11-16', '4.50', '0.90')), {
    kind: 'receipt', number: '80000001', date: '2026-11-16', total: 4.5, vat: 0.9, phone: '0700000001',
    periodFrom: '2026-11-16', periodTo: '2026-11-30', hasSpecification: true,
  })
})

test('larger amounts with spaces and commas parse', () => {
  const parsed = parseHallonReceipt(receiptText('1001', '2026-12-01', '1 249,00', '249,80'))
  assert.equal(parsed.total, 1249)
  assert.equal(parsed.vat, 249.8)
})

test('other documents and incomplete receipts are refused', () => {
  assert.equal(parseHallonReceipt('Telia kvitto Totalt: 10.00 kr'), null)
  assert.equal(parseHallonReceipt(receiptText('80000001', '2026-11-16', '4.50', '0.90').replace('Kvittonummer', 'Nummer')), null)
  assert.equal(parseHallonReceipt(receiptText('80000001', '2026-11-16', '4.50', '4.50')), null, 'VAT must be below the total')
})

test('month folders follow the bookkeeping layout', () => {
  assert.equal(monthFolder('/b', '2026-12-03'), '/b/2026/12 - december')
  assert.equal(monthFolder('/b', '2027-03-01'), '/b/2027/03 - mars')
})

test('archive numbers after existing files and skips receipts already there', async () => {
  const root = await mkdtemp(join(tmpdir(), 'hallon-'))
  try {
    const nov = monthFolder(root, '2026-11-16')
    await mkdir(nov, { recursive: true })
    await writeFile(join(nov, 'Utlägg - Hallon - 01.pdf'), 'A')
    await writeFile(join(nov, 'Utlägg - Hallon - 02.pdf'), 'B')
    await writeFile(join(nov, 'Utlägg - Amazon.pdf'), 'C')
    const texts = { A: receiptText('10100', '2026-11-16', '4.50', '0.90'), B: receiptText('10101', '2026-11-16', '4.50', '0.90') }
    const read = async buffer => texts[buffer.toString()] ?? ''
    const receipts = [
      { number: '10101', date: '2026-11-16', pdf: Buffer.from('%PDF-again') },
      { number: '10102', date: '2026-11-18', pdf: Buffer.from('%PDF-new') },
      { number: '10200', date: '2026-12-01', pdf: Buffer.from('%PDF-dec') },
    ]
    const names = await archiveReceipts(root, receipts, { read })
    assert.deepEqual(names.get('10101'), { file: 'Utlägg - Hallon - 02.pdf', archived: false, specFile: null })
    assert.deepEqual(names.get('10102'), { file: 'Utlägg - Hallon - 03.pdf', archived: true, specFile: null })
    assert.deepEqual(names.get('10200'), { file: 'Utlägg - Hallon - 01.pdf', archived: true, specFile: null })
    assert.equal((await readFile(join(nov, 'Utlägg - Hallon - 03.pdf'))).toString(), '%PDF-new')
    assert.deepEqual((await readdir(monthFolder(root, '2026-12-01'))), ['Utlägg - Hallon - 01.pdf'])
    assert.equal((await readFile(join(nov, 'Utlägg - Hallon - 02.pdf'))).toString(), 'B', 'existing files are never overwritten')
  } finally { await rm(root, { recursive: true, force: true }) }
})

test('the bundle carries facts, archive name and the PDF', () => {
  const pdf = Buffer.from('%PDF-1.4 x')
  assert.equal(isPdf(pdf), true)
  const bundle = JSON.parse(receiptBundle([{ ...parseHallonReceipt(receiptText('7007', '2026-12-01', '4.50', '0.90')), pdf }],
    new Map([['7007', { file: 'Utlägg - Hallon - 01.pdf', archived: true }]])).toString())
  assert.equal(bundle.source, 'hallon')
  assert.equal(bundle.receipts[0].fileName, 'Utlägg - Hallon - 01.pdf')
  assert.equal(Buffer.from(bundle.receipts[0].pdf, 'base64').toString(), '%PDF-1.4 x')
  assert.match(bundle.receipts[0].sha256, /^[0-9a-f]{64}$/)
})

test('page controls: footer links are ignored, receipt controls and payment rows in main are found', async () => {
  const { chromium } = await import('playwright')
  const browser = await chromium.launch({ headless: true })
  try {
    const page = await browser.newPage()
    // Offline fixture shaped like the first live run: only footer PDFs, plus a payment list in main.
    await page.route('https://www.hallon.se/**', route => route.fulfill({ contentType: 'text/html; charset=utf-8', body: `<html><body>
      <nav><a href="/mina-sidor">Översikt</a><a href="/mina-sidor/betalningar">Betalningar</a><a href="/mina-sidor/installningar">Ändra inställningar</a></nav>
      <main><h1>Betalningar</h1>
        <h3>2026-12-01</h3><a href="/mina-sidor/betalningar/202611180000000001">Bo 0700-00 00 02 Abonnemang För alla 5GB 80000002 Betald 9,00 kr</a>
        <h3>2026-11-16</h3><a href="/mina-sidor/betalningar/202611151111111111">Anna 0700-00 00 00 Abonnemang För alla 5GB 80000001 Betald 4,50 kr</a>
        <a href="/mina-sidor/betalningar/kvitto/80000001">Visa kvitto</a>
        <button>Betala nu</button><button>Visa fler</button>
      </main>
      <footer><a href="https://apps.apple.com/x">Ladda ner för iOS</a><a href="/globalassets/villkor.pdf">Mobilabonnemang (PDF)</a></footer>
    </body></html>` }))
    await page.goto('https://www.hallon.se/mina-sidor/betalningar')
    const hallon = new HallonPage({ close: async () => {} }, page, {})
    const { documents, row, more, nav } = await hallon.controls()
    assert.deepEqual(documents.map(c => c.label), ['Visa kvitto'])
    assert.deepEqual(row.map(c => [c.date, c.documentNumber]), [['2026-12-01', '80000002'], ['2026-11-16', '80000001']])
    assert.deepEqual(rowsToOpen(row, { fromDate: '2026-11-19' }).map(r => r.documentNumber), ['80000002'])
    assert.deepEqual(rowsToOpen(row, { fromDate: '2026-12-01', known: new Set(['80000002']) }), [])
    assert.deepEqual(more.map(c => c.label), ['Visa fler'])
    assert.ok(nav.some(c => c.label === 'Betalningar') && !nav.some(c => /Ändra/.test(c.label)), 'write-like links are never offered')
    const actions = await hallon.discover()
    assert.ok(actions.some(a => a.label === 'Visa kvitto') && !actions.some(a => /Betala nu|villkor|iOS/i.test(a.label)))
  } finally { await browser.close() }
})

const specText = (number, date, total) => `Test Person Sida 1 av 2\nKvittonummer ${number}\nDatum ${date}\nDenna specifikation avser trafik för perioden 2026-11-01 - 2026-11-30 och kostnad för ditt abonnemang för efterföljande månad.\nÖversikt\nMoms (25%) 1,80\nTotalt inkl. moms ${total}\nhallon c/o HI3G Access AB , Box 7012, 121 07 Stockholm-Globen\nDetaljer\nFörbrukad surf 3090,84 MB 0,00 0,00`

test('a detailed specification is recognised by its own wording, never as a receipt', () => {
  assert.deepEqual(parseHallonSpecification(specText('80000003', '2026-12-01', '9,00')), { number: '80000003', date: '2026-12-01', total: 9 })
  assert.equal(parseHallonReceipt(specText('80000003', '2026-12-01', '9,00')), null)
  assert.equal(parseHallonSpecification(receiptText('80000001', '2026-11-16', '4.50', '0.90')), null)
  // The order unpdf actually extracts from Hallon's PDF.
  const unpdfOrder = 'Sida 1 av 2\nKvittonummer\nDatum\n80000003\n2026-12-01\nTest Person\nDenna specifikation avser trafik för perioden 2026-11-01 - 2026-11-30.\nMoms (25%) 1,80\nTotalt inkl. moms 9,00\nhallon c/o HI3G Access AB , Box 7012'
  assert.deepEqual(parseHallonSpecification(unpdfOrder), { number: '80000003', date: '2026-12-01', total: 9 })
})

test('the specification is filed next to its receipt, also when the receipt was filed before', async () => {
  const root = await mkdtemp(join(tmpdir(), 'hallon-'))
  try {
    const dec = monthFolder(root, '2026-12-01')
    await mkdir(dec, { recursive: true })
    await writeFile(join(dec, 'Utlägg - Hallon - 01.pdf'), 'A')
    const read = async buffer => buffer.toString() === 'A' ? receiptText('20001', '2026-12-01', '9.00', '1.80') : ''
    const names = await archiveReceipts(root, [
      { number: '20001', date: '2026-12-01', pdf: Buffer.from('%PDF-r1'), specPdf: Buffer.from('%PDF-s1') },
      { number: '20002', date: '2026-12-01', pdf: Buffer.from('%PDF-r2'), specPdf: Buffer.from('%PDF-s2') },
    ], { read })
    assert.deepEqual(names.get('20001'), { file: 'Utlägg - Hallon - 01.pdf', archived: false, specFile: 'Utlägg - Hallon - 01 - specifikation.pdf' })
    assert.deepEqual(names.get('20002'), { file: 'Utlägg - Hallon - 02.pdf', archived: true, specFile: 'Utlägg - Hallon - 02 - specifikation.pdf' })
    assert.deepEqual((await readdir(dec)).sort(), ['Utlägg - Hallon - 01 - specifikation.pdf', 'Utlägg - Hallon - 01.pdf', 'Utlägg - Hallon - 02 - specifikation.pdf', 'Utlägg - Hallon - 02.pdf'])
    const bundle = JSON.parse(receiptBundle([{ ...parseHallonReceipt(receiptText('20002', '2026-12-01', '9.00', '1.80')), pdf: Buffer.from('%PDF-r2'), specPdf: Buffer.from('%PDF-s2') }], names).toString())
    assert.equal(bundle.receipts[0].specFileName, 'Utlägg - Hallon - 02 - specifikation.pdf')
    assert.equal(Buffer.from(bundle.receipts[0].specPdf, 'base64').toString(), '%PDF-s2')
  } finally { await rm(root, { recursive: true, force: true }) }
})

test('the receipt number in a payment row is the unbroken digit run, not the spaced phone number', () => {
  assert.equal(rowReceiptNumber('Bo 0700-00 00 02 Abonnemang För alla 5GB 80000002 Betald 9,00 kr'), '80000002')
  assert.equal(rowReceiptNumber('Betald 9,00 kr'), null)
})

test('rows without a known date are still opened; known numbers are skipped', () => {
  const rows = [{ date: null, documentNumber: '1' }, { date: '2026-10-01', documentNumber: '2' }, { date: '2026-12-02', documentNumber: '3' }, { date: '2026-12-02', documentNumber: '4' }]
  assert.deepEqual(rowsToOpen(rows, { fromDate: '2026-12-01', known: new Set(['4']) }).map(r => r.documentNumber), ['1', '3'])
})

test('a payment list with nothing new is refused at once, never handed over as an empty review', async () => {
  const { chromium } = await import('playwright')
  const browser = await chromium.launch({ headless: true })
  try {
    const page = await browser.newPage()
    await page.route('https://www.hallon.se/**', route => route.fulfill({ contentType: 'text/html; charset=utf-8', body: `<html><body>
      <main><h1>Betalningar</h1>
        <h3>2026-12-01</h3><a href="/mina-sidor/betalningar/202611180000000001">Bo 0700-00 00 02 Abonnemang För alla 5GB 80000002 Betald 9,00 kr</a>
        <h3>2026-11-16</h3><a href="/mina-sidor/betalningar/202611151111111111">Anna 0700-00 00 00 Abonnemang För alla 5GB 80000001 Betald 4,50 kr</a>
      </main></body></html>` }))
    await page.goto('https://www.hallon.se/mina-sidor/betalningar')
    const hallon = new HallonPage({ close: async () => {} }, page, { knownNumbers: ['80000001', '80000002'] })
    await assert.rejects(hallon.collect(), error => error.code === 'NO_NEW_RECEIPTS' && error.status === 409)
  } finally { await browser.close() }
})
