/**
 * The review of one proposal as data (review-model.ts): the fixed template's
 * parts are read off the staged operation and nothing is invented. Pinned
 * here: the typed fields per operation type, the headline amount, where the
 * underlag comes from, which reason line is shown, when a required field is
 * missing, the history, and the order the walk takes.
 */
import { describe, expect, it } from 'vitest'
import type { PendingOperation } from '@/types'
import { formatCurrency } from '@/lib/utils'
import en from '@/messages/en.json'
import sv from '@/messages/sv.json'
import {
  APPROVAL_PREVIEW_ROWS,
  approvalPreviewOf,
  headlineAmount,
  isAutoExpired,
  missingFields,
  postedVerifikat,
  proposalFacts,
  reviewHistory,
  reviewReason,
  ROWS_UNDERLAG_UNASKED,
  rowUnderlagResult,
  rowsToRead,
  rowsUnderlagState,
  stagedPostingLines,
  stepAfterLeaving,
  stepPosition,
  underlagOf,
  underlagState,
  vatDeclarationSummary,
  voucherFacts,
  type FactRow,
  type RowUnderlagRead,
  type RowUnderlagResult,
} from '../review-model'

const DOC = '11111111-1111-4111-8111-111111111111'
const TX = '44444444-4444-4444-8444-444444444444'

function op(overrides: Partial<PendingOperation>): PendingOperation {
  return {
    id: 'op-1',
    user_id: 'user-1',
    company_id: 'company-1',
    operation_type: 'create_voucher',
    status: 'pending',
    title: 'Ny verifikation',
    params: {},
    preview_data: {},
    result_data: null,
    actor_type: 'api_key',
    actor_id: null,
    actor_label: 'Claude',
    risk_level: 'low',
    agent_metadata: null,
    rejection_category: null,
    rejection_reason: null,
    agent_reason: null,
    created_at: '2026-11-14T21:09:07.000Z',
    resolved_at: null,
    updated_at: '2026-11-14T21:09:07.000Z',
    ...overrides,
  } as PendingOperation
}

const labels = (rows: FactRow[]) => rows.map((r) => (typeof r.label === 'string' ? r.label : r.label.key))
const VOUCHER_LINES = [
  { account_number: '4010', debit_amount: 2400, credit_amount: 0 },
  { account_number: '2641', debit_amount: 600, credit_amount: 0 },
  { account_number: '1930', debit_amount: 0, credit_amount: 3000 },
]

describe('proposalFacts: the typed fields per operation type', () => {
  it('a new customer: name and type always, the rest only when staged', () => {
    const [rows] = proposalFacts('create_customer', { name: 'Provkund Äng AB', customer_type: 'swedish_business', email: null })!
    expect(labels(rows)).toEqual(['preview_field.name', 'preview_field.type'])
    expect(rows[1].value).toEqual({
      kind: 'text',
      text: 'swedish_business',
      valueKey: 'preview_value.customer_type.swedish_business',
    })
    const [full] = proposalFacts('create_customer', {
      name: 'A',
      customer_type: 'individual',
      customer_number: '1042',
      email: 'a@example.com',
      org_number: '556000-0000',
      personal_number_masked: '19******-****',
    })!
    expect(labels(full)).toEqual(['preview_field.name', 'preview_field.type', 'preview_field.customer_number', 'preview_field.email', 'preview_field.org_number', 'preview_field.personal_number_masked'])
  })

  it('a new transaction: date, text and the amount in its own currency', () => {
    const [rows] = proposalFacts('create_transaction', { date: '2026-11-13', description: 'Parkering', amount: -180, currency: 'EUR' })!
    expect(labels(rows)).toEqual(['preview_field.date', 'preview_field.description', 'preview_field.amount'])
    expect(rows[2].value).toEqual({ kind: 'money', amount: -180, currency: 'EUR' })
    // No number is a gap, never NaN.
    const [gap] = proposalFacts('create_transaction', { date: '2026-11-13', description: 'x' })!
    expect(gap[2].value).toEqual({ kind: 'money', amount: null, currency: 'SEK' })
  })

  it('a verifikat: date, text, series, and the momsdeklaration impact only when there is one', () => {
    const data = { entry_date: '2026-11-12', description: 'Hyra', lines: VOUCHER_LINES }
    expect(labels(proposalFacts('create_voucher', data)![0])).toEqual(['preview_field.date', 'preview_field.description', 'preview_field.voucher_series'])
    expect(voucherFacts(data)[2].value).toEqual({ kind: 'code', text: 'A' })
    // A toEntryPreview payload states no series: the engine picks it at commit.
    expect(labels(voucherFacts(data, false))).toEqual(['preview_field.date', 'preview_field.description'])
    // A räkenskapsår the approval opens is stated beside the date that opens it.
    const opens = voucherFacts({ ...data, opens_fiscal_year: { start: '2027-01-01', end: '2027-12-31' } }, false)
    expect(labels(opens)).toEqual(['preview_field.date', 'preview_opens_fiscal_year', 'preview_field.description'])
    expect(opens[1].value).toEqual({
      kind: 'message',
      key: 'preview_opens_fiscal_year_value',
      values: { from: '2027-01-01', to: '2027-12-31' },
    })
    const withVat = { ...data, vat_declaration: { summary: 'Ruta 48 ökar med 600 kr', status: 'ok', counted: true, rutor_change: { '48': 600 } } }
    expect(labels(voucherFacts(withVat))).toContainEqual('preview_vat_declaration')
    expect(vatDeclarationSummary({ summary: 'x', status: 'ok', counted: true, rutor_change: {} })).toBeNull()
    expect(vatDeclarationSummary({ summary: 'x', status: 'not_vat_registered' })).toBeNull()
  })

  it('a categorisation: the entry date, and the bank amount only when it is not SEK', () => {
    expect(labels(proposalFacts('categorize_transaction', { date: '2026-11-10', amount: -500, currency: 'SEK' })![0])).toEqual(['preview_field.date'])
    expect(labels(proposalFacts('categorize_transaction', { date: '2026-11-10', amount: -50, currency: 'USD' })![0])).toEqual([
      'preview_field.date',
      'preview_field.bank_transaction',
    ])
  })

  // The approval adds a standard BAS account the chart lacks: the card says
  // which, for every proposal that names one.
  it.each(['categorize_transaction', 'bulk_book_transactions', 'create_voucher'])('%s: the accounts the approval adds, by number and name', (type) => {
    const lines = [
      { account_number: '2645', account_name: 'Beräknad ingående moms', debit_amount: 25, credit_amount: 0 },
      { account_number: '6990', account_name: 'Övriga externa kostnader', debit_amount: 100, credit_amount: 0 },
      { account_number: '1930', debit_amount: 0, credit_amount: 125 },
    ]
    const added = (accounts: unknown) => proposalFacts(type, { lines, will_activate_accounts: accounts })![0].find((fact) => fact.id === 'added_accounts')
    expect(added(['6990'])).toEqual({
      id: 'added_accounts',
      label: { key: 'preview_added_accounts' },
      value: { kind: 'message', key: 'preview_added_accounts_value', values: { count: 1, accounts: '6990 Övriga externa kostnader' } },
    })
    expect(added(['2645', '6990'])?.value).toMatchObject({ values: { count: 2, accounts: '2645 Beräknad ingående moms, 6990 Övriga externa kostnader' } })
    expect(added(undefined)).toBeUndefined()
    expect(added([])).toBeUndefined()
  })

  it('says in Swedish and English that the account is added', async () => {
    const { createTranslator } = await import('next-intl')
    const say = (locale: 'sv' | 'en', count: number, accounts: string) => {
      const t = createTranslator({ locale, messages: { sv, en }[locale], namespace: 'pending' as never }) as unknown as (
        key: string,
        values: Record<string, string | number>,
      ) => string
      return t('preview_added_accounts_value', { count, accounts })
    }
    expect(say('sv', 1, '6990 Övriga externa kostnader')).toBe('Kontot 6990 Övriga externa kostnader läggs till i kontoplanen')
    expect(say('sv', 2, '2645 Moms, 6990 Övrigt')).toBe('Kontona 2645 Moms, 6990 Övrigt läggs till i kontoplanen')
    expect(say('en', 1, '6990 Other')).toBe('Account 6990 Other is added to the chart of accounts')
  })

  it('a samlingsverifikat: a date range when the rows span several days', () => {
    const [rows] = proposalFacts('bulk_book_transactions', { tx_date: '2026-11-01', tx_date_to: '2026-11-05', tx_count: 3, tx_sum: -720, mode: 'link_existing' })!
    expect(rows[0].value).toEqual({ kind: 'message', key: 'preview_field.date_range', values: { from: '2026-11-01', to: '2026-11-05' } })
    expect(rows[2].value).toMatchObject({ kind: 'message', key: 'preview_bulk_link_existing' })
  })

  it('an invoice: head and totals as two groups; a registration and every other type state their own fields', () => {
    const groups = proposalFacts('create_invoice', { customer_name: 'Acme', invoice_date: '2026-11-01', due_date: '2026-12-01', subtotal: 100, vat_amount: 25, total: 125 })!
    expect(groups.map(labels)).toEqual([
      ['preview_field.customer_name', 'preview_field.date', 'preview_field.due_date'],
      ['preview_field.subtotal', 'preview_field.vat_amount', 'preview_field.total'],
    ])
    expect(groups[1][2].strong).toBe(true)
    // The skattereduktion is a row only where there is one.
    const [, totals] = proposalFacts('create_invoice', { customer_name: 'Acme', subtotal: 100, vat_amount: 25, total: 125, deduction_total: 30 })!
    expect(labels(totals)).toContain('preview_field.deduction_total')
    // Under a VAT registration in another country: the number it prints.
    const [abroad] = proposalFacts('create_invoice', { customer_name: 'Acme', vat_registration_id: 'reg-1', seller_vat_number: 'NL123456789B13' })!
    expect(abroad.at(-1)).toMatchObject({ value: { kind: 'code', text: 'NL123456789B13' } })
    expect(labels(abroad)).toContain('preview_field.seller_vat_number')
    expect(proposalFacts('create_invoice', { mode: 'register_booked', customer_name: 'Acme' })).toBeNull()
    expect(proposalFacts('update_supplier', { name: 'x' })).toBeNull()
  })
})

