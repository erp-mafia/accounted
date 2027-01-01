import test from 'node:test'
import assert from 'node:assert/strict'
import { avanzaInterestRows, amountDigits, allowedAvanzaUrl, readOnlyAvanzaLink, filterAvanzaCsv, sameDeviceLaunchUrl, accountNamesFor, fullHistoryUrl, describeExportUrl, periodCandidates, postPeriodCandidates, jsonKeys, bodyKeys } from './avanza.mjs'
import { Sessions } from './sessions.mjs'

const header = 'Datum;Konto;Typ av transaktion;Värdepapper/beskrivning;Antal;Kurs;Belopp;Courtage;Valuta;ISIN;Resultat'

test('only avanza.se https origins are allowed', () => {
  assert.equal(allowedAvanzaUrl('https://www.avanza.se/min-ekonomi/transaktioner.html'), true)
  assert.equal(allowedAvanzaUrl('http://www.avanza.se/'), false)
  assert.equal(allowedAvanzaUrl('https://avanza.se.evil.example/'), false)
  assert.equal(allowedAvanzaUrl('https://user:pw@www.avanza.se/'), false)
})

test('read-only links cover overview and transactions only', () => {
  assert.equal(readOnlyAvanzaLink('https://www.avanza.se/min-ekonomi/transaktioner.html'), true)
  assert.equal(readOnlyAvanzaLink('https://www.avanza.se/min-ekonomi/oversikt.html'), true)
  assert.equal(readOnlyAvanzaLink('https://www.avanza.se/handla/order.html'), false)
  assert.equal(readOnlyAvanzaLink('https://www.avanza.se/min-ekonomi/overforingar.html'), false)
})

test('CSV keeps only the company account and drops private accounts', () => {
  const csv = [header,
    '2026-11-20;1234567;Insättning;Insättning;-;-;10000;-;SEK;-;-',
    '2026-11-21;9999999;Köp;Privat aktie;10;100;-1000;1;SEK;SE0000000001;-',
    '2026-11-22;1234567;Utdelning;Bolaget AB;5;2;10;-;SEK;SE0000000002;-'].join('\n')
  const out = filterAvanzaCsv(Buffer.from(csv), '1234567').toString()
  assert.equal(out.split('\n').filter(Boolean).length, 3)
  assert.ok(!out.includes('9999999'))
  assert.ok(!out.includes('Privat aktie'))
})

test('CSV with only other accounts is refused, not returned', () => {
  const csv = [header, '2026-11-21;9999999;Köp;Privat;1;1;-1;0;SEK;-;-'].join('\n')
  assert.throws(() => filterAvanzaCsv(Buffer.from(csv), '1234567'), { code: 'COMPANY_MISMATCH' })
})

test('non-Avanza files and missing account numbers are refused', () => {
  assert.throws(() => filterAvanzaCsv(Buffer.from('Kontonummer,1\n'), '1234567'), { code: 'INVALID_BANK_FILE' })
  assert.throws(() => filterAvanzaCsv(Buffer.from(header + '\n'), ''), { code: 'ACCOUNT_NUMBER_REQUIRED' })
})

test('sessions route to the requested bank and keep one bank per owner', async () => {
  const opened = []
  const fake = name => ({ open: async (org, options) => { opened.push([name, org, options]); return { close: async () => {} } } })
  const sessions = new Sessions({ northmill: fake('northmill'), avanza: fake('avanza') })
  const owner = '00000000-0000-0000-0000-000000000001:00000000-0000-0000-0000-000000000002'
  const row = await sessions.create(owner, '5560001234', 'avanza', { accountNumber: '1234567' })
  assert.equal(row.bank, 'avanza')
  await sessions.rows.get(row.id).opening
  assert.deepEqual(opened, [['avanza', '5560001234', { accountNumber: '1234567' }]])
  await assert.rejects(sessions.create(owner, '5560001234', 'northmill'), { code: 'SESSION_ACTIVE' })
  await assert.rejects(sessions.create(owner, '5560001234', 'toString'), { code: 'UNKNOWN_BANK' })
  await sessions.close()
})

