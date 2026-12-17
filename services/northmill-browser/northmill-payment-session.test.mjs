import { test } from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter, once } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { NativePaymentPage, connector } from './northmill-payment-session.mjs'
import { Sessions } from './sessions.mjs'
import { createServer } from './server.mjs'
const company = '11111111-1111-4111-8111-111111111111', order = '22222222-2222-4222-8222-222222222222'
const input = () => ({ accountNumber: '1234567', sourceClearing: '9751', destination: null, intent: { companyId: company, orderId: order,
  organizationNumber: '5566778899', accountId: 'unbound', amountOre: 1000, executionDate: '2030-01-15',
  debtorMapping: { cashAccountId: '33333333-3333-4333-8333-333333333333', ledgerAccount: '1930' },
  payee: { type: 'bank_account', clearing: '1234', account: '1234567', name: 'Recipient' }, reference: { type: 'message', value: 'Fixture transfer' } } })
test('native session options bind one order and refuse arbitrary bank context', () => {
  assert.equal(connector.parseOptions(input()).paymentOrderId, order)
  for (const body of [{ ...input(), sourceClearing: 'bad' }, { ...input(), accountNumber: '../secret' }, { ...input(), destination: { accountId: 'injected' } },
    { ...input(), token: 'injected' }, { ...input(), intent: { ...input().intent, accountId: 'other' } }]) assert.throws(() => connector.parseOptions(body))
})
test('header capture accepts only authenticated bank reads and never reveals credentials in status', async t => {
  const root = await mkdtemp(join(tmpdir(), 'northmill-session-')); t.after(() => rm(root, { recursive: true, force: true }))
  const page = new EventEmitter()
  const native = new NativePaymentPage({ page, status: async () => ({ state: 'login', canExport: true }) }, connector.parseOptions(input()), root)
  const emit = (query, url = 'https://bff-api.web.prod.northmill.tech/graphql?opname=Accounts') => page.emit('request', {
    postDataJSON: () => ({ operationName: 'Accounts', query }), method: () => 'POST', url: () => url, headers: () => ({ authorization: 'Bearer PRIVATE' }),
  })
  emit('mutation Accounts { pay }'); emit('query Accounts { list }', 'https://evil.test/graphql?opname=Accounts')
  assert.equal(native.headers, null)
  emit('query Accounts { list }')
  assert.equal(native.headers.authorization, 'Bearer PRIVATE')
  assert.deepEqual(await native.status(), { state: 'login', canExport: false })
  assert(!JSON.stringify(await native.status()).includes('PRIVATE'))
  await assert.rejects(native.payment({ operation: 'create', orderId: order }), /PAYMENT_NOT_READY/)
})
test('HTTP payment operations require the private token, original company, owner and order', async () => {
  const owner = `${company}:44444444-4444-4444-8444-444444444444`, token = 'a'.repeat(40), calls = []
  const sessions = new Sessions({ 'northmill-payment': { open: async () => ({ status: async () => ({ state: 'accounts', canExport: false }),
    payment: async body => { calls.push(body); return { orderId: order, state: 'draft_created' } }, close: async () => {} }) } })
  const server = createServer(sessions, token); server.listen(0, '127.0.0.1'); await once(server, 'listening')
  const url = `http://127.0.0.1:${server.address().port}`
  const call = (path, body, sessionOwner = owner) => fetch(url + path, { method: 'POST', headers: { Authorization: `Bearer ${token}`, 'X-Session-Owner': sessionOwner }, body: JSON.stringify(body) })
  try {
    const start = { organizationNumber: '5566778899', bank: 'northmill-payment', ...input() }
    const foreign = { ...start, intent: { ...input().intent, companyId: '55555555-5555-4555-8555-555555555555' } }
    assert.equal((await call('/sessions', foreign)).status, 400)
    const response = await call('/sessions', start); assert.equal(response.status, 201)
    const { id } = await response.json(); await sessions.get(id, owner).opening
    assert.equal((await call(`/sessions/${id}/payment`, { operation: 'state', orderId: order }, owner.replace('44444444', '66666666'))).status, 404)
    assert.equal(calls.length, 0)
    assert.equal((await call(`/sessions/${id}/payment`, { operation: 'state', orderId: order })).status, 200)
    assert.equal(calls.length, 1)
    const another = { ...start, intent: { ...start.intent, orderId: '77777777-7777-4777-8777-777777777777' } }
    assert.equal((await call('/sessions', another)).status, 409)
  } finally { await sessions.close(); await new Promise(resolve => server.close(resolve)) }
})

