import test from 'node:test'
import assert from 'node:assert/strict'
import { allowedTele2Url, parseTele2Invoice, rowInvoiceNumber, invoiceBundle, Tele2Page } from './tele2.mjs'

// Neutral fixture: made-up numbers and amounts, no real customer.
const invoiceText = ({ number = '9100000001', date = '2026-11-05', due = '2026-11-28', total = '1 249,00', vat = '249,80' } = {}) =>
  `Tele2 Fixture AB\nOrg.nr 559900-0001\nPlusgiro 1234567-8\nFaktura\nFakturanummer ${number}\nFakturadatum ${date}\nFörfallodatum ${due}\nOCR-nummer 91000000014\nKundnummer 5000001\nSumma exkl. moms 999,20\nVarav moms 25 % ${vat}\nAtt betala ${total} kr`

async function invoicePdf(text) {
  const { chromium } = await import('playwright')
  const browser = await chromium.launch({ headless: true })
  try {
    const page = await browser.newPage()
    await page.setContent('<pre></pre>')
    await page.locator('pre').evaluate((element, value) => { element.textContent = value }, text)
    return await page.pdf({ format: 'A4' })
  } finally { await browser.close() }
}

test('only Tele2 https origins are allowed', () => {
  assert.equal(allowedTele2Url('https://www.tele2.se/mitt-tele2/fakturor'), true)
  assert.equal(allowedTele2Url('https://api-web.tele2.se/invoice/1.pdf'), true)
  assert.equal(allowedTele2Url('https://identity.tele2.com/tele2/v3/oauth/authorize'), true)
  assert.equal(allowedTele2Url('http://www.tele2.se/'), false)
  assert.equal(allowedTele2Url('https://www.tele2.se.example.com/'), false)
  assert.equal(allowedTele2Url('https://user:pw@www.tele2.se/'), false)
  assert.equal(allowedTele2Url('https://www.tele2.se:8443/'), false)
})

test('an invoice yields number, dates, amount to pay, VAT, OCR and the payee', () => {
  assert.deepEqual(parseTele2Invoice(invoiceText()), {
    number: '9100000001', date: '2026-11-05', dueDate: '2026-11-28', total: 1249, vat: 249.8, ocr: '91000000014',
    orgNumber: '559900-0001', plusgiro: '1234567-8', bankgiro: null,
  })
  const other = parseTele2Invoice('Tele2\nFaktura\nOrganisationsnummer: 5599000002\nBankgiro 123-4567')
  assert.equal(other.orgNumber, '559900-0002')
  assert.equal(other.bankgiro, '123-4567')
})

test('what cannot be read stays null, and other documents are refused', () => {
  assert.deepEqual(parseTele2Invoice('Tele2\nFaktura\nnågot annat'), { number: null, date: null, dueDate: null, total: null, vat: null, ocr: null, orgNumber: null, plusgiro: null, bankgiro: null })
  assert.equal(parseTele2Invoice('Hallon kvitto Totalt 9,00 kr'), null)
  assert.equal(parseTele2Invoice('Tele2 prislista mobilabonnemang'), null)
  // A VAT figure at or above the total is a misread, not the VAT.
  assert.equal(parseTele2Invoice(invoiceText({ vat: '1 249,00' })).vat, null)
})

test('the invoice number in a list row is the unbroken digit run', () => {
  assert.equal(rowInvoiceNumber('Faktura 9100000001 2026-11-05 1 249,00 kr Betald'), '9100000001')
  assert.equal(rowInvoiceNumber('November 2026 1 249,00 kr Betald'), null)
})

test('the bundle keys an invoice by its number, or by the PDF hash when no number was read', () => {
  const pdf = Buffer.from('%PDF-1.4 x')
  const bundle = JSON.parse(invoiceBundle([
    { number: '9100000001', date: '2026-11-05', dueDate: null, total: 1249, vat: 249.8, ocr: null, pdf },
    { number: null, date: null, dueDate: null, total: null, vat: null, ocr: null, pdf },
  ]).toString('utf8'))
  assert.equal(bundle.source, 'tele2')
  assert.equal(bundle.invoices[0].key, '9100000001')
  assert.equal(bundle.invoices[0].fileName, 'Tele2 - 9100000001.pdf')
  assert.match(bundle.invoices[1].key, /^sha256:[0-9a-f]{64}$/)
  assert.equal(Buffer.from(bundle.invoices[0].pdf, 'base64').toString('latin1'), '%PDF-1.4 x')
})