describe('headlineAmount', () => {
  it('reads the amount the preview states, signed, in its currency', () => {
    expect(headlineAmount(op({ preview_data: { amount: -180, currency: 'SEK' } }))).toEqual({ value: -180, currency: 'SEK' })
    expect(headlineAmount(op({ preview_data: { total: 125, currency: 'EUR' } }))).toEqual({ value: 125, currency: 'EUR' })
  })

  it('falls back to the debit total of the verifikat, in SEK', () => {
    expect(headlineAmount(op({ preview_data: { lines: VOUCHER_LINES, total_debit: 3000 } }))).toEqual({ value: 3000, currency: 'SEK' })
    expect(headlineAmount(op({ preview_data: { journal_entry: { lines: VOUCHER_LINES } } }))).toEqual({ value: 3000, currency: 'SEK' })
  })

  it('is null when the proposal names no amount', () => {
    expect(headlineAmount(op({ operation_type: 'create_customer', preview_data: { name: 'A' } }))).toBeNull()
  })

  it("is null for a batch's sum across currencies, never for rows that state no currency", () => {
    const lines = [{ amount: 100, currency: 'SEK' }, { amount: 200, currency: 'EUR' }]
    expect(headlineAmount(op({ preview_data: { total_amount: 300, currency: 'SEK', lines } }))).toBeNull()
    expect(headlineAmount(op({ preview_data: { total_amount: 100, currency: 'SEK', lines: lines.slice(0, 1) } }))).toEqual({ value: 100, currency: 'SEK' })
    expect(headlineAmount(op({ preview_data: { total_amount: 3000, lines: VOUCHER_LINES } }))).toEqual({ value: 3000, currency: 'SEK' })
  })

  it('is null for a pairing of documents with verifikat: its total counts files, not kronor', () => {
    const preview = {
      total: 2,
      matched_count: 2,
      copy_count: 2,
      missed_count: 0,
      period_locked_count: 0,
      results: [
        { document_id: DOC, voucher_series: 'A', voucher_number: 38, status: 'matched_copy' },
        { document_id: DOC, voucher_series: 'A', voucher_number: 38, status: 'matched_copy' },
      ],
    }
    expect(headlineAmount(op({ operation_type: 'link_documents_to_vouchers', preview_data: preview }))).toBeNull()
  })

  it('is null for removing an inbox item: the amount read off its document is not something to book', () => {
    const preview = {
      inbox_item_deleted: true,
      document_kept: true,
      can_be_put_back: true,
      file_name: 'register.pdf',
      supplier_name: null,
      amount: 0.04,
      currency: 'SEK',
    }
    expect(headlineAmount(op({ operation_type: 'delete_inbox_item', preview_data: preview }))).toBeNull()
  })

  it('is null for cancelling a signing link: the total is of payments that stay as they are', () => {
    const preview = { order_count: 2, total_amount: 1475, currency: 'SEK' }
    expect(headlineAmount(op({ operation_type: 'cancel_payment_signing_link', preview_data: preview }))).toBeNull()
    expect(headlineAmount(op({ operation_type: 'request_payment_signature', preview_data: preview }))).toEqual({ value: 1475, currency: 'SEK' })
  })
})

