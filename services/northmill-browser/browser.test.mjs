import { test } from 'node:test'
import assert from 'node:assert/strict'
import { chromium } from 'playwright'
import { BankPage } from './northmill.mjs'

const bank = 'https://www.northmill.com/se/foretag/app/portal/'
const csv = 'Kontonummer,123456\nSaldo,10\nKontohavare,Fixture AB\nOrg. Nr,556677-8899\nPeriod,2026-11-01 - 2026-11-28\n\nBokföringsdag,Beskrivning,Belopp,Saldo,Valuta\n2026-11-28,Fixture,10,10,SEK'
// The fixture bank page links the statement as a data: URL, percent-encoded: no CSV text is ever
// written into page script. (A download is not routed through page.route, so a served file would
// be fetched from the real site.)
const STATEMENT_PAGE = `<button onclick="document.querySelector('#csv').hidden=false">Exportera</button><a id="csv" hidden href="data:text/csv;charset=utf-8,${encodeURIComponent(csv)}" download="statement.csv">CSV/Excel</a>`

test('real Chromium: QR screen, allowed navigation, CSV download and company validation', async () => {
  const browser = await chromium.launch()
  try {
    const page = await browser.newPage({ acceptDownloads: true })
    await page.route('https://www.northmill.com/**', async route => {
      if (route.request().url().includes('/transactions')) {
        return route.fulfill({ contentType: 'text/html; charset=utf-8', body: `<button>Betala</button>${STATEMENT_PAGE}` })
      }
      return route.fulfill({ contentType: 'text/html; charset=utf-8', body: `<div data-testid="PortalLoginView_ScanStepQrCodeQrCodeImage" style="width:250px;height:250px;background:black"></div><button onclick="location.href='${bank}transactional/account/transactions?accountId=fixture'">Visa alla &amp; exportera</button><a href="${bank}transactional/account/pay-and-transfer">Betala</a><button data-testid="LoginCompanyPortalSelectCompanyView_Company0ListItem">Fixture AB 556677-8899</button><button data-testid="LoginCompanyPortalSelectCompanyView_Company1ListItem">Other AB 112233-4455</button>` })
    })
    await page.goto(`${bank}login`)
    const adapter = new BankPage(browser, page, '5566778899')
    const state = await adapter.status()
    assert.equal(state.state, 'login')
    assert(state.actions.some(action => action.label.includes('Fixture AB')))
    assert(!state.actions.some(action => /Other AB|Betala/.test(action.label)))
    const screen = await adapter.screen()
    assert.equal(screen.subarray(1, 4).toString(), 'PNG')
    await assert.rejects(adapter.action({ type: 'navigate', id: 'unknown' }), /BANK_LAYOUT_CHANGED/)
    const link = state.actions.find(action => action.label === 'Visa alla & exportera')
    await adapter.action({ type: 'navigate', id: link.id })
    await page.waitForURL('**/transactions?accountId=fixture')
    assert.equal((await adapter.status()).canExport, true)
    const file = await adapter.action({ type: 'export' })
    assert.equal(file.toString(), csv)
    adapter.organizationNumber = '1122334455'
    await assert.rejects(adapter.action({ type: 'export' }), /COMPANY_MISMATCH/)
    await assert.rejects(adapter.action({ type: 'export', url: 'https://evil.test' }), /INVALID_ACTION/)
  } finally { await browser.close() }
})

