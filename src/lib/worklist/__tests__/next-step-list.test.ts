import { describe, expect, it } from 'vitest'
import { buildToBookRows, type ToBookBankRow, type ToBookDocument, type ToBookSuggestionSources } from '@/lib/bookkeeping/to-book'
import { makeItem, reading } from '@/lib/inkorg/__tests__/fixtures'
import type { InkorgItem } from '@/lib/inkorg/items'
import {
  buildNextStepList,
  documentPlace,
  foldMembers,
  foldPreviousSystem,
  exactTransactionIds,
  NEXT_STEP_GROUPS,
  type NextStepList,
  type NextStepSources,
} from '../next-step-list'
import type { SupplierInvoiceAttestDue } from '../types'

const TODAY = '2026-12-16'

function bank(id: string, overrides: Partial<ToBookBankRow> = {}): ToBookBankRow {
  return { id, date: '2026-12-10', description: `Rad ${id}`, amount: -100, currency: 'SEK', cash_account_id: 'ca-1', document_id: null, ...overrides }
}

/** A document row of Att bokföra's list, as use-to-book-rows reads it off its item. */
function documentOf(item: InkorgItem): ToBookDocument {
  return { id: item.id, name: item.id, date: '2026-12-01', amount: 250, currency: 'SEK', bankMatchTransactionId: null, kind: null }
}

function sources(overrides: Partial<NextStepSources> & {
  bankRows?: ToBookBankRow[]
  items?: InkorgItem[]
  suggestions?: ToBookSuggestionSources
} = {}): NextStepSources {
  const bankRows = overrides.bankRows ?? []
  const items = overrides.items ?? []
  const documents = items.filter((item) => item.status !== 'processing').map(documentOf)
  return {
    toBook: overrides.toBook ?? buildToBookRows(bankRows, documents, [], overrides.suggestions ?? {}),
    bankRows,
    inboxItems: items,
    missingUnderlag: overrides.missingUnderlag ?? new Set(),
    onTheWay: overrides.onTheWay ?? new Set(),
    exact: overrides.exact ?? new Set(),
    supplierInvoices: overrides.supplierInvoices ?? [],
    attests: overrides.attests,
    questions: overrides.questions ?? [],
    proposals: overrides.proposals ?? [],
    today: TODAY,
    portalOf: overrides.portalOf,
  }
}

const groupOf = (list: NextStepList, key: string) =>
  list.groups.find((g) => g.rows.some((r) => r.key === key))?.group ?? (list.onTheWay.some((r) => r.key === key) ? 'pa_vag' : null)

describe('where a bank row goes', () => {
  it('Koppla for a row with the match the product has for it, or a document found for it', () => {
    const list = buildNextStepList(
      sources({
        bankRows: [bank('inv', { amount: 500, potential_invoice_id: 'i-1' }), bank('found')],
        items: [makeItem({ id: 'receipt', extracted_data: reading({ documentKind: 'receipt' }) })],
        toBook: buildToBookRows(
          [bank('inv', { amount: 500 }), bank('found')],
          [{ ...documentOf(makeItem({ id: 'receipt' })), bankMatchTransactionId: 'found', kind: 'receipt' }],
          [],
          { invoices: new Map([['inv', { number: '1042' }]]) },
        ),
      }),
    )
    expect(groupOf(list, 'tx:inv')).toBe('koppla')
    expect(groupOf(list, 'tx:found')).toBe('koppla')
    // The document found for the row is on it: one affär, one row.
    expect(groupOf(list, 'doc:receipt')).toBeNull()
  })

  it('Bokför for a salary run the bank paid and nobody booked: the run is booked first', () => {
    const list = buildNextStepList(
      sources({ bankRows: [bank('pay')], suggestions: { salaryToBook: new Map([['pay', { href: '/salary/run-1', period: '2026-11' }]]) } }),
    )
    expect(groupOf(list, 'tx:pay')).toBe('bokfor')
  })

  it('Hitta for a purchase Saknar underlag lists, På väg when its document is expected, Bokför otherwise', () => {
    const list = buildNextStepList(
      sources({
        bankRows: [bank('find'), bank('coming'), bank('fee'), bank('kept', { document_id: 'doc-9' })],
        missingUnderlag: new Set(['find', 'coming']),
        onTheWay: new Set(['coming']),
      }),
    )
    expect(groupOf(list, 'tx:find')).toBe('hitta')
    expect(groupOf(list, 'tx:coming')).toBe('pa_vag')
    expect(groupOf(list, 'tx:fee')).toBe('bokfor')
    expect(groupOf(list, 'tx:kept')).toBe('bokfor')
  })

  it('without the Saknar underlag read nothing is Hitta: the rows are booked as Att bokföra opens them', () => {
    const list = buildNextStepList(sources({ bankRows: [bank('find')], missingUnderlag: null }))
    expect(groupOf(list, 'tx:find')).toBe('bokfor')
  })

  it('Bokför for a skattekonto event', () => {
    const list = buildNextStepList(
      sources({ toBook: buildToBookRows([], [], [{ id: 'skv-1', date: '2026-12-12', text: 'Debiterad preliminärskatt', amount: -4000 }]) }),
    )
    expect(groupOf(list, 'skv:skv-1')).toBe('bokfor')
  })
})