describe('underlagOf', () => {
  it('shows the file the proposal carries', () => {
    const underlag = underlagOf(op({ params: { document_id: DOC }, preview_data: { document_file_name: 'kvitto.pdf' } }))
    expect(underlag?.document).toEqual({ kind: 'document', documentId: DOC, fileName: 'kvitto.pdf', mime: null })
    expect(underlag?.missing).toBe(false)
  })

  it('moves the document of a pairing preview to the underlag slot, beside the bank row', () => {
    const underlag = underlagOf(
      op({
        operation_type: 'attach_document_to_transaction',
        params: { document_id: DOC },
        preview_data: { transaction_date: '2026-11-02', transaction_description: 'CIRCLE K', transaction_amount: -612, document_file_name: 'k.jpg' },
      }),
    )
    expect(underlag?.document).toMatchObject({ documentId: DOC, fileName: 'k.jpg' })
    expect(underlag?.bankRow).toEqual({ date: '2026-11-02', text: 'CIRCLE K', amount: -612, currency: 'SEK' })
  })

  it('a categorisation points at its bank row, whose own underlag the review looks up', () => {
    const underlag = underlagOf(
      op({ operation_type: 'categorize_transaction', params: { transaction_id: TX }, preview_data: { date: '2026-11-10', amount: 500, lines: VOUCHER_LINES } }),
    )
    // The preview states the amount unsigned and no bank text: no row is drawn from it.
    expect(underlag).toEqual({ document: null, bankRow: null, transactionId: TX, rowUnderlagExpected: true, rowIds: [], missing: false })
  })

  it('a payment matched to an invoice points at its bank row too (crm#1977)', () => {
    const underlag = underlagOf(
      op({
        operation_type: 'match_transaction_invoice',
        params: { transaction_id: TX, invoice_id: DOC },
        preview_data: { transaction_date: '2026-11-10', transaction_description: 'BG 5050-1055', transaction_amount: 12500, invoice_number: '1042' },
      }),
    )
    expect(underlag).toEqual({
      document: null,
      bankRow: { date: '2026-11-10', text: 'BG 5050-1055', amount: 12500, currency: 'SEK' },
      transactionId: TX,
      // The invoice is what the payment is booked from: a row without a file is no gap.
      rowUnderlagExpected: false,
      rowIds: [],
      missing: false,
    })
  })

  it.each([
    'settle_rot_rut_payout',
    'uncategorize_transaction',
    'ignore_transaction',
    'link_transaction_journal_entry',
    'match_batch_allocate',
    'match_expense_payout',
    'detach_document_from_transaction',
    'some_future_type',
  ])('every type that names one bank row has the row looked up: %s', (name) => {
    // The last name is no member of the union on purpose: a type added later is looked up too.
    const operation_type = name as PendingOperation['operation_type']
    expect(underlagOf(op({ operation_type, params: { transaction_id: TX } }))).toMatchObject({
      document: null,
      transactionId: TX,
      rowUnderlagExpected: false,
    })
  })

  it('reads no bank row where the proposal carries its own file, or names no bank row', () => {
    // The file of a pairing is the proposal's own.
    expect(
      underlagOf(op({ operation_type: 'attach_document_to_transaction', params: { transaction_id: TX, document_id: DOC } }))?.transactionId,
    ).toBeNull()
    // A skattekonto row is no bank row.
    expect(underlagOf(op({ operation_type: 'book_skattekonto_row', params: { transaction_id: TX } }))).toBeNull()
    expect(underlagOf(op({ operation_type: 'ignore_transaction', params: { transaction_id: 'not-an-id' } }))).toBeNull()
  })

  it('a samlingsverifikat points at every bank row it names, each once, in its own order (crm#1977)', () => {
    const TX_2 = '55555555-5555-4555-8555-555555555555'
    const underlag = underlagOf(
      op({
        operation_type: 'bulk_book_transactions',
        params: { tx_ids: [TX_2, TX, TX_2, 'not-an-id', 7] },
        preview_data: { tx_count: 2, tx_date: '2026-11-03', tx_sum: -298, mode: 'create_new', lines: VOUCHER_LINES },
      }),
    )
    // No one row to read and no row drawn from the preview: the rows are read one by one.
    expect(underlag).toEqual({ document: null, bankRow: null, transactionId: null, rowUnderlagExpected: false, rowIds: [TX_2, TX], missing: false })
    // A type nobody listed that names its rows the same way is read too.
    const later = 'some_future_batch' as PendingOperation['operation_type']
    expect(underlagOf(op({ operation_type: later, params: { tx_ids: [TX] } }))?.rowIds).toEqual([TX])
    // A batch that names no usable row has no underlag to speak of.
    expect(underlagOf(op({ operation_type: 'bulk_book_transactions', params: { tx_ids: [] } }))).toBeNull()
    expect(underlagOf(op({ operation_type: 'bulk_book_transactions', params: { tx_ids: 'x' } }))).toBeNull()
  })

  it('says underlag saknas only when the staging tool did', () => {
    expect(underlagOf(op({ preview_data: { lines: VOUCHER_LINES, compliance_warning: 'No document attached.' } }))?.missing).toBe(true)
    // A verifikat staged with its document carries no such warning.
    expect(underlagOf(op({ preview_data: { lines: VOUCHER_LINES } }))).toBeNull()
  })

  it('is null for a proposal with no underlag to speak of', () => {
    expect(underlagOf(op({ operation_type: 'create_customer', preview_data: { name: 'A' } }))).toBeNull()
  })
})