// The PDF buttons fetch through the page (a routed response); a plain PDF link is fetched by
// page.request with the session's cookies, which page.route does not intercept.
test('Fakturor: invoice PDFs are fetched through the list\'s own controls; paying and help links are never touched', async () => {
  const { chromium } = await import('playwright')
  const browser = await chromium.launch({ headless: true })
  try {
    const page = await browser.newPage()
    const pdfs = { '9100000001': await invoicePdf(invoiceText()), '9100000002': await invoicePdf(invoiceText({ number: '9100000002', date: '2026-10-05', total: '1 199,00', vat: '239,80' })) }
    const opened = []
    await page.route('https://www.tele2.se/**', route => {
      const path = new URL(route.request().url()).pathname
      opened.push(path)
      const pdf = /^\/mitt-tele2\/fakturor\/(\d+)\.pdf$/.exec(path)?.[1]
      if (pdf) return route.fulfill({ contentType: 'application/pdf', body: pdfs[pdf] })
      return route.fulfill({ contentType: 'text/html; charset=utf-8', body: `<html><body>
        <nav><a href="/mitt-tele2">Översikt</a><a href="/mitt-tele2/fakturor">Betalningar</a></nav>
        <main><h1>Fakturor</h1>
          <div>Faktura 9100000001 1 249,00 kr <button onclick="fetch('/mitt-tele2/fakturor/9100000001.pdf')">Ladda ner faktura</button> <button>Betala</button></div>
          <div>Faktura 9100000002 1 199,00 kr <button onclick="fetch('/mitt-tele2/fakturor/9100000002.pdf')">Ladda ner faktura</button></div>
          <a href="/support/betalning/fakturaguide">Förstå din faktura</a>
        </main>
        <footer><a href="/villkor.pdf">Allmänna villkor (PDF)</a></footer>
      </body></html>` })
    })
    await page.goto('https://www.tele2.se/mitt-tele2/fakturor')
    const tele2 = new Tele2Page({ close: async () => {} }, page, { knownNumbers: ['9100000002'] })
    const { documents } = await tele2.controls()
    assert.deepEqual(documents.map(c => c.label), ['Ladda ner faktura', 'Ladda ner faktura'])
    const bundle = JSON.parse((await tele2.collect()).toString('utf8'))
    // The known invoice is handed over too: the app shows it as already filed and can open it.
    assert.deepEqual(bundle.invoices.map(i => [i.key, i.date, i.total, i.vat]), [['9100000001', '2026-11-05', 1249, 249.8], ['9100000002', '2026-10-05', 1199, 239.8]])
    assert.ok(!opened.some(p => /fakturaguide|villkor/.test(p)), 'help and terms links are never opened')
  } finally { await browser.close() }
})

test('a list whose invoices are all known is refused as nothing new; an empty one as nothing found', async () => {
  const { chromium } = await import('playwright')
  const browser = await chromium.launch({ headless: true })
  try {
    const page = await browser.newPage()
    let body = `<main><h1>Fakturor</h1><div tabindex="0">Faktura 9100000001 1 249,00 kr Betald</div></main>`
    await page.route('https://www.tele2.se/**', route => route.fulfill({ contentType: 'text/html; charset=utf-8', body: `<html><body>${body}</body></html>` }))
    await page.goto('https://www.tele2.se/mitt-tele2/fakturor')
    const known = new Tele2Page({ close: async () => {} }, page, { knownNumbers: ['9100000001'] })
    await assert.rejects(known.collect(), error => error.code === 'NO_NEW_RECEIPTS' && error.status === 409)
    body = '<main><h1>Fakturor</h1><p>Inga fakturor</p></main>'
    await page.goto('https://www.tele2.se/mitt-tele2/fakturor')
    const empty = new Tele2Page({ close: async () => {} }, page, {})
    await assert.rejects(empty.collect(), error => error.code === 'NO_RECEIPTS' && error.status === 409)
  } finally { await browser.close() }
})

test('the login and BankID wait views under /mitt-tele2 are not the logged-in area; automatic export waits', async () => {
  const { chromium } = await import('playwright')
  const browser = await chromium.launch({ headless: true })
  try {
    const page = await browser.newPage()
    let body = '<main><h1>Logga in på Mitt Tele2</h1><button>BankID på annan enhet</button><button>BankID på denna enhet</button></main>'
    await page.route('https://www.tele2.se/**', route => route.fulfill({ contentType: 'text/html; charset=utf-8', body: `<html><body>${body}</body></html>` }))
    await page.goto('https://www.tele2.se/mitt-tele2/fakturor')
    const tele2 = new Tele2Page({ close: async () => {} }, page, {})
    assert.equal((await tele2.status()).state, 'login')
    // Scanned: the QR is gone while the app waits for the signature.
    body = '<main><p>Öppna BankID-appen och legitimera dig.</p></main>'
    await page.goto('https://www.tele2.se/mitt-tele2/fakturor')
    assert.equal((await tele2.status()).state, 'login')
    assert.equal(await tele2.autoExport(), null)
    body = '<main><h1>Fakturor</h1><div tabindex="0">Faktura 9100000001 1 249,00 kr Betald</div></main>'
    await page.goto('https://www.tele2.se/mitt-tele2/fakturor')
    assert.equal((await tele2.status()).state, 'accounts')
  } finally { await browser.close() }
})

