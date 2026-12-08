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