describe('underlagState: the one thing the underlag slot shows', () => {
  const FILE = { kind: 'document' as const, documentId: DOC, fileName: 'kvitto.pdf', mime: 'application/pdf' }
  const read = (over: Partial<RowUnderlagRead> = {}): RowUnderlagRead => ({ loading: false, failed: false, document: null, ...over })
  const match = underlagOf(
    op({
      operation_type: 'match_transaction_invoice',
      params: { transaction_id: TX },
      preview_data: { transaction_date: '2026-11-10', transaction_amount: 12500 },
    }),
  )!
  const categorisation = underlagOf(op({ operation_type: 'categorize_transaction', params: { transaction_id: TX } }))!
  /** The heading heads these states and nothing else. */
  const headed = (kind: string) => kind === 'loading' || kind === 'failed' || kind === 'missing'

  it('shows the file on the bank row of a matched payment (crm#1977)', () => {
    expect(underlagState(match, read({ document: FILE }), false)).toEqual({ kind: 'document', document: FILE })
  })

  it('shows nothing, and no heading, over the bank row of a matched payment without a file', () => {
    const state = underlagState(match, read(), false)
    expect(state).toEqual({ kind: 'none' })
    expect(headed(state.kind)).toBe(false)
  })

  it('holds no room in the drawer while a read that may find nothing is out, and does where the slot keeps its place', () => {
    expect(underlagState(match, read({ loading: true }), false)).toEqual({ kind: 'none' })
    expect(underlagState(match, read({ loading: true }), true)).toEqual({ kind: 'loading' })
  })

  it('says so when the bank row could not be read', () => {
    expect(underlagState(match, read({ failed: true }), false)).toEqual({ kind: 'failed' })
  })

  it('a categorisation: the skeleton while reading, the file when the row has one, underlag saknas when it has none', () => {
    expect(underlagState(categorisation, read({ loading: true }), false)).toEqual({ kind: 'loading' })
    expect(underlagState(categorisation, read({ document: FILE }), false)).toEqual({ kind: 'document', document: FILE })
    expect(underlagState(categorisation, read(), false)).toEqual({ kind: 'missing' })
    expect(underlagState(categorisation, read({ failed: true }), false)).toEqual({ kind: 'failed' })
  })

  it('the proposal\'s own file needs no read; a verifikat staged without one says underlag saknas', () => {
    const own = underlagOf(op({ params: { document_id: DOC } }))!
    expect(underlagState(own, read(), false)).toMatchObject({ kind: 'document', document: { documentId: DOC } })
    const none = underlagOf(op({ preview_data: { lines: VOUCHER_LINES, compliance_warning: 'No document attached.' } }))!
    expect(underlagState(none, read(), false)).toEqual({ kind: 'missing' })
  })

  it('a file on the row wins over a warning staged before the row had one', () => {
    const warned = { ...categorisation, missing: true }
    expect(underlagState(warned, read({ document: FILE }), false)).toEqual({ kind: 'document', document: FILE })
    expect(underlagState(warned, read(), false)).toEqual({ kind: 'missing' })
  })

  it('every state but the three it heads comes without the heading', () => {
    const states = [
      underlagState(match, read(), false),
      underlagState(match, read({ loading: true }), false),
      underlagState(match, read({ document: FILE }), true),
    ]
    expect(states.map((state) => headed(state.kind))).toEqual([false, false, false])
  })
})

describe('rowUnderlagResult: one row of a batch, read off the underlag route', () => {
  it('reads the row and the file on it', () => {
    expect(
      rowUnderlagResult({
        source: 'pinned',
        document: { id: DOC, file_name: 'kvitto.pdf', mime_type: 'application/pdf' },
        row: { date: '2026-11-03', text: 'Pressbyrån', amount: -49, currency: 'SEK' },
      }),
    ).toEqual({
      failed: false,
      bankRow: { date: '2026-11-03', text: 'Pressbyrån', amount: -49, currency: 'SEK' },
      document: { kind: 'document', documentId: DOC, fileName: 'kvitto.pdf', mime: 'application/pdf' },
    })
  })

  it('a row without a file is read, and has none', () => {
    expect(rowUnderlagResult({ source: null, document: null, row: { date: '2026-11-03', text: null, amount: -12, currency: null } })).toEqual({
      failed: false,
      bankRow: { date: '2026-11-03', text: null, amount: -12, currency: 'SEK' },
      document: null,
    })
  })

  it('an answer that does not state the row still shows the file, by its name alone', () => {
    expect(rowUnderlagResult({ document: { id: DOC, file_name: null, mime_type: null } })).toEqual({
      failed: false,
      bankRow: null,
      document: { kind: 'document', documentId: DOC, fileName: null, mime: null },
    })
  })

  it('an answer that is no answer is a row that could not be read, never a row without underlag', () => {
    for (const answer of [undefined, null, 'x', {}, { error: { code: 'TX_CATEGORIZE_TX_NOT_FOUND' } }]) {
      expect(rowUnderlagResult(answer)).toEqual({ failed: true })
    }
  })
})