describe("where a document goes: the Inkorg's question for it", () => {
  it('Svara when the Inkorg asks who paid, Betala for an unpaid invoice, Koppla when it found the bank row', () => {
    expect(documentPlace(makeItem({ extracted_data: reading({ documentKind: 'receipt', totals: { total: 120 } }) }), TODAY)).toBe('svara')
    expect(documentPlace(makeItem({ extracted_data: reading({ documentKind: 'supplier_invoice' }) }), TODAY)).toBe('betala')
    const match = { transaction_id: 'tx-1', date: '2026-12-01', amount: -250, currency: 'SEK', counterparty: null, basis: 'rule_amount_date', evidence_level: 'mojlig' }
    expect(documentPlace(makeItem({ extracted_data: reading({ documentKind: 'receipt' }), bank_match: match as InkorgItem['bank_match'] }), TODAY)).toBe('koppla')
    expect(documentPlace(makeItem({ extracted_data: reading({ documentKind: 'credit_note' }) }), TODAY)).toBe('bokfor')
    expect(documentPlace(makeItem({ status: 'error' }), TODAY)).toBe('bokfor')
  })

  it("a purchase paid with the company's card: Koppla while rows to pick from wait, Svara when none is found", () => {
    // Invented card and row.
    const paidByCard = (card_payment: InkorgItem['card_payment']) =>
      makeItem({ extracted_data: reading({ documentKind: 'receipt', payment: { method: 'card', cardLast4: '4821' }, totals: { total: 120 } }), card_payment })
    const row = { transaction_id: 'tx-1', date: '2026-12-01', amount: -120, currency: 'SEK', counterparty: null, journal_entry_id: null, voucher: null, agrees: true, seller_agrees: false, card_agrees: false }
    expect(documentPlace(paidByCard({ kind: 'several', card: '4821', rows: [row, { ...row, transaction_id: 'tx-2' }] }), TODAY)).toBe('koppla')
    expect(documentPlace(paidByCard({ kind: 'one', card: '4821', row }), TODAY)).toBe('koppla')
    expect(documentPlace(paidByCard({ kind: 'none', card: '4821' }), TODAY)).toBe('svara')
  })

  it('never Betala for a copy of an invoice already registered or booked: Koppla, where it is taken out', () => {
    const copy = makeItem({
      extracted_data: reading({ documentKind: 'supplier_invoice', invoice: { dueDate: '2026-08-19' } }),
      same_invoice: { item_ids: ['booked'], handled_item_id: 'booked' },
    })
    expect(documentPlace(copy, TODAY)).toBe('koppla')
  })

  it('Koppla for an invoice or a receipt whose payment is booked already: it goes onto that verifikat', () => {
    const booked_payment = { transaction_id: 'tx-9', journal_entry_id: 'je-9', voucher: 'A88', date: '2026-11-12', amount: -459, currency: 'SEK' }
    expect(documentPlace(makeItem({ extracted_data: reading({ documentKind: 'receipt', totals: { total: 459 } }), booked_payment }), TODAY)).toBe('koppla')
    expect(documentPlace(makeItem({ extracted_data: reading({ documentKind: 'supplier_invoice', totals: { total: 459 } }), booked_payment }), TODAY)).toBe('koppla')
  })

  it('lists an unpaid invoice by its due date, red once it has passed', () => {
    const item = makeItem({ id: 'bill', extracted_data: reading({ documentKind: 'supplier_invoice', invoice: { dueDate: '2026-12-01' }, totals: { total: 900 } }) })
    const list = buildNextStepList(sources({ items: [item] }))
    const row = list.groups.find((g) => g.group === 'betala')?.rows[0]
    expect(row).toMatchObject({ key: 'doc:bill', date: '2026-12-01', overdue: true })
  })

  it('folds a document still being read into På väg', () => {
    const list = buildNextStepList(sources({ items: [makeItem({ id: 'new', status: 'processing' })] }))
    expect(list.groups).toEqual([])
    expect(list.onTheWay.map((r) => r.key)).toEqual(['reading:new'])
  })
})