test('BankID on this device: from the QR view back to the first view, whose "Öppna BankID" starts BankID', async () => {
  const { chromium } = await import('playwright')
  const browser = await chromium.launch({ headless: true })
  try {
    const page = await browser.newPage()
    const token = '0b6f3b0e-1c2d-4e5f-8a9b-0c1d2e3f4a5b'
    const first = `<button onclick="location.href='bankid:///?autostarttoken=${token}&redirect=null'">Öppna BankID</button><button onclick="show('qr')">Använd BankID på annan enhet</button>`
    const qr = `<img alt="QR-kod" src="data:image/gif;base64,R0lGODlhAQABAAAAACw="><button onclick="show('first')">Använd BankID på denna enhet</button>`
    const body = `<main id="m"></main><script>const views=${JSON.stringify({ first, qr })};function show(v){document.getElementById('m').innerHTML=views[v]}show('qr')</script>`
    await page.route('https://www.tele2.se/**', route => route.fulfill({ contentType: 'text/html; charset=utf-8', body: `<html><body>${body}</body></html>` }))
    await page.goto('https://www.tele2.se/logga-in/bankid')
    const tele2 = new Tele2Page({ close: async () => {} }, page, {})
    assert.equal(await tele2.sameDevice(), `bankid:///?autostarttoken=${token}&redirect=null`)
  } finally { await browser.close() }
})

test('Betalningar as Mitt Tele2 shows it: only the unpaid rows are opened and only "Ladda ner fakturan" is pressed', async () => {
  const { chromium } = await import('playwright')
  const browser = await chromium.launch({ headless: true })
  try {
    const page = await browser.newPage()
    const pdfs = {
      a: await invoicePdf(invoiceText({ number: '9100000011', total: '100,00', vat: '20,00' })),
      b: await invoicePdf(invoiceText({ number: '9100000012', total: '120,00', vat: '24,00' })),
      paid: await invoicePdf(invoiceText({ number: '9100000013' })),
    }
    const opened = []
    const row = (id, status, due, amount) => `<div class="row"><div tabindex="0" onclick="toggle('${id}')">${status} ${due} Email-Faktura Skickad 3 december ${amount} kr
        ${status === 'Obetald' ? `<button onclick="event.stopPropagation(); location.href='/mitt-tele2/fakturor/betala'">Till betalning</button>` : ''}</div>
      <div id="${id}" hidden>OCR/Fakturanr 9100000000 <button onclick="fetch('/api/pdf/${id}')">Ladda ner fakturan</button>
        <a href="/support/betalning/hur-fungerar-autogiro">Kom igång med autogiro</a><a href="/mitt-tele2/e-faktura">Välj e-faktura</a></div></div>`
    await page.route('https://www.tele2.se/**', route => {
      const path = new URL(route.request().url()).pathname
      opened.push(path)
      const pdf = /^\/api\/pdf\/(\w+)$/.exec(path)?.[1]
      if (pdf) return route.fulfill({ contentType: 'application/pdf', body: pdfs[pdf] })
      return route.fulfill({ contentType: 'text/html; charset=utf-8', body: `<html><body><main><h1>Betalningar</h1>
        <h2>Obetalda fakturor</h2>${row('a', 'Obetald', 'Förfaller 28 december', '100')}${row('b', 'Obetald', 'Förfaller 28 januari', '120')}
        <h2>Betalda fakturor</h2>${row('paid', 'Betald', 'Förfallodag 28 november', '99')}
      </main><script>function toggle(id){const e=document.getElementById(id);e.hidden=!e.hidden}</script></body></html>` })
    })
    await page.goto('https://www.tele2.se/mitt-tele2/fakturor')
    const tele2 = new Tele2Page({ close: async () => {} }, page, {})
    const bundle = JSON.parse((await tele2.collect()).toString('utf8'))
    assert.deepEqual(bundle.invoices.map(i => i.key).sort(), ['9100000011', '9100000012'])
    assert.ok(!opened.includes('/api/pdf/paid'), 'a paid invoice is not fetched')
    assert.ok(!opened.some(p => /betala$|e-faktura|autogiro/.test(p)), 'payment, e-faktura and autogiro are never opened')
  } finally { await browser.close() }
})

test('a PDF handed over as base64 inside a JSON response is kept', async () => {
  const { chromium } = await import('playwright')
  const browser = await chromium.launch({ headless: true })
  try {
    const page = await browser.newPage()
    const pdf = await invoicePdf(invoiceText({ number: '9100000021' }))
    await page.route('https://www.tele2.se/**', route => {
      if (new URL(route.request().url()).pathname === '/api/trpc/downloadInvoice') return route.fulfill({ contentType: 'application/json', body: JSON.stringify({ result: { data: { pdf: pdf.toString('base64') } } }) })
      return route.fulfill({ contentType: 'text/html; charset=utf-8', body: `<html><body><main><h1>Faktura</h1><button onclick="fetch('/api/trpc/downloadInvoice')">Ladda ner fakturan</button></main></body></html>` })
    })
    await page.goto('https://www.tele2.se/mitt-tele2/fakturor')
    const tele2 = new Tele2Page({ close: async () => {} }, page, {})
    const bundle = JSON.parse((await tele2.collect({ stay: true })).toString('utf8'))
    assert.deepEqual(bundle.invoices.map(i => i.key), ['9100000021'])
  } finally { await browser.close() }
})