test('same-device launch URL is rebuilt from the token alone', () => {
  const token = '0b8b1c3e-1111-4222-8333-944455556666'
  assert.equal(sameDeviceLaunchUrl(`bankid:///?autostarttoken=${token}&redirect=null`), `bankid:///?autostarttoken=${token}&redirect=null`)
  assert.equal(sameDeviceLaunchUrl(`bankid:///?autostarttoken=${token.toUpperCase()}&redirect=https://evil.test`), `bankid:///?autostarttoken=${token}&redirect=null`)
  assert.equal(sameDeviceLaunchUrl('bankid:///?autostarttoken=not-a-token'), null)
  assert.equal(sameDeviceLaunchUrl('https://www.avanza.se/'), null)
  assert.equal(sameDeviceLaunchUrl(`javascript:alert(1)//bankid:///?autostarttoken=${token}`), null)
})

test('rows are matched by the depå name Avanza shows, not other accounts', () => {
  const overview = { categories: [{ accounts: [
    { id: '111', number: '9999999', name: { defaultName: 'Barn KF', userDefinedName: 'Barn KF' } },
    { id: '222', number: '3100456', name: { defaultName: 'Kapitalförsäkring', userDefinedName: 'Exempel Depå' } },
  ] }] }
  const names = accountNamesFor(overview, '3100456')
  assert.deepEqual(names.sort(), ['exempel depå', 'kapitalförsäkring'])
  const csv = [header,
    '2026-11-30;Exempel Depå;Utlåningsränta;-;-;-;-0,85;-;SEK;-;-',
    '2026-11-30;Barn KF;Utlåningsränta;-;-;-;-12,20;-;SEK;-;-'].join('\n')
  const out = filterAvanzaCsv(Buffer.from(csv), '3100456', names).toString()
  assert.ok(out.includes('Exempel Depå (3100456)'))
  assert.ok(!out.includes('Barn'))
})

test('without known names only the account number matches', () => {
  const csv = [header, '2026-11-30;Exempel Depå;Utlåningsränta;-;-;-;-0,85;-;SEK;-;-'].join('\n')
  assert.throws(() => filterAvanzaCsv(Buffer.from(csv), '3100456', []), { code: 'COMPANY_MISMATCH' })
})

test('full history moves only the start date of a dated avanza.se export', () => {
  const plan = fullHistoryUrl('https://www.avanza.se/_api/transactions/export/transactions?from=2025-12-01&to=2026-12-01&includeInstrumentsWithNoOrderbook=false')
  const url = new URL(plan.url)
  assert.equal(url.searchParams.get('from'), '2000-01-01')
  assert.equal(url.searchParams.get('to'), '2026-12-01')
  assert.equal(url.searchParams.get('includeInstrumentsWithNoOrderbook'), 'false')
  assert.equal(fullHistoryUrl('blob:https://www.avanza.se/3f1c'), null)
  assert.equal(fullHistoryUrl('https://evil.test/export?from=2025-01-01'), null)
  assert.equal(fullHistoryUrl('https://www.avanza.se/_api/export?account=1'), null)
})

test('incremental fetch moves the start date to the given day', () => {
  const plan = fullHistoryUrl('https://www.avanza.se/_api/x?from=2025-12-01&to=2026-12-01', '2026-11-29')
  assert.equal(new URL(plan.url).searchParams.get('from'), '2026-11-29')
})

test('export log names host, path and parameter keys only', () => {
  const d = describeExportUrl('https://www.avanza.se/_api/transactions/export/3100456?from=2025-12-01&token=secret')
  assert.deepEqual(d, { kind: 'https', host: 'www.avanza.se', path: '/_api/transactions/export/<n>', params: ['from', 'token'] })
  assert.ok(!JSON.stringify(d).includes('secret'))
  assert.deepEqual(describeExportUrl('blob:https://www.avanza.se/x'), { kind: 'blob' })
})

test('a bare export gets the period spellings tried, only on avanza.se', () => {
  const list = periodCandidates('https://www.avanza.se/_api/transactions/export/csv', '2000-01-01', '2026-12-01')
  assert.deepEqual(list.map(c => c.params), [['from', 'to'], ['fromDate', 'toDate'], ['startDate', 'endDate']])
  assert.equal(new URL(list[0].url).searchParams.get('from'), '2000-01-01')
  assert.equal(new URL(list[0].url).pathname, '/_api/transactions/export/csv')
  assert.deepEqual(periodCandidates('https://evil.test/_api/transactions/export/csv', '2000-01-01', '2026-12-01'), [])
})