describe('rowsUnderlagState: the files on the rows of a samlingsverifikat (crm#1977)', () => {
  const id = (n: number) => `${String(n).padStart(8, '0')}-0000-4000-8000-000000000000`
  const FILE = { kind: 'document' as const, documentId: DOC, fileName: 'kvitto.pdf', mime: 'application/pdf' }
  const ROW = { date: '2026-11-03', text: 'Pressbyrån', amount: -49, currency: 'SEK' }
  const withFile: RowUnderlagResult = { failed: false, bankRow: ROW, document: FILE }
  const without: RowUnderlagResult = { failed: false, bankRow: ROW, document: null }
  const failed: RowUnderlagResult = { failed: true }
  const read = (results: Array<[string, RowUnderlagResult]>, reading = false, askedForRest = false) => ({
    results: new Map(results),
    reading,
    askedForRest,
  })

  it('lists the rows that have a file, in the proposal\'s order, and says nothing of a row without one', () => {
    const rows = [id(1), id(2), id(3)]
    const state = rowsUnderlagState(rows, read([[id(3), withFile], [id(2), without], [id(1), withFile]]), false)
    expect(state).toEqual({
      kind: 'list',
      files: [
        { transactionId: id(1), document: FILE, bankRow: ROW },
        { transactionId: id(3), document: FILE, bankRow: ROW },
      ],
      failed: 0,
      read: 3,
      total: 3,
      reading: false,
    })
  })

  it('shows nothing when every row is read and none has a file: a batch is no place to ask for underlag', () => {
    const rows = [id(1), id(2)]
    expect(rowsUnderlagState(rows, read([[id(1), without], [id(2), without]]), false)).toEqual({ kind: 'none' })
    // Also where the slot keeps its place: the full page then states that the proposal has none.
    expect(rowsUnderlagState(rows, read([[id(1), without], [id(2), without]]), true)).toEqual({ kind: 'none' })
  })

  it('counts a row that could not be read, beside the rows that were', () => {
    const rows = [id(1), id(2), id(3)]
    expect(rowsUnderlagState(rows, read([[id(1), withFile], [id(2), without], [id(3), failed]]), false)).toMatchObject({
      kind: 'list',
      files: [{ transactionId: id(1) }],
      failed: 1,
      read: 3,
      total: 3,
    })
    // Nothing found and one row unread is still something to say.
    expect(rowsUnderlagState([id(1), id(2)], read([[id(1), without], [id(2), failed]]), false)).toMatchObject({ kind: 'list', files: [], failed: 1 })
  })

  it('holds no room in the drawer while the first read is out, and does where the slot keeps its place', () => {
    const rows = [id(1), id(2)]
    expect(rowsUnderlagState(rows, read([], true), false)).toEqual({ kind: 'none' })
    expect(rowsUnderlagState(rows, read([], true), true)).toEqual({ kind: 'loading' })
    // A proposal that names no rows reads nothing.
    expect(rowsUnderlagState([], read([]), true)).toEqual({ kind: 'none' })
  })

  it('reads the first rows of a batch larger than the cap, and the rest only when asked', () => {
    const rows = Array.from({ length: ROWS_UNDERLAG_UNASKED + 15 }, (_, n) => id(n + 1))
    const first = rowsToRead(rows, false)
    expect(first).toEqual(rows.slice(0, ROWS_UNDERLAG_UNASKED))
    expect(rowsToRead(rows, true)).toEqual(rows)
    // A batch at the cap or under it is read whole, unasked.
    expect(rowsToRead(rows.slice(0, ROWS_UNDERLAG_UNASKED), false)).toHaveLength(ROWS_UNDERLAG_UNASKED)

    // The first read landed, none of its rows has a file: the rows past it are still to ask for.
    const landed = first.map((row): [string, RowUnderlagResult] => [row, without])
    expect(rowsUnderlagState(rows, read(landed), false)).toEqual({
      kind: 'list',
      files: [],
      failed: 0,
      read: ROWS_UNDERLAG_UNASKED,
      total: rows.length,
      reading: false,
    })
    // Asked for: what is listed stays while the rest is out, and the count closes when it lands.
    const withOne = [...landed.slice(1), [first[0], withFile] as [string, RowUnderlagResult]]
    expect(rowsUnderlagState(rows, read(withOne, true), false)).toMatchObject({ kind: 'list', files: [{ transactionId: first[0] }], reading: true })
    const all = [...withOne, ...rows.slice(ROWS_UNDERLAG_UNASKED).map((row): [string, RowUnderlagResult] => [row, without])]
    expect(rowsUnderlagState(rows, read(all, false, true), false)).toMatchObject({ kind: 'list', read: rows.length, total: rows.length, reading: false })
  })

  it('stays, empty, when the reviewer asked for the rest and no row had a file: the section never just goes after a press', () => {
    const rows = Array.from({ length: ROWS_UNDERLAG_UNASKED + 2 }, (_, n) => id(n + 1))
    const none = rows.map((row): [string, RowUnderlagResult] => [row, without])
    expect(rowsUnderlagState(rows, read(none, false, true), false)).toEqual({
      kind: 'list',
      files: [],
      failed: 0,
      read: rows.length,
      total: rows.length,
      reading: false,
    })
    // Unasked, the same read shows nothing.
    expect(rowsUnderlagState(rows, read(none), false)).toEqual({ kind: 'none' })
  })
})

describe('reviewReason: one reason line', () => {
  it('prefers the reason the stager gave, and keeps a differing audit note', () => {
    expect(reviewReason(op({ agent_reason: 'Ny kund på ordern', params: { notes: 'Order 1042' } }))).toEqual({
      attention: null,
      reason: 'Ny kund på ordern',
      note: 'Order 1042',
    })
  })

  it('falls back to the audit note, and never shows it twice', () => {
    expect(reviewReason(op({ params: { notes: 'Enligt hyresavi' } }))).toMatchObject({ reason: 'Enligt hyresavi', note: null })
    expect(reviewReason(op({ agent_reason: 'Samma', params: { notes: 'Samma' } }))).toMatchObject({ reason: 'Samma', note: null })
  })

  it('has no reason when the proposal carries none', () => {
    expect(reviewReason(op({ agent_reason: '  ' }))).toEqual({ attention: null, reason: null, note: null })
  })

  it('raises the staged warning as the attention line, but leaves the VAT explanation to the invoice preview', () => {
    expect(reviewReason(op({ preview_data: { compliance_warning: 'No document.' } })).attention).toEqual({ kind: 'missing_underlag' })
    expect(
      reviewReason(op({ operation_type: 'update_supplier', preview_data: { compliance_warning: 'Bankgirot ändras.' } })).attention,
    ).toEqual({ kind: 'note', text: 'Bankgirot ändras.' })
    expect(
      reviewReason(op({ operation_type: 'create_invoice', preview_data: { vat_warnings: [{ code: 'x', message_sv: 'Moms 25 %' }] } })).attention,
    ).toBeNull()
  })
})

describe('missingFields', () => {
  const missing = (o: Partial<PendingOperation>) =>
    missingFields(op(o)).map((label) => (typeof label === 'string' ? label : label.key))

  it('is empty for a proposal staged in full', () => {
    expect(missing({ preview_data: { lines: VOUCHER_LINES } })).toEqual([])
    expect(missing({ operation_type: 'create_customer', preview_data: { name: 'A' } })).toEqual([])
    expect(missing({ operation_type: 'create_transaction', preview_data: { date: '2026-11-13', amount: 0 } })).toEqual([])
  })

  it('names what a booking proposal lacks', () => {
    expect(missing({ preview_data: { entry_date: '2026-11-12', lines: [] } })).toEqual(['preview_account'])
    expect(missing({ operation_type: 'categorize_transaction', preview_data: { amount: -500 } })).toEqual(['preview_account'])
    // The legacy summary names both accounts: nothing is missing.
    expect(missing({ operation_type: 'categorize_transaction', preview_data: { debit_account: '5410', credit_account: '1930' } })).toEqual([])
  })

  it('names every missing field of a record', () => {
    expect(missing({ operation_type: 'create_transaction', preview_data: { description: 'x' } })).toEqual(['preview_field.date', 'preview_field.amount'])
    expect(missing({ operation_type: 'create_invoice', preview_data: { customer_name: '', total: 125 } })).toEqual(['preview_field.customer_name'])
  })

  it('never holds back a resolved proposal, a registration, or a type without a list', () => {
    expect(missing({ status: 'committed', preview_data: {} })).toEqual([])
    expect(missing({ operation_type: 'update_supplier', preview_data: {} })).toEqual([])
    expect(missing({ operation_type: 'create_invoice', preview_data: { mode: 'register_booked' } })).toEqual([])
  })
})