describe('Betala: supplier invoices that wait to be paid', () => {
  const invoice = (id: string, dueDate: string, remaining = 1000) => ({
    id,
    supplierName: `Leverantör ${id}`,
    number: null,
    dueDate,
    remaining,
    currency: 'SEK',
    isCreditNote: false,
  })

  it('lists them soonest due first, overdue red by isOverduePayable', () => {
    const list = buildNextStepList(sources({ supplierInvoices: [invoice('later', '2026-12-30'), invoice('late', '2026-12-10'), invoice('today', TODAY)] }))
    const rows = list.groups.find((g) => g.group === 'betala')?.rows ?? []
    expect(rows.map((r) => [r.key, r.overdue])).toEqual([
      ['si:late', true],
      ['si:today', false],
      ['si:later', false],
    ])
  })

  it('leaves out an invoice an open bank row pays: it is that row, under Koppla', () => {
    const list = buildNextStepList(
      sources({
        bankRows: [bank('paid', { potential_supplier_invoice_id: 'si-1' })],
        suggestions: { supplierInvoices: new Map([['paid', { number: '77' }]]) },
        supplierInvoices: [invoice('si-1', '2026-12-10'), invoice('si-2', '2026-12-10')],
      }),
    )
    expect(groupOf(list, 'tx:paid')).toBe('koppla')
    expect(groupOf(list, 'si:si-1')).toBeNull()
    expect(groupOf(list, 'si:si-2')).toBe('betala')
  })

  it('moves an invoice a posted verifikat already pays to Koppla, never red, linked to that verifikat', () => {
    const booked = { ...invoice('si-booked', '2026-12-10'), bookedPayment: { journalEntryId: 'je-9', voucher: 'A123', date: '2026-12-02' } }
    const list = buildNextStepList(sources({ supplierInvoices: [booked, invoice('si-owed', '2026-12-10')] }))
    expect(groupOf(list, 'si:si-booked')).toBe('koppla')
    expect(groupOf(list, 'si:si-owed')).toBe('betala')
    const row = list.groups.find((g) => g.group === 'koppla')?.rows[0]
    expect(row).toMatchObject({
      date: '2026-12-02',
      overdue: false,
      exact: false,
      subject: { kind: 'supplier_invoice', supplierInvoiceId: 'si-booked', bookedVerifikat: { journalEntryId: 'je-9', voucher: 'A123' } },
    })
    // Not one of the bank rows the Koppla press confirms: a person links it, on the invoice.
    expect(exactTransactionIds(list)).toEqual([])
  })
})