test('an idle login takes the next payment of the same company, never mid-signature or across companies', () => {
  const targets = []
  const page = Object.assign(new EventEmitter(), {})
  const native = new NativePaymentPage({ page, retarget: options => targets.push(options.accountNumber) }, connector.parseOptions(input()), '/unused')
  const next = connector.parseOptions({ ...input(), accountNumber: '7654321', intent: { ...input().intent, orderId: '77777777-7777-4777-8777-777777777777' } })
  for (const state of ['awaiting_signature', 'create_unknown', 'sign_unknown']) {
    native.job = { public: () => ({ state }) }
    assert.equal(native.handOver(next), false)
    assert(native.job)
  }
  native.job = { public: () => ({ state: 'accepted' }) }
  assert.equal(native.handOver({ ...next, intent: { ...next.intent, companyId: '55555555-5555-4555-8555-555555555555' } }), false)
  assert.equal(native.handOver({ ...next, intent: { ...next.intent, organizationNumber: '5566778898' } }), false)
  assert.deepEqual(targets, [])
  assert.equal(native.handOver(next), true)
  assert.equal(native.job, null); assert.equal(native.handedOver, true); assert.equal(native.options, next); assert.deepEqual(targets, ['7654321'])
})
test('a handed over login returns to the start page and reports an expired one', async () => {
  const steps = []
  const page = Object.assign(new EventEmitter(), { unroute: async () => steps.push('unroute') })
  const native = new NativePaymentPage({ page, retarget() {}, toStart: async () => steps.push('start'), autoExport: async () => null }, connector.parseOptions(input()), '/unused')
  await assert.rejects(native.autoInspect(), { code: 'BANK_LAYOUT_CHANGED' }); assert.deepEqual(steps, [])
  native.job = { public: () => ({ state: 'accepted' }) }
  assert.equal(native.handOver(connector.parseOptions(input())), true)
  await assert.rejects(native.autoInspect(), { code: 'BANK_AUTHENTICATION_REQUIRED' }); assert.deepEqual(steps, ['unroute', 'start'])
})