describe('reviewHistory', () => {
  it('a pending proposal: when it was staged, and the instructions the agent retrieved', () => {
    expect(reviewHistory(op({ agent_metadata: { skills_loaded: ['month-end'] } }))).toEqual([
      { kind: 'staged', at: '2026-11-14T21:09:07.000Z' },
      { kind: 'instructions', slugs: ['month-end'] },
    ])
  })

  it('says how a resolved proposal ended', () => {
    const at = '2026-11-15T08:00:00.000Z'
    expect(reviewHistory(op({ status: 'committed', resolved_at: at })).at(-1)).toEqual({ kind: 'approved', at, by: null })
    expect(
      reviewHistory(op({ status: 'rejected', resolved_at: at, rejection_category: 'wrong_amount', rejection_reason: 'Fel belopp ' })).at(-1),
    ).toEqual({ kind: 'rejected', at, category: 'wrong_amount', reason: 'Fel belopp' })
    const expired = op({ status: 'rejected', resolved_at: at, result_data: { auto_rejected: true, reason: 'expired' } })
    expect(isAutoExpired(expired)).toBe(true)
    expect(reviewHistory(expired).at(-1)).toEqual({ kind: 'expired', at })
    expect(
      reviewHistory(op({ status: 'rejected', resolved_at: at, result_data: { auto_rejected: true, reason: 'already_booked' } })).at(-1),
    ).toEqual({ kind: 'handled_elsewhere', at, reason: 'already_booked' })
    expect(
      reviewHistory(op({ status: 'rejected', resolved_at: at, result_data: { auto_rejected: true, reason: 'account_exists' } })).at(-1),
    ).toEqual({ kind: 'handled_elsewhere', at, reason: 'account_exists' })
    expect(reviewHistory(op({ status: 'failed_partial', resolved_at: at })).at(-1)).toEqual({ kind: 'failed_partial', at })
  })
})

describe('reviewHistory: who approved', () => {
  const at = '2026-11-15T08:00:00.000Z'
  const PERSON = '22222222-2222-4222-8222-222222222222'

  it("an AI's approval in chat: the AI and the person whose connection it used", () => {
    const committed = op({
      status: 'committed',
      resolved_at: at,
      result_data: { approver: { actor_type: 'mcp_oauth', actor_label: 'Claude (Anthropic)', user_id: PERSON, door: 'mcp_chat' } },
    })
    expect(reviewHistory(committed).at(-1)).toEqual({
      kind: 'approved',
      at,
      by: { kind: 'agent', actorType: 'mcp_oauth', actorLabel: 'Claude (Anthropic)', userId: PERSON },
    })
  })

  it('a person approving in the app: the person alone', () => {
    const committed = op({ status: 'committed', resolved_at: at, result_data: { approver: { actor_type: 'user', actor_label: null, user_id: PERSON } } })
    expect(reviewHistory(committed).at(-1)).toEqual({ kind: 'approved', at, by: { kind: 'person', userId: PERSON } })
  })
})

describe('the walk: next and previous follow the list order', () => {
  const ids = ['a', 'b', 'c', 'd']

  it('knows its place and its neighbours', () => {
    expect(stepPosition(ids, 'a')).toEqual({ index: 0, count: 4, previous: null, next: 'b' })
    expect(stepPosition(ids, 'c')).toEqual({ index: 2, count: 4, previous: 'b', next: 'd' })
    expect(stepPosition(ids, 'd')).toEqual({ index: 3, count: 4, previous: 'c', next: null })
    expect(stepPosition(ids, 'gone')).toMatchObject({ index: -1, previous: null, next: null })
    expect(stepPosition(ids, null)).toMatchObject({ index: -1 })
  })

  it('moves on to the next one still waiting after an approval or a rejection', () => {
    expect(stepAfterLeaving(ids, 'b', new Set(['a', 'c', 'd']))).toBe('c')
    // The one after it went too (a bulk approval elsewhere): skip to the next.
    expect(stepAfterLeaving(ids, 'b', new Set(['a', 'd']))).toBe('d')
  })

  it('is through when nothing after it waits: what was skipped stays in Rutin', () => {
    expect(stepAfterLeaving(ids, 'd', new Set(['a', 'b', 'c']))).toBeNull()
    expect(stepAfterLeaving(ids, 'unknown', new Set(ids))).toBeNull()
  })
})

describe('stagedPostingLines', () => {
  it('finds the verifikat rows wherever the preview keeps them', () => {
    expect(stagedPostingLines({ lines: VOUCHER_LINES })).toHaveLength(3)
    expect(stagedPostingLines({ preview_lines: [{ account: '1930', debit: 10, credit: 0 }] })).toHaveLength(1)
    expect(stagedPostingLines({ journal_entry: { lines: VOUCHER_LINES } })).toHaveLength(3)
    // Invoice items are not a kontering.
    expect(stagedPostingLines({ items: [{ description: 'Timmar', quantity: 2 }] })).toEqual([])
  })
})