test('real Chromium: after BankID the worker walks company, dashboard and transactions to the CSV by itself', async () => {
  const browser = await chromium.launch()
  try {
    const page = await browser.newPage({ acceptDownloads: true })
    const visited = []
    await page.route('https://www.northmill.com/**', async route => {
      const url = new URL(route.request().url())
      visited.push(url.pathname)
      const html = body => route.fulfill({ contentType: 'text/html; charset=utf-8', body })
      if (url.pathname.endsWith('/transactions')) {
        return html(STATEMENT_PAGE)
      }
      if (url.pathname.endsWith('/dashboard')) {
        return html(`<button onclick="location.href='${bank}transactional/account/transactions'">Visa alla &amp; exportera</button><a href="${bank}transactional/account/pay-and-transfer">Betala</a>`)
      }
      // Company selection right after BankID: pick the company, then continue.
      return html(`<button data-testid="LoginCompanyPortalSelectCompanyView_Company0ListItem" onclick="document.querySelector('#go').disabled=false">Other AB 112233-4455</button><button data-testid="LoginCompanyPortalSelectCompanyView_Company1ListItem" onclick="document.querySelector('#go').disabled=false">Fixture AB 556677-8899</button><button id="go" disabled data-testid="LoginCompanyPortalSelectCompanyView_ShowModalButton" onclick="location.href='${bank}home/dashboard'">Fortsätt</button>`)
    })
    await page.goto(`${bank}select-company`)
    const adapter = new BankPage(browser, page, '5566778899')
    const file = await adapter.autoExport()
    assert.equal(file.toString(), csv)
    assert.deepEqual(visited.filter(p => !p.endsWith('select-company')).map(p => p.split('/').pop()), ['dashboard', 'transactions'])
  } finally { await browser.close() }
})

test('real Chromium: automatic export passes over a read label that links to a payment page', async () => {
  const browser = await chromium.launch()
  try {
    const page = await browser.newPage({ acceptDownloads: true })
    const visited = []
    await page.route('https://www.northmill.com/**', async route => {
      const url = new URL(route.request().url())
      visited.push(url.pathname)
      const html = body => route.fulfill({ contentType: 'text/html; charset=utf-8', body })
      if (url.pathname.endsWith('/transactions')) return html(STATEMENT_PAGE)
      if (url.pathname.endsWith('/pay-and-transfer')) return html('<p>Betala</p>')
      // The first "Transaktioner" leads to payments; the approved one comes after it.
      return html(`<a href="${bank}transactional/account/pay-and-transfer">Transaktioner</a><a href="${bank}transactional/account/transactions">Transaktioner</a>`)
    })
    await page.goto(`${bank}home/dashboard`)
    const adapter = new BankPage(browser, page, '5566778899')
    const file = await adapter.autoExport()
    assert.equal(file.toString(), csv)
    assert(!visited.some(p => p.endsWith('/pay-and-transfer')))
  } finally { await browser.close() }
})

test('real Chromium: automatic export refuses to open a payment link', async () => {
  const browser = await chromium.launch()
  try {
    const page = await browser.newPage()
    await page.route('https://www.northmill.com/**', route => route.fulfill({ contentType: 'text/html; charset=utf-8', body: `<a href="${bank}transactional/account/pay-and-transfer">Transaktioner</a>` }))
    await page.goto(`${bank}home/dashboard`)
    const adapter = new BankPage(browser, page, '5566778899')
    await assert.rejects(adapter.openCard(page.locator('a')), { code: 'BANK_LAYOUT_CHANGED' })
    assert(page.url().endsWith('/home/dashboard'))
  } finally { await browser.close() }
})

test('real Chromium: a continue button that opens the company list first', async () => {
  const browser = await chromium.launch()
  try {
    const page = await browser.newPage({ acceptDownloads: true })
    await page.route('https://www.northmill.com/**', async route => {
      const url = new URL(route.request().url())
      const html = body => route.fulfill({ contentType: 'text/html; charset=utf-8', body })
      if (url.pathname.endsWith('/transactions')) {
        return html(STATEMENT_PAGE)
      }
      // The button opens a list; choosing the company goes on to the transactions.
      return html(`<button data-testid="LoginCompanyPortalSelectCompanyView_ShowModalButton" onclick="document.querySelector('#list').hidden=false">Välj företag</button><div id="list" hidden><button data-testid="LoginCompanyPortalSelectCompanyView_Company0ListItem" onclick="location.href='${bank}transactional/account/transactions'">Fixture AB 556677-8899</button></div>`)
    })
    await page.goto(`${bank}select-company`)
    const file = await new BankPage(browser, page, '5566778899').autoExport()
    assert.equal(file.toString(), csv)
  } finally { await browser.close() }
})