describe('one affär, one row', () => {
  it('a question that names an open bank row takes it in, under Svara', () => {
    const list = buildNextStepList(
      sources({
        bankRows: [bank('asked', { date: '2026-12-03', amount: -499 }), bank('other')],
        questions: [{ id: 'q-1', text: 'Vad köptes hos Clas Ohlson?', askedAt: '2026-12-15T08:00:00Z', transactionIds: ['asked', 'gone'] }],
      }),
    )
    expect(groupOf(list, 'tx:asked')).toBeNull()
    const row = list.groups.find((g) => g.group === 'svara')?.rows[0]
    expect(row).toMatchObject({ key: 'q:q-1', date: '2026-12-03', figure: { kind: 'bank', amount: -499 } })
    expect(row?.takenIn.map((r) => r.key)).toEqual(['tx:asked'])
    expect(groupOf(list, 'tx:other')).toBe('bokfor')
  })

  it('a proposal that would book a bank row, or register an Inkorg document, takes it in, under Godkänn', () => {
    const doc = makeItem({ id: 'doc-item', extracted_data: reading({ documentKind: 'supplier_invoice' }) })
    const list = buildNextStepList(
      sources({
        bankRows: [bank('staged'), bank('bulk-a'), bank('bulk-b')],
        items: [doc],
        proposals: [
          { id: 'op-1', title: 'Bokför Rad staged', createdAt: '2026-12-14T10:00:00Z', operationType: 'categorize_transaction', params: { transaction_id: 'staged' } },
          { id: 'op-2', title: 'Bokför 2 transaktioner', createdAt: '2026-12-14T11:00:00Z', operationType: 'bulk_book_transactions', params: { tx_ids: ['bulk-a', 'bulk-b'] } },
          { id: 'op-3', title: 'Registrera leverantörsfaktura', createdAt: '2026-12-13T09:00:00Z', operationType: 'create_supplier_invoice_from_inbox', params: { inbox_item_id: 'doc-item' } },
          { id: 'op-4', title: 'Lås perioden', createdAt: '2026-12-12T09:00:00Z', operationType: 'lock_period', params: {} },
        ],
      }),
    )
    const godkann = list.groups.find((g) => g.group === 'godkann')?.rows ?? []
    // Oldest staged first, the order they are approved in, whatever date a bank row taken in lends the row.
    expect(godkann.map((r) => [r.key, r.date])).toEqual([
      ['op:op-4', '2026-12-12'],
      ['op:op-3', '2026-12-01'],
      ['op:op-1', '2026-12-10'],
      ['op:op-2', '2026-12-14'],
    ])
    // One bank row taken in: the row shows its date and amount; several: the proposal's own.
    expect(godkann.find((r) => r.key === 'op:op-1')?.figure).toMatchObject({ kind: 'bank', amount: -100 })
    expect(godkann.find((r) => r.key === 'op:op-2')).toMatchObject({ date: '2026-12-14', figure: { amount: null } })
    for (const key of ['tx:staged', 'tx:bulk-a', 'tx:bulk-b', 'doc:doc-item']) expect(groupOf(list, key)).toBeNull()
  })

  // What an agent leaves behind when it uploads the receipt and prepares the purchase's booking: it names the file.
  const receipt = (id: string, file: string, overrides: Partial<InkorgItem> = {}) =>
    makeItem({ id, document_id: file, extracted_data: reading({ documentKind: 'receipt', totals: { total: 349 } }), ...overrides })
  const proposal = (id: string, operationType: string, params: Record<string, unknown>) =>
    ({ id, title: `Förslag ${id}`, createdAt: '2026-12-14T10:00:00Z', operationType, params })

  it('a booking that names the receipt by its file takes the payment and the receipt in, and shows the payment', () => {
    const list = buildNextStepList(
      sources({
        bankRows: [bank('telia', { date: '2026-12-09', amount: -349 })],
        items: [receipt('item-1', 'file-1')],
        missingUnderlag: new Set(['telia']),
        proposals: [proposal('op-1', 'categorize_transaction', { transaction_id: 'telia', document_id: 'file-1' })],
      }),
    )
    expect(list.groups.map((g) => g.group)).toEqual(['godkann'])
    const [row] = list.groups[0].rows
    expect(row.takenIn.map((r) => r.key)).toEqual(['tx:telia', 'doc:item-1'])
    // The payment says it: its date and its amount, not the receipt's.
    expect(row).toMatchObject({ date: '2026-12-09', figure: { kind: 'bank', amount: -349 } })
  })

  it.each(['create_voucher', 'create_expense_claim', 'create_supplier_invoice_from_inbox', 'update_supplier_invoice', 'create_self_billed_invoice', 'link_document_to_voucher', 'delete_document'])(
    '%s takes in the document it names by its file',
    (operationType) => {
      const list = buildNextStepList(sources({ items: [receipt('item-1', 'file-1')], proposals: [proposal('op-1', operationType, { document_id: 'file-1' })] }))
      expect(list.groups.map((g) => [g.group, g.rows.map((r) => r.key)])).toEqual([['godkann', ['op:op-1']]])
    },
  )

  it('a proposal that would put a receipt on a bank row takes both in: the row is not asked for its receipt meanwhile', () => {
    const list = buildNextStepList(
      sources({
        bankRows: [bank('hotel', { amount: -900 }), bank('other')],
        items: [receipt('item-1', 'file-1'), receipt('item-2', 'file-2')],
        missingUnderlag: new Set(['hotel', 'other']),
        proposals: [proposal('op-1', 'attach_document_to_transaction', { transaction_id: 'hotel', document_id: 'file-1' })],
      }),
    )
    expect(groupOf(list, 'tx:hotel')).toBeNull()
    expect(groupOf(list, 'doc:item-1')).toBeNull()
    // What it is not about stays where it was.
    expect(groupOf(list, 'tx:other')).toBe('hitta')
    expect(groupOf(list, 'doc:item-2')).toBe('svara')
  })

  it.each([
    ['match_transaction_invoice', { transaction_id: 'tx-1', invoice_id: 'i-1' }],
    ['match_batch_allocate', { transaction_id: 'tx-1', allocations: [] }],
    ['link_transaction_journal_entry', { transaction_id: 'tx-1', journal_entry_id: 'je-1' }],
    ['match_expense_payout', { transaction_id: 'tx-1', claim_ids: ['c-1'] }],
    ['settle_rot_rut_payout', { transaction_id: 'tx-1', request_ids: ['r-1'] }],
    ['book_webshop_order', { transaction_id: 'tx-1', order_id: 'o-1' }],
    ['ignore_transaction', { transaction_id: 'tx-1', ignored: true }],
    ['ignore_transaction', { transaction_ids: ['tx-1'], ignored: true }],
    ['bulk_book_transactions', { tx_ids: ['tx-1'] }],
    ['match_ready_supplier_payments', { matches: [{ transaction_id: 'tx-1' }, null] }],
    ['reconciliation_match', { account_key: 'bank:ca-1', pairs: [{ external_ids: ['tx-1'], journal_entry_ids: ['je-1'] }] }],
    ['reconciliation_match', { account_key: 'skattekonto', pairs: [{ external_ids: ['skv-1'], journal_entry_ids: ['je-1'] }] }],
    ['reconciliation_residual', { external_ids: ['tx-1'] }],
    ['book_skattekonto_row', { transaction_id: 'skv-1' }],
    ['book_skattekonto_rows', { ids: ['skv-1'], voucher_series: 'A' }],
    ['ignore_transaction', { skattekonto_transaction_id: 'skv-1', ignored: true }],
  ])('%s takes the row it names in: %j', (operationType, params) => {
    const event = { id: 'skv-1', date: '2026-12-12', text: 'Intäktsränta', amount: 12 }
    const { toBook } = sources({ toBook: buildToBookRows([bank('tx-1')], [], [event]) })
    const row = JSON.stringify(params).includes('skv-1') ? 'skv:skv-1' : 'tx:tx-1'
    const left = row === 'skv:skv-1' ? 'tx:tx-1' : 'skv:skv-1'
    const list = buildNextStepList(sources({ toBook, bankRows: [bank('tx-1')], proposals: [proposal('op-1', operationType, params)] }))
    expect(list.groups.map((g) => [g.group, g.rows.map((r) => r.key)])).toEqual([['godkann', ['op:op-1']], ['bokfor', [left]]])
    expect(list.groups[0].rows[0].takenIn.map((r) => r.key)).toEqual([row])
  })

  it('takes every document of a batch in, and one still being read is not on its way as well', () => {
    const list = buildNextStepList(
      sources({
        items: [receipt('item-1', 'file-1'), receipt('item-2', 'file-2'), receipt('item-3', 'file-3', { status: 'processing', extracted_data: null })],
        proposals: [
          proposal('op-1', 'link_documents_to_vouchers', { links: [{ document_id: 'file-1', journal_entry_id: 'je-1' }, { document_id: 'file-2', journal_entry_id: 'je-2' }, null] }),
          proposal('op-2', 'link_document_to_voucher', { document_id: 'file-3', journal_entry_id: 'je-3' }),
        ],
      }),
    )
    expect(list.groups.map((g) => [g.group, g.rows.length])).toEqual([['godkann', 2]])
    expect(list.onTheWay).toEqual([])
  })

  it('takes in the documents a booking of several names as items', () => {
    const list = buildNextStepList(
      sources({
        items: [receipt('item-1', 'file-1'), receipt('item-2', 'file-2'), receipt('item-3', 'file-3')],
        proposals: [proposal('op-1', 'bulk_book_inbox_items', { item_ids: ['item-1', 'item-2'] })],
      }),
    )
    expect(['doc:item-1', 'doc:item-2', 'doc:item-3'].map((key) => groupOf(list, key))).toEqual([null, null, 'svara'])
  })

  it.each([
    ['set_document_type', { document_id: 'file-1', doc_type: 'receipt' }],
    ['set_inbox_purchase_category', { inbox_item_id: 'item-1', code: 'it' }],
    ['unmatch_inbox_item_transaction', { inbox_item_id: 'item-1' }],
  ])('%s leaves the document listed: it is still to be booked', (operationType, params) => {
    const list = buildNextStepList(sources({ items: [receipt('item-1', 'file-1')], proposals: [proposal('op-1', operationType, params)] }))
    expect(groupOf(list, 'doc:item-1')).toBe('svara')
  })

  it('a row a question took in is not taken in again by a proposal', () => {
    const list = buildNextStepList(
      sources({
        bankRows: [bank('both')],
        questions: [{ id: 'q-1', text: 'Vad?', askedAt: '2026-12-15T08:00:00Z', transactionIds: ['both'] }],
        proposals: [{ id: 'op-1', title: 'Bokför', createdAt: '2026-12-14T10:00:00Z', operationType: 'categorize_transaction', params: { transaction_id: 'both' } }],
      }),
    )
    const svara = list.groups.find((g) => g.group === 'svara')?.rows[0]
    const godkann = list.groups.find((g) => g.group === 'godkann')?.rows[0]
    expect(svara?.takenIn).toHaveLength(1)
    expect(godkann?.takenIn).toHaveLength(0)
  })
})