test('real Chromium: savings readiness observes the native withdrawal context and blocks UI mutations', async t => {
  const { chromium } = await import('playwright')
  const { SAVINGS_WITHDRAW_READ } = await import('./northmill-native-documents.mjs')
  const { savingsToday } = await import('./northmill-savings-job.mjs')
  const browser = await chromium.launch(); t.after(() => browser.close())
  const root = await mkdtemp(join(tmpdir(), 'northmill-savings-session-')); t.after(() => rm(root, { force: true, recursive: true }))
  const data = { transferMethods: ['SwedishBankAccount'], withdrawalAccount: { number: '9751-7654321', bankName: 'Fixture bank' }, balance: { available: { amount: 25, currencyCode: 'SEK' } } }
  const options = { ...input(), accountType: 'savings', accountNumber: '1234567890', destination: { number: '7654321', clearing: '9751', savings: false }, intent: { ...input().intent,
    executionDate: savingsToday(), payee: { type: 'internal_account', accountId: 'unbound-destination', name: 'Own business', mapping: { cashAccountId: '55555555-5555-4555-8555-555555555555', ledgerAccount: '1931' } } } }
  const page = await browser.newPage(); let forwardedWrites = 0
  await page.route('https://bff-api.web.prod.northmill.tech/**', route => {
    if (route.request().method() === 'OPTIONS') return route.fulfill({ status: 204, headers: { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': '*' } })
    const body = route.request().postDataJSON()
    if (/^\s*mutation/.test(body.query)) forwardedWrites++
    return route.fulfill({ contentType: 'application/json', headers: { 'Access-Control-Allow-Origin': '*' }, body: JSON.stringify({ data: { data } }) })
  })
  await page.route('https://www.northmill.com/**', route => route.fulfill({ contentType: 'text/html', body: route.request().url().includes('/withdraw') ? `<script>
    fetch('https://bff-api.web.prod.northmill.tech/graphql?opname=B2b_savingsFeature_withdrawScreenData',{method:'POST',headers:{'Content-Type':'application/json','Authorization':'Bearer FIXTURE'},body:JSON.stringify(${JSON.stringify({ operationName: 'B2b_savingsFeature_withdrawScreenData', query: SAVINGS_WITHDRAW_READ, variables: { accountId: 'native-savings' } })})});
    fetch('https://bff-api.web.prod.northmill.tech/graphql?opname=Pay',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({operationName:'Pay',query:'mutation Pay { pay }',variables:{}})}).then(r=>document.body.dataset.writeStatus=String(r.status));
    </script><body>Fixture withdrawal</body>` : '<body>Verified statement fixture</body>' }))
  await page.goto('https://www.northmill.com/se/foretag/app/portal/savings?accountId=native-savings')
  const native = new NativePaymentPage({ page, autoExport: async () => Buffer.from('verified savings statement') }, connector.parseOptions(options), root)
  await native.autoInspect()
  await page.waitForFunction(() => document.body.dataset.writeStatus === '403')
  assert.equal((await native.status()).paymentReady, true)
  assert.equal((await native.status()).payment.flow, 'savings_withdrawal')
  assert.equal(native.job.intent.accountId, 'native-savings')
  assert.equal(native.job.intent.payee.mapping.cashAccountId, options.intent.payee.mapping.cashAccountId)
  assert.equal(native.job.intent.payee.account, '7654321')
  assert.equal(forwardedWrites, 0)
  assert.equal(native.job.gate.transactionId, null)
})

test('several payments from one account share a login, and a withdrawal or a repeated payment never does', () => {
  const second = { ...input().intent, orderId: '77777777-7777-4777-8777-777777777777' }, more = [{ intent: second, destination: null }]
  const options = connector.parseOptions({ ...input(), more })
  assert.equal(options.paymentOrderId, `${order},${second.orderId}`); assert.equal(options.paymentAttempt, '1,1')
  for (const body of [{ ...input(), more: [] }, { ...input(), more: [{ intent: input().intent }] }, { ...input(), accountType: 'savings', more },
    { ...input(), more: [{ intent: { ...second, companyId: '55555555-5555-4555-8555-555555555555' } }] }, { ...input(), more: [{ intent: second, accountNumber: '1' }] },
    { ...input(), more: Array.from({ length: 20 }, (_, i) => ({ intent: { ...second, orderId: `77777777-7777-4777-8777-7777777777${String(i).padStart(2, '0')}` } })) }]) assert.throws(() => connector.parseOptions(body))
})
test('a signed login is closed after its grace and never while the signature is awaited', async () => {
  const native = new NativePaymentPage({ page: new EventEmitter() }, connector.parseOptions(input()), '/unused')
  let state = 'awaiting_signature', polls = 0
  const job = orderId => ({ intent: { orderId }, gate: { retrieveToken: 'x', signStarted: true }, poll: async () => { polls++ }, public: () => ({ orderId, state, challenge: { qrData: 'secret' } }) })
  native.job = job('a'); native.others = [job('b')]
  assert.equal(await native.followSigning(0), false); assert.equal(polls, 1); assert.deepEqual(native.results(), {})
  state = 'accepted'
  assert.equal(await native.followSigning(1000), false); assert.equal(await native.followSigning(22_000), true); assert.equal(polls, 1)
  assert.deepEqual(native.results(), { a: { orderId: 'a', state, challenge: null }, b: { orderId: 'b', state, challenge: null } })
  native.job.gate.retrieveToken = null; native.others = []
  assert.equal(await native.followSigning(99_000), false)
})

test('details are read for the business accounts the payment list bound, and for a Sparkonto by its OCR', async () => {
  const native = new NativePaymentPage({ page: new EventEmitter() }, connector.parseOptions(input()), '/unused')
  const business = '33333333-3333-4333-8333-333333333333', other = '55555555-5555-4555-8555-555555555555', savings = '66666666-6666-4666-8666-666666666666'
  // The statement lists the number without its clearing, which the bank's own account list never matched.
  native.options = { sync: { statements: [{ cashAccountId: business, number: '1234567', savings: false }, { cashAccountId: savings, number: '1234567890', savings: true }] } }
  native.bound = [{ cashAccountId: business, accountId: 'native-business' }, { cashAccountId: other, accountId: 'native-other' }]
  const asked = []
  native.execute = async (operation, _query, variables) => {
    asked.push([operation, variables.accountId, variables.productType])
    if (operation === 'B2b_businessAccount_getMyAccountsForInternalTransfer') return { data: { data: [
      { accountId: 'native-savings', accountNumber: '9751-1111111', ocrNumber: '1234 567 890', iban: 'SE00 9750 0000 0000 0000 0001' }, { accountId: 'native-business', accountNumber: '9751-1234567', ocrNumber: null, iban: 'not an iban' }] } }
    if (operation === 'b2b_shared_accountTransactions') return { data: { screen: { items: [{ props: { leading: { title: 'Fixture payee', description: '11 dec. 2026' },
      onPress: { params: { transactionId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', transactionType: 'OtherClientTransfer', amount: -100 } } } }], metadata: { hasMoreItems: false } } } }
    if (operation === 'b2b_shared_transactionDetailsModalContent') return { data: { screen: { content: { type: 'View', props: { children: [{ type: 'ListDetailsSummaryItem', props: { label: 'Bankgironummer', text: '999-0003' } }] } } } } }
    return { data: { data: { transactionRequests: [], hasNextPage: false } } }
  }
  await native.readDetails()
  // The outgoing row's detail view: where the money went.
  assert.deepEqual(native.detailsReport().accounts.map(a => a.transactions[0].facts), [[{ label: 'Bankgironummer', text: '999-0003' }], [{ label: 'Bankgironummer', text: '999-0003' }]])
  assert.deepEqual(native.details.accounts.map(a => [a.cashAccountId, a.transactions.length, a.completed.length]), [[business, 1, 0], [savings, 1, 0]])
  const lists = asked.filter(([operation]) => operation === 'b2b_shared_accountTransactions').map(([, accountId, productType]) => [accountId, productType])
  assert.deepEqual(lists, [['native-business', 'transactional'], ['native-savings', 'savings']])
  // A Sparkonto makes no payments: its list of executed ones is never asked for.
  assert(!asked.some(([operation, accountId]) => !['b2b_shared_accountTransactions', 'b2b_shared_transactionDetailsModalContent'].includes(operation) && accountId === 'native-savings'))
  assert(!asked.some(([, accountId]) => accountId === 'native-other'))
  assert(!/native-(business|savings)/.test(JSON.stringify(native.detailsReport())))
  // The IBAN as stored, and none where the bank's is not one.
  assert.deepEqual(native.detailsReport().accounts.map(a => a.iban), [null, 'SE0097500000000000000001'])
})