test('real Chromium: a company list that shows up while the worker waits is opened, not skipped', async () => {
  const browser = await chromium.launch()
  try {
    const page = await browser.newPage({ acceptDownloads: true })
    await page.route('https://www.northmill.com/**', async route => {
      const url = new URL(route.request().url())
      const html = body => route.fulfill({ contentType: 'text/html; charset=utf-8', body })
      if (url.pathname.endsWith('/transactions')) return html(STATEMENT_PAGE)
      // The list renders only after the worker's first look, during its loading wait.
      return html(`<div id="list"></div><script>setTimeout(() => { document.querySelector('#list').innerHTML = '<button data-testid="LoginCompanyPortalSelectCompanyView_Company0ListItem" onclick="location.href=\\'${bank}transactional/account/transactions\\'">Fixture AB 556677-8899</button>' }, 700)</script>`)
    })
    await page.goto(`${bank}select-company`)
    const file = await new BankPage(browser, page, '5566778899').autoExport()
    assert.equal(file.toString(), csv)
  } finally { await browser.close() }
})

test('a Northmill statement must be the chosen account when one is chosen', async () => {
  const { statementIsAccount } = await import('./northmill.mjs')
  const file = Buffer.from('﻿Kontonummer,9751-6100345\nSaldo,"6345,55",SEK\n')
  assert.equal(statementIsAccount(file, '6100345'), true)
  assert.equal(statementIsAccount(file, '7000001'), false)
  assert.equal(statementIsAccount(file, null), true)
  assert.equal(statementIsAccount(Buffer.from('Saldo,1,SEK\n'), '6100345'), false)
})

test('account cards and the statement account are read from labels and the Kontonummer line', async () => {
  const { accountCards, statementAccount } = await import('./northmill.mjs')
  const actions = new Map([
    ['a', { label: 'Företagskonto 9751-6100345 6 345,55 kr' }],
    ['b', { label: 'Sparkonto 3,10 % 10 000,00 kr' }],
    ['c', { label: 'Kontoutdrag' }], ['d', { label: 'Konton' }], ['e', { label: 'Transaktioner' }],
    ['f', { label: 'Företagskonto 9751-6100345 6 345,55 kr' }],
  ])
  assert.deepEqual(accountCards(actions).map(c => [c.id, c.type, c.number ?? null]), [['a', 'Företagskonto', '6100345'], ['b', 'Sparkonto', null]])
  assert.deepEqual(statementAccount(Buffer.from('﻿Kontonummer,9751-6100345\nSaldo,1,SEK\n')), { clearing: '9751', number: '6100345' })
  assert.equal(statementAccount(Buffer.from('Saldo,1,SEK\n')), null)
})

test('the card for the chosen account: whole numbers only, never a savings card for another account', async () => {
  const { accountCards, chooseAccountCard } = await import('./northmill.mjs')
  const ids = (labels, options) => chooseAccountCard(accountCards(new Map(labels.map((label, i) => [String(i), { label }]))), options)?.id ?? null
  // The savings card first, its rate and balance digits (2, 100000) holding the chosen number.
  const savingsFirst = ['Sparkonto företag 2 % 1 000,00 kr', 'Företagskonto 9751-6100345 6 345,55 kr']
  assert.equal(ids(savingsFirst, { accountNumber: '2100000' }), '1')
  assert.equal(ids(savingsFirst, { accountNumber: '6100345' }), '1')
  assert.equal(ids(savingsFirst, { accountNumber: '97516100345' }), '1')
  assert.equal(ids(savingsFirst, {}), '1')
  assert.equal(ids(savingsFirst, { accountType: 'savings' }), '0')
  // A business card under another name and no number shown: still not the savings card.
  assert.equal(ids(['Sparkonto 3,10 % 10 000,00 kr', 'Transaktionskonto 6 345,55 kr'], { accountNumber: '6100345' }), '1')
  // Only a savings card: nothing to open for another account; no savings card for a savings account.
  assert.equal(ids(['Sparkonto 3,10 % 10 000,00 kr'], { accountNumber: '6100345' }), null)
  assert.equal(ids(['Företagskonto 9751-6100345 6 345,55 kr'], { accountType: 'savings' }), null)
})