test('a POST export gets its period moved and keeps its other filters', () => {
  const req = { url: 'https://www.avanza.se/_api/transactions/export/csv', method: 'POST',
    body: JSON.stringify({ filter: { fromDate: '2025-12-01', toDate: '2026-12-01', accountIds: ['a1'] } }) }
  const [c] = postPeriodCandidates(req, '2000-01-01', '2026-12-02')
  assert.deepEqual(c.body, { filter: { fromDate: '2000-01-01', toDate: '2026-12-02', accountIds: ['a1'] } })
  assert.deepEqual(c.params.sort(), ['fromDate', 'toDate'])
  assert.deepEqual(jsonKeys(req.body), ['filter', 'filter.fromDate', 'filter.toDate', 'filter.accountIds'])
  assert.deepEqual(postPeriodCandidates({ ...req, url: 'https://evil.test/x' }, '2000-01-01', '2026-12-02'), [])
})

test('a form POST export gets its period moved and logs only field names', () => {
  const req = { url: 'https://www.avanza.se/_api/transactions/export/csv', method: 'POST', contentType: 'application/x-www-form-urlencoded',
    body: 'from=2025-12-01&to=2026-12-01&accounts=a1' }
  const [c] = postPeriodCandidates(req, '2000-01-01', '2026-12-02')
  assert.equal(c.form, true)
  assert.equal(new URLSearchParams(c.body).get('from'), '2000-01-01')
  assert.equal(new URLSearchParams(c.body).get('to'), '2026-12-02')
  assert.equal(new URLSearchParams(c.body).get('accounts'), 'a1')
  assert.deepEqual(bodyKeys(req.body, req.contentType), ['from', 'to', 'accounts'])
})

test('an incremental fetch keeps rows from its start date on; nothing new is counted as zero', async () => {
  const { rowsFrom, dataRows } = await import('./avanza.mjs')
  const csv = Buffer.from(`${header}\n2026-11-30;3100456;Utlåningsränta;-;-;-;-0,85;-;SEK;-;-\n2026-10-30;3100456;Utlåningsränta;-;-;-;-1,7;-;SEK;-;-\n`)
  assert.equal(dataRows(rowsFrom(csv, '2026-11-29')), 1)
  assert.equal(dataRows(rowsFrom(csv, '2026-12-01')), 0)
  assert.equal(dataRows(csv), 2)
})

test('the balance comes from the overview node of the depå number only', async () => {
  const { accountBalanceFor } = await import('./avanza.mjs')
  const overview = { accounts: [
    { id: 'a1', number: '1111111', name: { defaultName: 'Privat' }, balance: { value: 99, unit: 'SEK' } },
    { id: 'a2', number: '3100456', name: { defaultName: 'Exempel Depå' }, balance: { value: 1234.5, unit: 'SEK' } },
  ] }
  assert.equal(accountBalanceFor(overview, '3100456'), 1234.5)
  assert.equal(accountBalanceFor({ accounts: [{ number: '3100456', balance: 12 }] }, '3100456'), 12)
  assert.equal(accountBalanceFor({ accounts: [{ number: '3100456' }] }, '3100456'), null)
  assert.equal(accountBalanceFor(overview, ''), null)
})

test('adding an account lists only the overview accounts that name the company', async () => {
  const { overviewAccounts } = await import('./avanza.mjs')
  const overview = { categories: [{ accounts: [
    { id: 'a1', number: '1111111', name: { defaultName: 'ISK', userDefinedName: 'Privat ISK' }, type: 'INVESTERINGSSPARKONTO' },
    { id: 'a2', number: '3100456', name: { defaultName: 'Kapitalförsäkring', userDefinedName: 'Exempel Depå' }, type: 'KAPITALFORSAKRING',
      owner: { organizationNumber: '556000-1234' } },
  ] }] }
  const accounts = overviewAccounts(overview, '5560001234')
  assert.deepEqual(accounts.filter(a => a.company).map(a => [a.number, a.name, a.type]), [['3100456', 'Exempel Depå', 'KAPITALFORSAKRING']])
  assert.equal(accounts.length, 2)
})

test('the overview shape keeps keys, booleans and codes, never names, numbers or amounts', async () => {
  const { overviewShape } = await import('./avanza.mjs')
  const overview = { accounts: [{ id: 'a1', number: '3100456', name: { userDefinedName: 'Exempel Depå' }, type: 'KAPITALFORSAKRING', owner: true,
    balance: { value: 1234.5, unit: 'SEK' }, holder: '556000-1234' }] }
  const shape = overviewShape(overview, '5560001234')
  const text = JSON.stringify(shape)
  assert.ok(!text.includes('Exempel') && !text.includes('3100456') && !text.includes('1234') && !text.includes('559163'))
  assert.equal(shape.accounts[0].holdsOrganizationNumber, true)
  assert.equal(shape.accounts[0].shape.type, 'KAPITALFORSAKRING')
  assert.equal(shape.accounts[0].shape.owner, true)
  assert.equal(shape.accounts[0].shape.balance.unit, 'SEK')
})