describe('the review template of the types a person checks against a file', () => {
  const lines = (debit: number) => [
    { account_number: '6110', debit_amount: debit, credit_amount: 0 },
    { account_number: '1930', debit_amount: 0, credit_amount: debit },
  ]

  it('heads a rättelse and a storno with what they post, not with the verifikat they replace', () => {
    expect(headlineAmount({ preview_data: { original: { lines: lines(1890.5) }, correction: { lines: lines(735) } } })).toEqual({
      value: 735,
      currency: 'SEK',
    })
    expect(headlineAmount({ preview_data: { original: { lines: lines(125) }, reversal: { lines: lines(125) } } })).toEqual({
      value: 125,
      currency: 'SEK',
    })
  })

  it('states a supplier invoice from the inbox as who, which invoice, when and how it is paid, then the sums', () => {
    const groups = proposalFacts('create_supplier_invoice_from_inbox', {
      will: 'register supplier invoice',
      extracted_supplier_name: 'Simulerad Telekom AB',
      supplier_invoice_number: '4411',
      invoice_date: '2026-11-04',
      due_date: '2026-12-04',
      payment_reference: '4411',
      invoice_account: 'BG 5050-1055',
      vat_treatment: 'standard_25',
      subtotal: 3528.8,
      vat_amount: 882.2,
      total: 4411,
      currency: 'SEK',
    })
    expect(groups?.map((group) => group.map((fact) => fact.id))).toEqual([
      ['supplier_name', 'supplier_invoice_number', 'invoice_date', 'due_date', 'payment_reference', 'invoice_account'],
      ['subtotal', 'vat_amount', 'total'],
    ])
    expect(groups?.[1][2]).toMatchObject({ strong: true, value: { kind: 'money', amount: 4411, currency: 'SEK' } })
  })

  it('states the VAT number abroad a supplier invoice is reported under, and the kind of purchase', () => {
    const [head] = proposalFacts('create_supplier_invoice_from_inbox', {
      extracted_supplier_name: 'Exempel Groothandel BV', supplier_invoice_number: '2026-100', invoice_date: '2026-03-10',
      vat_registration_id: 'reg-nl', vat_registration_number: 'NL123456789B01', registration_purchase: 'eu_acquisition',
      subtotal: 1000, vat_amount: 0, total: 1000, currency: 'EUR',
    }) ?? []
    expect(head.slice(-2)).toEqual([
      { id: 'vat_registration_number', label: { key: 'preview_field.vat_registration_number' }, value: { kind: 'code', text: 'NL123456789B01' } },
      {
        id: 'registration_purchase',
        label: { key: 'preview_field.registration_purchase' },
        value: { kind: 'text', text: 'eu_acquisition', valueKey: 'preview_value.registration_purchase.eu_acquisition' },
      },
    ])
  })

  it('states the särskild löneskatt pair a supplier invoice from the inbox books on top of its rows', () => {
    const staged = {
      extracted_supplier_name: 'Simulerad Pension AB',
      subtotal: 21143.22,
      vat_amount: 0,
      total: 21143.22,
      currency: 'SEK',
    }
    const groups = proposalFacts('create_supplier_invoice_from_inbox', {
      ...staged,
      slp: { base: 21143.22, rate: 0.2426, amount: 5129.35, debit_account: '7533', credit_account: '2514' },
    })
    expect(groups?.[2]).toEqual([
      {
        id: 'slp',
        label: { key: 'preview_field.slp' },
        value: {
          kind: 'message',
          key: 'preview_slp_value',
          values: { amount: formatCurrency(5129.35, 'SEK'), debit: '7533', credit: '2514' },
        },
      },
    ])
    expect(proposalFacts('create_supplier_invoice_from_inbox', staged)).toHaveLength(2)
  })

  it('states the invoice of a match: the bank row is the underlag', () => {
    const [rows] = proposalFacts('match_transaction_invoice', {
      invoice_number: '186',
      customer_name: 'Fjällgård Data 1 AB',
      invoice_date: '2026-09-28',
      invoice_total: 7000,
      invoice_currency: 'SEK',
      transaction_amount: 7000,
    }) ?? [[]]
    expect(rows.map((fact) => fact.id)).toEqual(['invoice_number', 'customer_name', 'invoice_date', 'invoice_total'])
  })
})

describe('postedVerifikat: every verifikat approving a proposal posts', () => {
  const lines = (debit: number, account = '6110') => [
    { account_number: account, debit_amount: debit, credit_amount: 0 },
    { account_number: '1930', debit_amount: 0, credit_amount: debit },
  ]

  it('are the staged rows wherever the preview keeps one verifikat', () => {
    expect(postedVerifikat({ lines: VOUCHER_LINES })).toEqual([VOUCHER_LINES])
    expect(postedVerifikat({ journal_entry: { lines: VOUCHER_LINES } })).toEqual([VOUCHER_LINES])
    const payment = [{ account_number: '1930', description: 'Inbetalning', debit: 7000, credit: 0 }, { account_number: '1510', description: 'Kundfordran', debit: 0, credit: 7000 }]
    expect(postedVerifikat({ invoice_number: '186', expected_lines: payment })).toEqual([payment])
    expect(postedVerifikat({ name: 'Provkund Äng AB' })).toEqual([])
  })

  it('a rättelse or a storno: the verifikat it posts, never the one it replaces', () => {
    expect(postedVerifikat({ original: { lines: lines(1890.5) }, correction: { lines: lines(735) } })).toEqual([lines(735)])
    expect(postedVerifikat({ original: { lines: lines(125) }, reversal: { lines: lines(-125) } })).toEqual([lines(-125)])
  })

  it('several: in the order they are posted, whatever order the jsonb keeps the keys in', () => {
    const sale = lines(7000, '1510')
    const payment = [{ account_number: '1930', debit: 7000, credit: 0 }, { account_number: '1510', debit: 0, credit: 7000 }]
    expect(postedVerifikat({ expected_lines: payment, sale_entry: { lines: sale } })).toEqual([sale, payment])
    expect(postedVerifikat({ corrected: { lines: lines(300) }, storno: { lines: lines(-300) } })).toEqual([lines(-300), lines(300)])
    expect(postedVerifikat({ journal_entries: [{ lines: lines(10) }, { lines: lines(20) }] })).toEqual([lines(10), lines(20)])
    // A supplier invoice's registration, booked before the link to the payment's verifikat.
    expect(postedVerifikat({ voucher_label: 'A88', registration_entry: { lines: lines(400, '5410') } })).toEqual([lines(400, '5410')])
    // A batch: each invoice's sale, then the samlingsverifikation.
    expect(
      postedVerifikat({
        expected_lines: payment,
        sale_entries: [
          { invoice_id: 'i-1', journal_entry: { lines: lines(3000, '1510') } },
          { invoice_id: 'i-2', journal_entry: { lines: lines(4000, '1510') } },
        ],
      }),
    ).toEqual([lines(3000, '1510'), lines(4000, '1510'), payment])
  })

  it('reads nothing it does not post: moms rows again, a booked verifikat, an inline rättelse', () => {
    expect(postedVerifikat({ lines: VOUCHER_LINES, vat_lines: [VOUCHER_LINES[1]] })).toEqual([VOUCHER_LINES])
    expect(postedVerifikat({ voucher_lines: VOUCHER_LINES })).toEqual([])
    expect(postedVerifikat({ struck_lines: lines(5), added_lines: lines(6), resulting_lines: lines(6) })).toEqual([])
    // Rows of a settlement that state amounts but no debit or credit are no kontering.
    expect(postedVerifikat({ lines: [{ account_number: '1580', amount: 120 }] })).toEqual([])
    // A kontantmetod cutoff also posts corrections staged in a shape of their own: none of it is read.
    expect(postedVerifikat({ entries: [{ lines: lines(50) }], corrections: [{ corrected_lines: lines(50) }] })).toEqual([])
  })
})