test('the statement balance is read from the Saldo line', async () => {
  const { statementBalance } = await import('./northmill.mjs')
  assert.equal(statementBalance(Buffer.from('﻿Kontonummer,9751-6100345\nSaldo,"6345,55",SEK\n')), 6345.55)
  assert.equal(statementBalance(Buffer.from('Saldo,"-1 234,50",SEK\n')), -1234.5)
  assert.equal(statementBalance(Buffer.from('Kontonummer,1\n')), null)
})

test('a savings account is read from its page texts into a Northmill-shaped statement', async () => {
  const { swedishAmount, savingsDetails, savingsStatement, statementBalance, statementAccount } = await import('./northmill.mjs')
  assert.equal(swedishAmount('0,00 kr'), 0)
  assert.equal(swedishAmount('6 345,55 kr'), 6345.55)
  assert.equal(swedishAmount('−1 234,50 kr'), -1234.5)
  const info = savingsDetails('Rörligt sparkonto\nKontoinformation\nSaldo\n0,00 kr\nRänta\n2,00%\nKontoinnehavare\nX AB (556000-1234)\nBankgiro nummer\n463-9399\nOCR\n40000000000017\n')
  assert.deepEqual(info, { bankgiro: '463-9399', ocr: '40000000000017' })
  const file = savingsStatement({ ...info, balance: 0, organizationNumber: '5560001234', rows: [] })
  assert.equal(statementBalance(file), 0)
  assert.equal(statementAccount(file).number, '40000000000017')
})

test('savings rows are read from the page items with dates and signs', async () => {
  const { swedishDate, savingsRowsFrom } = await import('./northmill.mjs')
  assert.equal(swedishDate('03 dec. 2026'), '2026-12-03')
  assert.equal(swedishDate('1 maj 2027'), '2027-05-01')
  const rows = savingsRowsFrom([
    { description: 'uttag', date: '10 dec. 2026', amount: '300,00 kr', balance: '700,00 kr' },
    { description: 'sparande', date: '03 dec. 2026', amount: '1 000,00 kr', balance: '1 000,00 kr' },
  ])
  assert.deepEqual(rows.map(r => [r.date, r.amount, r.balance]), [['2026-12-10', -300, 700], ['2026-12-03', 1000, 1000]])
  assert.deepEqual(savingsRowsFrom([{ description: 'x', date: '??', amount: '1 kr', balance: '1 kr' }]), [])
})

test('real Chromium: clicks only the control that passed the checks, never what took its place', async () => {
  const browser = await chromium.launch()
  try {
    const page = await browser.newPage()
    await page.route('https://www.northmill.com/**', route => route.fulfill({ contentType: 'text/html; charset=utf-8',
      body: '<button id="read" onclick="window.clicked=\'read\'">Transaktioner</button>' }))
    await page.goto(`${bank}feed`)
    const adapter = new BankPage(browser, page, '5566778899')
    await adapter.discover()
    const [action] = adapter.actions.values()
    // The portal re-renders between the check and the click: a payment control now holds the place.
    await page.evaluate(() => { document.querySelector('#read').outerHTML = '<button id="pay" onclick="window.clicked=\'pay\'">Betala</button>' })
    await assert.rejects(adapter.clickApproved(action), /BANK_LAYOUT_CHANGED/)
    assert.equal(await page.evaluate(() => window.clicked ?? null), null)
  } finally { await browser.close() }
})