test('discover takes no account number', async () => {
  const { connector } = await import('./avanza.mjs')
  assert.deepEqual(connector.parseOptions({ discover: true }), { discover: true })
  assert.throws(() => connector.parseOptions({ discover: true, accountNumber: '3100456' }), /INVALID_ACTION/)
  assert.throws(() => connector.parseOptions({ discover: false }), /INVALID_ACTION/)
  assert.deepEqual(connector.parseOptions({ accountNumber: '3100456' }), { accountNumber: '3100456' })
})

test('a company account is known by its fullmakt line', async () => {
  const { fullmaktHolder, sameCompanyName } = await import('./avanza.mjs')
  assert.equal(fullmaktHolder('Behörighet\nFullmakt\nFör Exempel IT AB\nKredit'), 'Exempel IT AB')
  assert.equal(fullmaktHolder('Behörighet\nFullmakt\tFör Exempel IT AB'), 'Exempel IT AB')
  assert.equal(fullmaktHolder('Kontotyp\nAktie- & fondkonto\nKategori\nBuffert Exempel IT AB'), null)
  assert.equal(sameCompanyName('Exempel IT AB', 'exempel it ab'), true)
  assert.equal(sameCompanyName('Exempel IT AB', 'Exempel IT Aktiebolag'), true)
  assert.equal(sameCompanyName('Exempel IT AB', 'Exempel Bygg AB'), false)
  assert.equal(sameCompanyName('AB', 'AB'), false)
})

test('discover takes the company name', async () => {
  const { connector } = await import('./avanza.mjs')
  assert.deepEqual(connector.parseOptions({ discover: true, companyName: ' Exempel IT AB ' }), { discover: true, companyName: 'Exempel IT AB' })
  assert.throws(() => connector.parseOptions({ discover: true, companyName: '' }), /INVALID_ACTION/)
  assert.throws(() => connector.parseOptions({ discover: true, companyName: 5 }), /INVALID_ACTION/)
})

test('a fullmakt name may carry the organisation number', async () => {
  const { sameCompanyName, textShape } = await import('./avanza.mjs')
  assert.equal(sameCompanyName('Exempel IT AB (556677-8899)', 'Exempel IT AB'), true)
  assert.equal(sameCompanyName('Exempel IT AB', 'Exempel IT AB'), true)
  assert.equal(textShape('Ab 12-3'), 'xx 99-9')
})

test('accounts the company already has are known, with or without clearing number', async () => {
  const { knownAccount, connector } = await import('./avanza.mjs')
  assert.equal(knownAccount('1234567', ['1234567']), true)
  assert.equal(knownAccount('95531234567', ['1234567']), true)
  assert.equal(knownAccount('1234567', ['95531234567']), true)
  assert.equal(knownAccount('7654321', ['1234567']), false)
  assert.equal(knownAccount('1234567', []), false)
  assert.deepEqual(connector.parseOptions({ discover: true, knownAccounts: ['1234567'] }), { discover: true, knownAccounts: ['1234567'] })
  assert.throws(() => connector.parseOptions({ discover: true, knownAccounts: ['12a'] }), /INVALID_ACTION/)
  assert.throws(() => connector.parseOptions({ discover: true, knownAccounts: '1234567' }), /INVALID_ACTION/)
})