describe('the exact matches', () => {
  it('are ticked on their Koppla rows and lead the group; the press confirms exactly those', () => {
    const list = buildNextStepList(
      sources({
        bankRows: [bank('fuzzy', { date: '2026-12-15', amount: 500 }), bank('exact', { date: '2026-12-01', amount: 500 })],
        suggestions: { invoices: new Map([['fuzzy', { number: '1' }], ['exact', { number: '2' }]]) },
        exact: new Set(['exact']),
      }),
    )
    const koppla = list.groups.find((g) => g.group === 'koppla')?.rows ?? []
    expect(koppla.map((r) => [r.key, r.exact])).toEqual([
      ['tx:exact', true],
      ['tx:fuzzy', false],
    ])
    expect(exactTransactionIds(list)).toEqual(['exact'])
  })

  it('never ticks a row that is not under Koppla', () => {
    const list = buildNextStepList(sources({ bankRows: [bank('plain')], exact: new Set(['plain']) }))
    expect(exactTransactionIds(list)).toEqual([])
  })
})

describe('the groups', () => {
  it('run in the order Godkänn, Attestera, Rätta, Svara, Hantera, Betala, Koppla, Bokför, Hitta and leave out the empty ones', () => {
    expect(NEXT_STEP_GROUPS).toEqual(['godkann', 'attestera', 'ratta', 'svara', 'hantera', 'betala', 'koppla', 'bokfor', 'hitta'])
    const list = buildNextStepList(
      sources({
        bankRows: [bank('find'), bank('fee')],
        missingUnderlag: new Set(['find']),
        proposals: [{ id: 'op-1', title: 'Lås', createdAt: '2026-12-12T09:00:00Z', operationType: 'lock_period', params: null }],
      }),
    )
    expect(list.groups.map((g) => g.group)).toEqual(['godkann', 'bokfor', 'hitta'])
  })
})