describe('approvalPreviewOf: what the row\'s Godkänn shows before the click', () => {
  const CATEGORISED = {
    date: '2026-11-18',
    amount: 245,
    currency: 'SEK',
    lines: [
      { account_number: '6110', debit_amount: 196, credit_amount: 0, description: 'Kontorsmaterial' },
      { account_number: '2641', debit_amount: 49, credit_amount: 0, description: 'Ingående moms 25%' },
      { account_number: '1930', debit_amount: 0, credit_amount: 245, description: 'Företagskonto' },
    ],
  }

  it('a categorised bank row: its date, and the rows it posts as staged', () => {
    const preview = approvalPreviewOf(op({ operation_type: 'categorize_transaction', preview_data: CATEGORISED }))
    expect(preview.facts.map((fact) => fact.id)).toEqual(['date'])
    expect(preview.verifikat).toEqual([{ lines: CATEGORISED.lines, listed: 3 }])
    expect(preview.hiddenVerifikat).toBe(0)
    expect(preview.truncated).toBe(false)
  })

  it('a supplier invoice: who, which invoice and when, and its total; no rows when the preview states none', () => {
    const preview = approvalPreviewOf(
      op({
        operation_type: 'create_supplier_invoice_from_inbox',
        preview_data: {
          supplier_name: 'Simulerad Telekom AB',
          supplier_invoice_number: '4411',
          invoice_date: '2026-11-04',
          due_date: '2026-12-04',
          subtotal: 3528.8,
          vat_amount: 882.2,
          total: 4411,
          currency: 'SEK',
        },
      }),
    )
    expect(preview.facts.map((fact) => fact.id)).toEqual(['supplier_name', 'supplier_invoice_number', 'invoice_date', 'due_date', 'total'])
    expect(preview.facts.at(-1)).toMatchObject({ strong: true, value: { kind: 'money', amount: 4411, currency: 'SEK' } })
    expect(preview.verifikat).toEqual([])
  })

  it('rows the approval builds at the click: the ones the server built, in the same room, never a staged row in their place', () => {
    const registration = [
      { account_number: '6212', debit_amount: 3528.8, credit_amount: 0 },
      { account_number: '2641', debit_amount: 882.2, credit_amount: 0 },
      { account_number: '2440', debit_amount: 0, credit_amount: 4411 },
    ]
    const staged = { supplier_name: 'Simulerad Telekom AB', total: 4411, lines: [{ account_number: '1930', debit_amount: 1, credit_amount: 0 }] }
    const supplierInvoice = op({ operation_type: 'create_supplier_invoice_from_inbox', preview_data: staged })
    expect(approvalPreviewOf(supplierInvoice, [registration]).verifikat).toEqual([{ lines: registration, listed: 3 }])
    // Not answered yet: none, and not the staged rows.
    expect(approvalPreviewOf(supplierInvoice, []).verifikat).toEqual([])

    const many = Array.from({ length: APPROVAL_PREVIEW_ROWS + 2 }, () => ({ account_number: '6110', debit_amount: 1, credit_amount: 0 }))
    const roomy = approvalPreviewOf(supplierInvoice, [many])
    expect(roomy.verifikat).toEqual([{ lines: many, listed: APPROVAL_PREVIEW_ROWS }])
    expect(roomy.truncated).toBe(true)
  })

  it('a proposal that books nothing: its facts only', () => {
    const preview = approvalPreviewOf(op({ operation_type: 'create_customer', preview_data: { name: 'Provkund Äng AB', customer_type: 'swedish_business' } }))
    expect(preview.facts.map((fact) => fact.id)).toEqual(['name', 'customer_type'])
    expect(preview.verifikat).toEqual([])
  })

  it('a payment matched to an invoice whose sale is booked first: both verifikat, the sale first', () => {
    const sale = [
      { account_number: '1510', debit_amount: 7000, credit_amount: 0 },
      { account_number: '3001', debit_amount: 0, credit_amount: 5600 },
      { account_number: '2611', debit_amount: 0, credit_amount: 1400 },
    ]
    const payment = [{ account_number: '1930', debit: 7000, credit: 0 }, { account_number: '1510', debit: 0, credit: 7000 }]
    const preview = approvalPreviewOf(
      op({ operation_type: 'match_transaction_invoice', preview_data: { invoice_number: '186', expected_lines: payment, sale_entry: { lines: sale } } }),
    )
    expect(preview.verifikat).toEqual([
      { lines: sale, listed: 3 },
      { lines: payment, listed: 2 },
    ])
    expect(preview.truncated).toBe(false)
  })

  it('lists at most eight rows over all the verifikat, counts the rest, and keeps every row for each Summa', () => {
    const many = Array.from({ length: APPROVAL_PREVIEW_ROWS + 6 }, (_, i) => ({ account_number: '6110', debit_amount: i + 1, credit_amount: 0 }))
    const batch = approvalPreviewOf(op({ operation_type: 'bulk_book_transactions', preview_data: { lines: many } }))
    expect(batch.verifikat).toEqual([{ lines: many, listed: APPROVAL_PREVIEW_ROWS }])
    expect(batch.truncated).toBe(true)

    const entry = (amount: number) => ({
      lines: [
        { account_number: '2510', debit_amount: amount, credit_amount: 0 },
        { account_number: '1630', debit_amount: 0, credit_amount: amount },
        { account_number: '8423', debit_amount: 0, credit_amount: 0 },
      ],
    })
    const rows = approvalPreviewOf(
      op({ operation_type: 'book_skattekonto_rows', preview_data: { journal_entries: [entry(1), entry(2), entry(3), entry(4)] } }),
    )
    expect(rows.verifikat.map((v) => v.listed)).toEqual([3, 3, 2])
    expect(rows.hiddenVerifikat).toBe(1)
    expect(rows.truncated).toBe(true)
  })

  it('a type without typed fields: no facts, and never a row the preview does not state', () => {
    const preview = approvalPreviewOf(op({ operation_type: 'attach_document_to_transaction', preview_data: { document_file_name: 'kvitto.pdf' } }))
    expect(preview).toEqual({ facts: [], verifikat: [], hiddenVerifikat: 0, truncated: false })
  })
})
