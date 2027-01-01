import { test } from 'node:test'
import assert from 'node:assert/strict'
import { inspectionRequestAllowed, connector, InspectionPage } from './northmill-payment-inspection.mjs'
import { PAYMENT_QUERIES } from './northmill-payments.mjs'
import { chromium } from 'playwright'

test('inspection allows reads and number lookup but refuses every payment mutation', () => {
  assert(inspectionRequestAllowed({ query: 'query Accounts { accounts { id } }' }))
  assert(inspectionRequestAllowed({ operationName: 'bankAccounts_validateNumber', query: PAYMENT_QUERIES.bankAccounts_validateNumber }))
  for (const [operationName, query] of Object.entries(PAYMENT_QUERIES)) {
    if (/^mutation/.test(query) && operationName !== 'bankAccounts_validateNumber') assert.equal(inspectionRequestAllowed({ operationName, query }), false)
  }
  for (const body of [null, [], { query: 'query A { a } mutation Pay { pay }' }, { query: 'mutation Delete { delete }' },
    { query: 'query A { a }', extensions: {} }]) assert.equal(inspectionRequestAllowed(body), false)
})

test('inspection requires one exact bank account and exposes no payment or export action', async () => {
  assert.deepEqual(connector.parseOptions({ accountNumber: '12345678' }), { accountNumber: '12345678' })
  for (const body of [{}, { accountNumber: '12345678', payment: {} }, { accountNumber: '../other' }]) assert.throws(() => connector.parseOptions(body))
  let actions = 0
  const page = new InspectionPage({ status: async () => ({ state: 'accounts', actions: [], canExport: true }), action: async () => { actions++ } })
  assert.equal((await page.status()).canExport, false)
  for (const type of ['export', 'save', 'sign', 'pay']) await assert.rejects(page.action({ type }), /INVALID_ACTION/)
  await page.action({ type: 'navigate', id: 'read-control' })
  assert.equal(actions, 1)
  page.inspected = true
  await assert.rejects(page.action({ type: 'navigate', id: 'read-control' }), /INVALID_ACTION/)
  assert.equal((await page.status()).inspectionReady, true)
})

test('real Chromium: entering the inspection form blocks a native payment mutation', async () => {
  const browser = await chromium.launch()
  try {
    const page = await browser.newPage()
    let forwarded = 0
    await page.route('https://bff-api.web.prod.northmill.tech/**', route => {
      forwarded++
      return route.fulfill({ contentType: 'application/json', headers: { 'Access-Control-Allow-Origin': '*' }, body: JSON.stringify({ data: { accounts: [] } }) })
    })
    await page.route('https://www.northmill.com/**', route => route.fulfill({ contentType: 'text/html', body: route.request().url().includes('pay-and-transfer') ?
      `<div data-testid="CompanyPortalTransactionalAccountPayAndTransfer"><div data-testid="CompanyPortalTransactionalAccountPayAndTransferTopTabsBar"><button>Bankgiro/Plusgiro</button></div><button>Signera</button></div>
      <script>fetch('https://bff-api.web.prod.northmill.tech/graphql?opname=bankAccounts_transferBatches_sign', {method:'POST',headers:{'Content-Type':'application/json'},
      body:JSON.stringify({operationName:'bankAccounts_transferBatches_sign',query:'mutation Pay { pay }',variables:{}})})
      .then(async r=>{document.body.dataset.result=String(r.status);document.body.dataset.answer=await r.text()});
      fetch('https://bff-api.web.prod.northmill.tech/graphql?opname=Accounts', {method:'POST',headers:{'Content-Type':'application/json'},
      body:JSON.stringify({operationName:'Accounts',query:'query Accounts { accounts { id } }',variables:{}})})
      .then(async r=>{document.body.dataset.readStatus=String(r.status)})</script>` : '<p>Statement fixture</p>' }))
    await page.goto('https://www.northmill.com/se/foretag/app/portal/transactional/account/transactions?accountId=fixture')
    const inspection = new InspectionPage({ page, autoExport: async () => Buffer.from('verified-statement') })
    await inspection.autoInspect()
    await page.waitForFunction(() => document.body.dataset.result === '403')
    await page.waitForFunction(() => document.body.dataset.readStatus === '200')
    assert.equal(forwarded, 1)
    assert.match(await page.getAttribute('body', 'data-answer'), /PAYMENT_INSPECTION_READ_ONLY/)
    assert.equal((await inspection.status()).inspectionReady, true)
    await assert.rejects(inspection.action({ type: 'sign' }), /INVALID_ACTION/)
  } finally { await browser.close() }
})