describe("Attestera: the invoices that wait for the person's own attest", () => {
  const due = (id: string, due_date: string, overrides: Partial<SupplierInvoiceAttestDue> = {}): SupplierInvoiceAttestDue => ({
    supplier_invoice_id: id,
    supplier_name: 'Kontorsvaror AB',
    supplier_invoice_number: `F-${id}`,
    arrival_number: 1,
    total: 500,
    currency: 'SEK',
    due_date,
    ...overrides,
  })

  it('lists them soonest due first, the late one marked, each opening its attest', () => {
    const list = buildNextStepList(sources({ attests: [due('later', '2099-01-01'), due('late', '2020-01-01')] }))
    expect(list.groups.map((g) => g.group)).toEqual(['attestera'])
    const [late, later] = list.groups[0].rows
    expect(late).toMatchObject({
      key: 'attest:late',
      subject: { kind: 'attest', supplierInvoiceId: 'late', rejected: null },
      date: '2020-01-01',
      name: 'Kontorsvaror AB',
      figure: { amount: 500, currency: 'SEK' },
      overdue: true,
    })
    expect(later).toMatchObject({ key: 'attest:later', overdue: false })
  })

  it('lists the ones an attester rejected under Rätta, with what was said', () => {
    const list = buildNextStepList(sources({ attests: [due('ask', '2099-01-01'), due('fix', '2099-01-01', { rejected: { comment: 'Fel konto' } })] }))
    expect(list.groups.map((g) => [g.group, g.rows.map((row) => row.key)])).toEqual([
      ['attestera', ['attest:ask']],
      ['ratta', ['attest:fix']],
    ])
    expect(list.groups[1].rows[0].subject).toEqual({ kind: 'attest', supplierInvoiceId: 'fix', rejected: { comment: 'Fel konto' } })
  })
})