test('the attorneys answer names the accounts the company owns', async () => {
  const { attorneyAccounts } = await import('./avanza.mjs')
  const accounts = [
    { number: '1111111', id: '101', urlParameterId: 'aaaa1', type: 'AKTIEFONDKONTO' },
    { number: '2222222', id: '102', urlParameterId: 'bbbb2', type: 'KAPITALFORSAKRING' },
    { number: '3333333', id: '103', urlParameterId: 'cccc3', type: 'INVESTERINGSSPARKONTO' },
  ]
  const json = {
    accounts: [
      { id: '101', urlParameterId: 'aaaa1', attorneyInfo: { ownerName: 'Exempel IT AB', isGrantorView: false, hasAttorneys: true } },
      { id: '102', urlParameterId: 'bbbb2', attorneyInfo: { ownerName: 'EXEMPEL IT AKTIEBOLAG' } },
      { id: '103', urlParameterId: 'cccc3', attorneyInfo: { ownerName: 'Anna Person' } },
    ],
    // A category named like the company must not make its accounts the company's.
    categories: [{ id: 'c1', name: 'Exempel IT AB', accountIds: ['101', '102', '103'] }],
  }
  assert.deepEqual(attorneyAccounts(json, 'Exempel IT AB', accounts).map(a => a.number), ['1111111', '2222222'])
  assert.deepEqual(attorneyAccounts(json, 'Annat AB', accounts), [])
  assert.equal(attorneyAccounts({ categories: [] }, 'Exempel IT AB', accounts), null)
})

test('an account choice names its kind', async () => {
  const { avanzaTypeLabel } = await import('./avanza.mjs')
  assert.equal(avanzaTypeLabel('AKTIEFONDKONTO'), 'depå')
  assert.equal(avanzaTypeLabel('KAPITALFORSAKRING'), 'kapitalförsäkring')
  assert.equal(avanzaTypeLabel('NYTT'), 'konto')
})

test('a nota is offered for the depå rows Avanza gives one, newest first, from the fetch start', async () => {
  const { avanzaNotes, noteUrl } = await import('./avanza.mjs')
  const t = (over) => ({ account: { id: '1234567' }, type: 'BUY', noteId: '1700000001', date: '2026-12-03T00:00:00', amount: { value: -500, unit: 'SEK' }, description: '', instrumentName: 'Exempel AB', ...over })
  const notes = avanzaNotes({ transactions: [
    t({}), t({ type: 'DIVIDEND', noteId: 'T_1700000002', date: '2026-12-10T00:00:00', amount: { value: 12.5, unit: 'SEK' }, description: 'Utdelning Exempel' }),
    t({ type: 'WITHDRAW', noteId: null }), t({ account: { id: '7654321' } }), t({ date: '2026-11-01T00:00:00' }), t({ noteId: '../x' }), t({ cancelled: true }),
  ] }, '1234567', '2026-12-01')
  assert.deepEqual(notes.map(n => [n.noteId, n.date, n.amount, n.description]), [['T_1700000002', '2026-12-10', 12.5, 'Utdelning Exempel'], ['1700000001', '2026-12-03', -500, 'Exempel AB']])
  assert.equal(noteUrl({ accountId: '1234567', noteId: 'T_1700000002' }), '/_api/contract-notes/documents/bcdefgh/T_1700000002/note.pdf')
})

test('interest rows of the depå get an id per day and amount; other accounts, types and days do not', () => {
  const list = { transactions: [
    { account: { id: '1234567' }, type: 'INTEREST', date: '2026-11-30T00:00:00', amount: { value: -0.85, unit: 'SEK' }, description: '' },
    { account: { id: '1234567' }, type: 'INTEREST', date: '2026-10-30T00:00:00', amount: { value: -1.7, unit: 'SEK' } },
    { account: { id: '1234567' }, type: 'INTEREST', date: '2026-09-30T00:00:00', amount: { value: -7.04, unit: 'SEK' } },
    { account: { id: '1234567' }, type: 'WITHDRAW', date: '2026-11-30T00:00:00', amount: { value: -100, unit: 'SEK' } },
    { account: { id: '7654321' }, type: 'INTEREST', date: '2026-11-30T00:00:00', amount: { value: -12.2, unit: 'SEK' } },
    { account: { id: '1234567' }, type: 'INTEREST', date: '2026-11-29T00:00:00', amount: { value: -3, unit: 'SEK' }, cancelled: true },
  ] }
  const rows = avanzaInterestRows(list, '1234567', '2026-10-01')
  assert.deepEqual(rows.map(r => [r.date, r.amount, r.noteId, r.description]), [
    ['2026-11-30', -0.85, 'interest_20261130_85', 'Utlåningsränta'],
    ['2026-10-30', -1.7, 'interest_20261030_170', 'Utlåningsränta'],
  ])
  assert.deepEqual(avanzaInterestRows(null, '1234567', '2026-01-01'), [])
})

test("an amount is written as Avanza's list writes it, without spaces or sign", () => {
  assert.equal(amountDigits(-0.85), '0,85')
  assert.equal(amountDigits(-11099.44), '11099,44')
  assert.equal(amountDigits(7.5), '7,50')
})