describe('Hantera: a letter the inflow sorter made a task', () => {
  const letter = (id: string, overrides: Partial<InkorgItem> = {}) =>
    makeItem({
      id,
      document_id: `doc-${id}`,
      extracted_data: reading({ documentKind: 'government_letter', supplier: { name: 'Skatteverket' } }),
      sorted_as: 'task',
      sort_reason: 'authority_letter',
      sorted_at: '2026-12-15T08:00:00Z',
      ...overrides,
    })
  // A task is never one of Att bokföra's document rows (Inkommande's queues leave it out).
  const noDocuments = buildToBookRows([], [], [])

  it('lists an open task right after Svara, named by its sender, with its file to open', () => {
    const list = buildNextStepList(
      sources({
        items: [letter('letter')],
        toBook: noDocuments,
        questions: [{ id: 'q-1', text: 'Vem betalade?', askedAt: '2026-12-14T09:00:00Z', transactionIds: [] }],
      }),
    )
    expect(list.groups.map((g) => g.group)).toEqual(['svara', 'hantera'])
    expect(list.groups[1].rows[0]).toMatchObject({
      key: 'task:letter',
      place: 'hantera',
      subject: { kind: 'task', inboxItemId: 'letter', documentId: 'doc-letter' },
      name: 'Skatteverket',
      figure: { amount: null },
    })
  })

  it('leaves out a task marked Klar, and one something else took', () => {
    const list = buildNextStepList(
      sources({
        items: [letter('done', { handled_at: '2026-12-16T10:00:00Z' }), letter('booked', { created_journal_entry_id: 'je-1' })],
        toBook: noDocuments,
      }),
    )
    expect(list.groups).toEqual([])
  })

  it('lists nothing under Hantera where the sorter is off: the row carries no decision', () => {
    const plain = makeItem({ id: 'plain', extracted_data: reading({ documentKind: 'government_letter', supplier: { name: 'Skatteverket' } }) })
    const list = buildNextStepList(sources({ items: [plain] }))
    expect(list.groups.some((g) => g.group === 'hantera')).toBe(false)
  })
})

describe('rows dealt with together are one row that unfolds', () => {
  const stripe = (id: string, date: string, amount: number) =>
    bank(id, { date, amount, description: `Stripe ${id}`, cash_account_id: 'ca-stripe', import_source: 'stripe' })

  it("gathers a payment provider's balance events into one row under Bokför, the Hitta ones too", () => {
    const list = buildNextStepList(
      sources({
        bankRows: [stripe('fee-1', '2026-12-12', -10.52), stripe('sale-1', '2026-12-14', 400), stripe('fee-2', '2026-12-15', -2.18), bank('rent')],
        missingUnderlag: new Set(['fee-1', 'fee-2', 'rent']),
      }),
    )
    const fold = list.groups.find((g) => g.group === 'bokfor')?.rows.find((r) => r.key === 'feed:ca-stripe')
    expect(fold?.name).toBe('Stripe')
    expect(fold?.date).toBe('2026-12-15')
    expect(foldMembers(fold!).map((m) => m.key)).toEqual(['tx:fee-2', 'tx:sale-1', 'tx:fee-1'])
    // Each member opens as the bank row it is, under the fold's group.
    expect(foldMembers(fold!).every((m) => m.place === 'bokfor')).toBe(true)
    // Nothing of the feed is asked a receipt for under Hitta; the rent is.
    expect(list.groups.find((g) => g.group === 'hitta')?.rows.map((r) => r.key)).toEqual(['tx:rent'])
  })

  it('leaves a bank row that is no feed row as it is', () => {
    const list = buildNextStepList(sources({ bankRows: [bank('card', { import_source: 'enable_banking' })] }))
    expect(groupOf(list, 'tx:card')).toBe('bokfor')
    expect(list.groups.flatMap((g) => g.rows).some((r) => r.subject.kind === 'fold')).toBe(false)
  })

  it("gathers the purchases whose invoices wait in one portal under Hitta, and leaves a single one as it is", () => {
    const vercel = { vendor: 'Vercel', url: 'https://vercel.com/account/invoices' }
    const list = buildNextStepList(
      sources({
        bankRows: [bank('v1', { date: '2026-11-03' }), bank('v2', { date: '2026-12-03' }), bank('g1'), bank('other')],
        missingUnderlag: new Set(['v1', 'v2', 'g1', 'other']),
        portalOf: new Map([['v1', vercel], ['v2', vercel], ['g1', { vendor: 'Google Workspace', url: 'https://admin.google.com' }]]),
      }),
    )
    const hitta = list.groups.find((g) => g.group === 'hitta')?.rows ?? []
    // A portal with one purchase is listed as it is; the fold comes after the group's own rows.
    expect(hitta.map((r) => r.key).sort()).toEqual(['portal:vercel', 'tx:g1', 'tx:other'])
    expect(hitta.at(-1)?.key).toBe('portal:vercel')
    const fold = hitta.find((r) => r.key === 'portal:vercel')!
    expect(fold.subject).toMatchObject({ kind: 'fold', fold: { kind: 'portal', vendor: 'Vercel', url: vercel.url } })
    expect(foldMembers(fold).map((m) => [m.key, m.place])).toEqual([['tx:v2', 'hitta'], ['tx:v1', 'hitta']])
  })
})

describe('a payment no receipt exists for is booked, never hunted for', () => {
  it('Bokför for a payment to Skatteverket, a salary, the bank fees, a supplier payment file and an utlägg; Hitta for a purchase', () => {
    const rows = [
      bank('tax', { description: 'Betalning BG 5050-1055 Skatteverket', amount: -23950 }),
      bank('salary', { description: 'Lön november', amount: -31000 }),
      bank('fees', { description: 'Avgifter Nordea', amount: -11 }),
      bank('file', { description: 'Fil bet 4', amount: -18426 }),
      bank('payout', { description: 'Utlägg Anna', amount: -1141 }),
      bank('purchase', { description: 'KJELL & CO', amount: -589 }),
    ]
    const list = buildNextStepList(sources({ bankRows: rows, missingUnderlag: new Set(rows.map((r) => r.id)) }))
    for (const id of ['tax', 'salary', 'fees', 'file', 'payout']) expect(groupOf(list, `tx:${id}`)).toBe('bokfor')
    expect(groupOf(list, 'tx:purchase')).toBe('hitta')
  })
})

describe("the previous system's rows are one row under Bokför", () => {
  it('gathers them from Hitta and Bokför into one row whose answer marks them, and leaves the rest', () => {
    const rows = [bank('old-buy', { date: '2026-05-04' }), bank('old-in', { date: '2026-05-05', amount: 900 }), bank('new', { date: '2026-11-04' })]
    const list = buildNextStepList(sources({ bankRows: rows, missingUnderlag: new Set(['old-buy', 'new']) }))
    const folded = foldPreviousSystem(list, { cutoff: '2026-06-30', transactionIds: ['old-buy', 'old-in'] })
    const bokfor = folded.groups.find((g) => g.group === 'bokfor')!.rows
    const fold = bokfor.find((r) => r.key === 'prev:2026-06-30')!
    expect(fold.subject).toMatchObject({ kind: 'fold', fold: { kind: 'previous', cutoff: '2026-06-30' } })
    expect(foldMembers(fold).map((m) => [m.key, m.place])).toEqual([['tx:old-in', 'bokfor'], ['tx:old-buy', 'bokfor']])
    expect(folded.groups.find((g) => g.group === 'hitta')!.rows.map((r) => r.key)).toEqual(['tx:new'])
  })

  it('changes nothing without such rows', () => {
    const list = buildNextStepList(sources({ bankRows: [bank('a')] }))
    expect(foldPreviousSystem(list, null)).toBe(list)
    expect(foldPreviousSystem(list, { cutoff: '2026-06-30', transactionIds: ['elsewhere'] })).toBe(list)
  })
})
