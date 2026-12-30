/**
 * The question before the same invoice or receipt is booked again
 * (lib/operations/booked-invoice-warning.ts): it names the verifikat, and it
 * is not asked of a payment, a part of the invoice or another document.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { bookedInvoicesOf, bookedInvoiceWarnings } from '../booked-invoice-warning'
import { bookingLines, database, paymentLines, purchaseLines, verifikat, type Row } from './booked-tables'

const COMPANY = 'co-1'
const log = { warn: vi.fn() }

/** An invented invoice of 1 250 kr, as an inbox item. */
function item(id: string, overrides: Row = {}, read: { kind?: string | null; name?: string | null; invoice?: Row; totals?: Row } = {}): Row {
  return {
    id,
    kind_hint: null,
    email_subject: null,
    resend_email_id: null,
    created_at: id === 'old' ? '2026-11-03T09:00:00Z' : '2026-12-20T09:00:00Z',
    status: 'received',
    document_id: `doc-${id}`,
    matched_supplier_id: null,
    matched_transaction_id: null,
    created_supplier_invoice_id: null,
    created_journal_entry_id: null,
    routed_to_arkiv_at: null,
    document_hold: null,
    extracted_data: {
      documentKind: read.kind === undefined ? 'supplier_invoice' : read.kind,
      supplier: { name: read.name === undefined ? 'Exempel AB' : read.name },
      invoice: { invoiceNumber: '1042', invoiceDate: '2026-11-01', currency: 'SEK', ...read.invoice },
      totals: { total: 1250, ...read.totals },
    },
    ...overrides,
  }
}

const booked = (overrides: Row = {}, read?: Parameters<typeof item>[2]) => item('old', { created_journal_entry_id: 'je-1', ...overrides }, read)
const A123 = verifikat('je-1', 123, purchaseLines(1250))

const ask = (db: ReturnType<typeof database>, asked: Partial<Parameters<typeof bookedInvoiceWarnings>[2]> = {}) =>
  bookedInvoiceWarnings(db.supabase, COMPANY, { inboxItemId: 'new', lines: purchaseLines(1250), ...asked }, log)

beforeEach(() => vi.clearAllMocks())

describe('bookedInvoiceWarnings: names where the invoice is booked', () => {
  it('names the number, the supplier and the verifikat, in both languages', async () => {
    const db = database({ invoice_inbox_items: [item('new'), booked()], journal_entries: [A123] })
    expect(await ask(db)).toEqual([
      {
        code: 'INVOICE_ALREADY_BOOKED',
        message_sv: 'Fakturanummer 1042 från Exempel AB är redan bokfört på verifikat A123. Är det en kopia ska den inte bokföras igen.',
        message_en: 'Invoice number 1042 from Exempel AB is already booked on voucher A123. If this is a copy, do not book it again.',
        details: { journal_entry_id: 'je-1', voucher: 'A123', matched_on: 'number' },
      },
    ])
  })

  it('reads the underlag of the bank row, and the one pinned on it', async () => {
    const db = database({ invoice_inbox_items: [item('new', { matched_transaction_id: 'tx-1' }), booked()], journal_entries: [A123] })
    expect(await ask(db, { inboxItemId: null, transactionIds: ['tx-1'] })).toHaveLength(1)
    expect(await ask(db, { inboxItemId: null, transactionIds: ['tx-2'] })).toEqual([])
    expect(await ask(db, { inboxItemId: null, transactionIds: ['tx-2'], documentId: 'doc-new' })).toHaveLength(1)
  })

  it('calls a receipt a receipt, and a document with no number by its supplier', async () => {
    const receipt = { kind: 'receipt' }
    const numbered = database({ invoice_inbox_items: [item('new', {}, receipt), booked({}, receipt)], journal_entries: [A123] })
    expect((await ask(numbered))[0]?.message_sv).toContain('Kvittonummer 1042 från Exempel AB är redan bokfört på verifikat A123.')

    // Read before documents had a type: nothing says it is a receipt.
    const untyped = { kind: null }
    const old = database({ invoice_inbox_items: [item('new', {}, untyped), booked({}, untyped)], journal_entries: [A123] })
    expect((await ask(old))[0]?.message_sv).toContain('Fakturanummer 1042 från Exempel AB är redan bokfört på verifikat A123.')

    const noNumber = { kind: 'receipt', invoice: { invoiceNumber: null } }
    const bySubject = database({
      invoice_inbox_items: [item('new', { email_subject: 'Kvitto #77' }, noNumber), booked({ email_subject: 'VB: Kvitto #77' }, noNumber)],
      journal_entries: [A123],
    })
    expect((await ask(bySubject))[0]?.message_sv).toContain('Samma underlag från Exempel AB är redan bokfört på verifikat A123.')
  })

  it('asks on the same OCR only with the same supplier, date and amount', async () => {
    const ocr = { invoice: { invoiceNumber: null, paymentReference: '5551 2345 67' } }
    const twin = { invoice: { paymentReference: '5551234567' } }
    const same = database({ invoice_inbox_items: [item('new', {}, ocr), booked({}, twin)], journal_entries: [A123] })
    expect(await ask(same)).toEqual([
      expect.objectContaining({
        message_sv: 'OCR-nummer 5551 2345 67 från Exempel AB, med samma datum och belopp, är redan bokfört på verifikat A123. Är det en kopia ska den inte bokföras igen.',
        details: expect.objectContaining({ matched_on: 'ocr' }),
      }),
    ])
    // A supplier that prints one OCR on every invoice: next month's is another invoice.
    const nextMonth = { invoice: { ...ocr.invoice, invoiceDate: '2026-12-01' } }
    const other = database({ invoice_inbox_items: [item('new', {}, nextMonth), booked({}, twin)], journal_entries: [A123] })
    expect(await ask(other)).toEqual([])
    // An invoice and its receipt share it, and are a pair and no copies.
    const receipt = database({ invoice_inbox_items: [item('new', {}, { ...ocr, kind: 'receipt' }), booked({}, twin)], journal_entries: [A123] })
    expect(await ask(receipt)).toEqual([])
  })

  it('reads a document pinned on the bank row with its mail, also when its item is not matched to the row', async () => {
    const noNumber = { kind: 'receipt', invoice: { invoiceNumber: null } }
    const db = database({
      invoice_inbox_items: [item('new', { email_subject: 'Kvitto #77' }, noNumber), booked({ email_subject: 'VB: Kvitto #77' }, noNumber)],
      transactions: [bankRow('tx-1', -1250, 'doc-new')], document_attachments: [{ id: 'doc-new', extracted_data: item('new', {}, noNumber).extracted_data }], journal_entries: [A123],
    })
    expect(await ask(db, onRow)).toEqual([expect.objectContaining({ details: expect.objectContaining({ voucher: 'A123', matched_on: 'subject' }) })])
  })

  it('names one verifikat once, however many of its underlag are booked again', async () => {
    const second = { invoice: { invoiceNumber: '1043' } }
    const db = database({
      invoice_inbox_items: [
        item('new', { matched_transaction_id: 'tx-1' }), item('new-2', { matched_transaction_id: 'tx-1' }, second),
        booked(), item('old-2', { created_journal_entry_id: 'je-1' }, second),
      ],
      journal_entries: [A123],
    })
    expect(await ask(db, { inboxItemId: null, transactionIds: ['tx-1'], lines: purchaseLines(2500) })).toHaveLength(1)
  })
})

/** The same invoice as a file that never was an inbox item. */
const file = (id: string, overrides: Row = {}): Row => ({
  id, is_current_version: true, journal_entry_id: null, link_struck_at: null, inbox_items: [], extracted_data: item(id).extracted_data, ...overrides,
})
const onRow = { inboxItemId: null, transactionIds: ['tx-1'] }
const bankRow = (id: string, amount: number, document_id: string | null = null): Row => ({ id, amount, document_id })

describe('bookedInvoiceWarnings: a file that never was in the Inkorg', () => {
  const row = { transactions: [bankRow('tx-1', -1250, 'file-new')] }

  it('is asked about when it is pinned on the bank row, or on its way there', async () => {
    const db = database({ ...row, document_attachments: [file('file-new')], invoice_inbox_items: [booked()], journal_entries: [A123] })
    expect(await ask(db, onRow)).toEqual([expect.objectContaining({ details: { journal_entry_id: 'je-1', voucher: 'A123', matched_on: 'number' } })])
    expect(await ask(db, { inboxItemId: null, documentId: 'file-new' })).toHaveLength(1)
    expect(await ask(db, { inboxItemId: null, transactionIds: ['tx-2'] })).toEqual([])
  })

  it('is found when it is what the invoice was booked from', async () => {
    const against = (old: Row) => ask(database({ invoice_inbox_items: [item('new')], document_attachments: [file('file-old', { journal_entry_id: 'je-1', ...old })], journal_entries: [A123] }))
    expect(await against({})).toEqual([expect.objectContaining({ details: { journal_entry_id: 'je-1', voucher: 'A123', matched_on: 'number' } })])
    // Taken off its verifikat, replaced by a newer version, or an inbox item's own: that one is read with its mail.
    expect(await against({ link_struck_at: '2026-12-01T10:00:00Z' })).toEqual([])
    expect(await against({ is_current_version: false })).toEqual([])
    expect(await against({ inbox_items: [{ id: 'half-of-a-pair' }] })).toEqual([])
    expect(await against({ company_id: 'co-2' })).toEqual([])
  })
})

describe('bookedInvoiceWarnings: the document itself is on a verifikat', () => {
  const onEntry = (created_journal_entry_id: string) => item('new', { matched_transaction_id: 'tx-1', created_journal_entry_id })
  const itself = [expect.objectContaining({
    message_sv: 'Fakturanummer 1042 från Exempel AB är redan bokfört på verifikat A123. Är det en kopia ska den inte bokföras igen.',
    details: { journal_entry_id: 'je-1', voucher: 'A123', matched_on: 'document' },
  })]

  it('names it on a second bank row, an inbox item or a file', async () => {
    expect(await ask(database({ invoice_inbox_items: [onEntry('je-1')], journal_entries: [A123] }), onRow)).toEqual(itself)
    const onFile = database({ transactions: [bankRow('tx-1', -1250, 'file')], document_attachments: [file('file', { journal_entry_id: 'je-1' })], journal_entries: [A123] })
    expect(await ask(onFile, onRow)).toEqual(itself)
    // The original an agent puts a copy of on the row.
    expect(await ask(onFile, { inboxItemId: null, documentId: 'file' })).toEqual(itself)
  })

  it('follows it to the bank row that is booked, when nothing on the document says so', async () => {
    const elsewhere = item('new', { matched_transaction_id: 'tx-9' })
    const db = database({ invoice_inbox_items: [elsewhere], transactions: [{ id: 'tx-9', journal_entry_id: 'je-1' }], transaction_voucher_links: [], journal_entries: [A123] })
    expect(await ask(db)).toEqual(itself)
  })

  it('names its copy instead once that verifikat is reversed', async () => {
    const reversed = verifikat('je-2', 122, purchaseLines(1250), { status: 'reversed' })
    const db = database({ invoice_inbox_items: [onEntry('je-2'), booked()], journal_entries: [reversed, A123] })
    expect(await ask(db, onRow)).toEqual([expect.objectContaining({ details: { journal_entry_id: 'je-1', voucher: 'A123', matched_on: 'number' } })])
  })

  it('is quiet about a document that is no one purchase: a bank\'s statement is the underlag of every fee on it', async () => {
    const statement = (total: number | null) => item('new', { matched_transaction_id: 'tx-1', created_journal_entry_id: 'je-1' }, { kind: 'other', totals: { total } })
    for (const total of [null, 1250]) {
      expect(await ask(database({ invoice_inbox_items: [statement(total)], journal_entries: [A123] }), onRow)).toEqual([])
    }
  })

  it('is quiet while the parts stay within its total', async () => {
    const db = database({ invoice_inbox_items: [onEntry('je-1')], journal_entries: [verifikat('je-1', 123, purchaseLines(500))] })
    expect(await ask(db, { ...onRow, lines: purchaseLines(750) })).toEqual([])
    expect(await ask(db, { ...onRow, lines: purchaseLines(1250) })).toHaveLength(1)
  })

  it('calls it by its supplier when it carries no number', async () => {
    const noNumber = item('new', { matched_transaction_id: 'tx-1', created_journal_entry_id: 'je-1' }, { kind: 'receipt', invoice: { invoiceNumber: null } })
    expect((await ask(database({ invoice_inbox_items: [noNumber], journal_entries: [A123] }), onRow))[0]?.message_sv).toContain('Samma underlag från Exempel AB är redan bokfört på verifikat A123.')
  })
})

describe('bookedInvoiceWarnings: a verifikat the person already went past', () => {
  it('is not asked about twice, while another one still is', async () => {
    const past = { dismissedEntryId: 'je-1' }
    expect(await ask(database({ invoice_inbox_items: [item('new'), booked()], journal_entries: [A123] }), past)).toEqual([])
    const twice = database({
      invoice_inbox_items: [item('new'), booked(), item('older', { created_journal_entry_id: 'je-2' })],
      journal_entries: [A123, verifikat('je-2', 124, purchaseLines(1250))],
    })
    expect(await ask(twice, past)).toEqual([expect.objectContaining({ details: expect.objectContaining({ voucher: 'A124' }) })])
    // Registered and on no verifikat yet: none was dismissed.
    const registeredOnly = database({
      invoice_inbox_items: [item('new'), booked({ created_journal_entry_id: null, created_supplier_invoice_id: 'si-1' })],
      supplier_invoices: [{ id: 'si-1', status: 'registered', registration_journal_entry_id: null, payment_journal_entry_id: null }],
    })
    for (const dismissedEntryId of ['je-1', null, undefined]) expect(await ask(registeredOnly, { dismissedEntryId })).toHaveLength(1)
  })
})

describe('bookedInvoiceWarnings: a registered supplier invoice', () => {
  const registered = booked({ created_journal_entry_id: null, created_supplier_invoice_id: 'si-1' })
  const invoice = (overrides: Row = {}): Row => ({ id: 'si-1', status: 'registered', registration_journal_entry_id: 'je-1', payment_journal_entry_id: null, ...overrides })

  it('names its registration, and is never taken for a part of the invoice', async () => {
    const db = database({
      invoice_inbox_items: [item('new'), registered],
      supplier_invoices: [invoice()],
      journal_entries: [verifikat('je-1', 123, purchaseLines(500, '2440'), { source_type: 'supplier_invoice_registered' })],
    })
    expect(await ask(db, { lines: purchaseLines(500) })).toEqual([
      expect.objectContaining({ details: { journal_entry_id: 'je-1', voucher: 'A123', supplier_invoice_id: 'si-1', matched_on: 'number' } }),
    ])
  })

  it('says it is registered, and paid when it is, when no verifikat of the purchase is known', async () => {
    const known = (overrides: Row, journal_entries: Row[] = []) =>
      ask(database({ invoice_inbox_items: [item('new'), registered], supplier_invoices: [invoice({ registration_journal_entry_id: null, ...overrides })], journal_entries }))
    // Under kontantmetoden the payment books it: that is where the purchase belongs.
    expect(await known({})).toEqual([
      expect.objectContaining({
        message_sv: 'Fakturanummer 1042 från Exempel AB är redan registrerat som leverantörsfaktura. Bokför köpet från den fakturan i stället, så bokförs det inte två gånger.',
        message_en: 'Invoice number 1042 from Exempel AB is already registered as a supplier invoice. Book the purchase from that invoice instead, so it is not booked twice.',
        details: { supplier_invoice_id: 'si-1', matched_on: 'number' },
      }),
    ])
    // Moved in as paid from another system: nothing is left to book from it, and where it was booked is not known.
    const paid = [expect.objectContaining({
      message_sv: 'Fakturanummer 1042 från Exempel AB är redan registrerat som en betald leverantörsfaktura. Är det en kopia ska den inte bokföras igen.',
      message_en: 'Invoice number 1042 from Exempel AB is already registered as a paid supplier invoice. If this is a copy, do not book it again.',
      details: { supplier_invoice_id: 'si-1', matched_on: 'number' },
    })]
    expect(await known({ status: 'paid' })).toEqual(paid)
    // Its payment alone is no booking of the purchase to name.
    expect(await known({ status: 'paid', payment_journal_entry_id: 'je-pay' }, [verifikat('je-pay', 124, paymentLines(1250))])).toEqual(paid)
  })

  it('names the verifikat a payment settled it with, when that one books the purchase', async () => {
    const settled = invoice({ status: 'paid', registration_journal_entry_id: null, payments: [{ journal_entry_id: 'je-1' }] })
    const db = database({ invoice_inbox_items: [item('new'), registered], supplier_invoices: [settled], journal_entries: [A123] })
    expect(await ask(db)).toEqual([expect.objectContaining({ details: { journal_entry_id: 'je-1', voucher: 'A123', supplier_invoice_id: 'si-1', matched_on: 'number' } })])
  })

  it('says nothing of one that is credited or reversed', async () => {
    for (const status of ['credited', 'reversed']) {
      const db = database({ invoice_inbox_items: [item('new'), registered], supplier_invoices: [invoice({ status })], journal_entries: [A123] })
      expect(await ask(db)).toEqual([])
    }
  })

  it('finds one typed into the register by hand, on the supplier card the document was read to', async () => {
    const typed: Row = {
      id: 'si-9', supplier_id: 'sup-1', supplier_invoice_number: '1042', arrival_number: 7, invoice_date: '2026-11-01', total: 1250, currency: 'SEK',
      ore_rounding: false, status: 'paid', payment_reference: null, registration_journal_entry_id: 'je-1', payment_journal_entry_id: null,
    }
    const rows = { supplier_invoices: [typed], journal_entries: [A123] }
    const db = database({ invoice_inbox_items: [item('new', { matched_supplier_id: 'sup-1' })], ...rows })
    expect(await ask(db)).toEqual([
      expect.objectContaining({ details: { journal_entry_id: 'je-1', voucher: 'A123', supplier_invoice_id: 'si-9', matched_on: 'number' } }),
    ])
    // A registration that was reversed is no booking to name.
    const undone = database({ invoice_inbox_items: [item('new', { matched_supplier_id: 'sup-1' })], ...rows, journal_entries: [{ ...A123, status: 'reversed' }] })
    expect((await ask(undone))[0]).toMatchObject({ message_sv: expect.stringContaining('är redan registrerat som en betald leverantörsfaktura.'), details: { supplier_invoice_id: 'si-9' } })
    // Read to no supplier card: the register is not asked.
    expect(await ask(database({ invoice_inbox_items: [item('new')], ...rows }))).toEqual([])
  })
})

describe('bookedInvoiceWarnings: what is not asked about', () => {
  const twins = { invoice_inbox_items: [item('new'), booked()], journal_entries: [A123] }

  it('the payment of a booked invoice, with or without a bank fee, a refund and a transfer, with nothing read', async () => {
    for (const lines of [paymentLines(1250), bookingLines(['2440', 1250, 0], ['6570', 10, 0], ['1930', 0, 1260]), bookingLines(['1930', 1250, 0], ['5410', 0, 1250]), bookingLines(['1940', 1250, 0], ['1930', 0, 1250])]) {
      const db = database(twins)
      expect(await ask(db, { lines })).toEqual([])
      expect(db.tables()).toEqual([])
    }
  })

  it('another number, another amount, another company', async () => {
    const against = (twin: Row) => ask(database({ invoice_inbox_items: [item('new'), twin], journal_entries: [A123] }))
    expect(await against(booked({}, { invoice: { invoiceNumber: '1043' } }))).toEqual([])
    expect(await against(booked({}, { totals: { total: 1251 } }))).toEqual([])
    expect(await against(booked({ company_id: 'co-2' }))).toEqual([])
  })

  it('a reversed verifikat, and one that only pays', async () => {
    // In dollars, where no part of the invoice is weighed: only what the verifikat is decides.
    const dollars = { invoice: { currency: 'USD' } }
    const on = (entry: Row) => ask(database({ invoice_inbox_items: [item('new', {}, dollars), booked({}, dollars)], journal_entries: [entry] }))
    expect(await on(A123)).toHaveLength(1)
    expect(await on(verifikat('je-1', 123, purchaseLines(1250), { status: 'reversed' }))).toEqual([])
    expect(await on(verifikat('je-1', 123, paymentLines(1250)))).toEqual([])
    expect(await on(verifikat('je-1', 123, bookingLines(['2440', 1250, 0], ['6570', 10, 0], ['1930', 0, 1260])))).toEqual([])
  })

  it('an invoice booked in parts, until the parts pass its total', async () => {
    const db = database({ ...twins, journal_entries: [verifikat('je-1', 123, purchaseLines(500))] })
    expect(await ask(db, { lines: purchaseLines(750) })).toEqual([])
    expect(await ask(db, { lines: purchaseLines(1250) })).toHaveLength(1)
  })

  it('reads parts in kronor only: the verifikat of a foreign invoice are in another currency than its total', async () => {
    const dollars = { invoice: { currency: 'USD' } }
    const db = database({ invoice_inbox_items: [item('new', {}, dollars), booked({}, dollars)], journal_entries: [verifikat('je-1', 123, purchaseLines(500))] })
    expect(await ask(db, { lines: purchaseLines(500) })).toHaveLength(1)
  })

  it('a part of the invoice in a samlingsverifikat, by what its own bank row carries', async () => {
    const paid = (amount: number) => database({
      invoice_inbox_items: [item('new', { matched_transaction_id: 'tx-1' }), booked()],
      transactions: [bankRow('tx-1', -amount), bankRow('tx-2', -1000)],
      journal_entries: [verifikat('je-1', 123, purchaseLines(500))],
    })
    const both = { inboxItemId: null, transactionIds: ['tx-1', 'tx-2'] }
    expect(await ask(paid(750), { ...both, lines: purchaseLines(1750) })).toEqual([])
    expect(await ask(paid(1250), { ...both, lines: purchaseLines(2250) })).toHaveLength(1)
  })
})

describe('bookedInvoiceWarnings: at a door', () => {
  it('works the lines out only once a copy is found, and asks nothing when they post nothing', async () => {
    const lines = vi.fn(async () => purchaseLines(1250))
    expect(await ask(database({ invoice_inbox_items: [item('new')] }), { lines })).toEqual([])
    expect(lines).not.toHaveBeenCalled()

    const db = database({ invoice_inbox_items: [item('new'), booked()], journal_entries: [A123] })
    expect(await ask(db, { lines })).toHaveLength(1)
    expect(lines).toHaveBeenCalledTimes(1)
    expect(await ask(db, { lines: async () => null })).toEqual([])
    expect(await ask(db, { lines: async () => paymentLines(1250) })).toEqual([])
  })

  it('reads the underlag of many bank rows a slice at a time', async () => {
    const db = database({ invoice_inbox_items: [item('new', { matched_transaction_id: 'tx-150' }), booked()], journal_entries: [A123] })
    const transactionIds = Array.from({ length: 200 }, (_, i) => `tx-${i}`)
    expect(await ask(db, { inboxItemId: null, transactionIds })).toHaveLength(1)
    const slices = db.findCalls('invoice_inbox_items', 'in').filter(([column]) => column === 'matched_transaction_id')
    expect(slices.map(([, ids]) => (ids as string[]).length)).toEqual([100, 100])
  })

  it('asks about each of many underlag, in the order they are booked', async () => {
    const numbers = Array.from({ length: 20 }, (_, i) => 1101 + i)
    const db = database({
      invoice_inbox_items: numbers.flatMap((number, i) => [
        item(`new-${number}`, { matched_transaction_id: `tx-${i}` }, { invoice: { invoiceNumber: String(number) } }),
        booked({ id: `old-${number}`, created_journal_entry_id: `je-${number}` }, { invoice: { invoiceNumber: String(number) } }),
      ]),
      journal_entries: numbers.map((number) => verifikat(`je-${number}`, number, purchaseLines(1250))),
    })
    const warnings = await ask(db, { inboxItemId: null, transactionIds: numbers.map((_, i) => `tx-${i}`), lines: purchaseLines(20 * 1250) })
    expect(warnings.map((w) => w.details.voucher)).toEqual(numbers.map((number) => `A${number}`))
  })

  it('never stops a booking on lines it cannot read', async () => {
    const db = database({ invoice_inbox_items: [item('new'), booked()], journal_entries: [A123] })
    expect(await ask(db, { lines: [{ debit_amount: 1250, credit_amount: 0 }] as never })).toEqual([])
    expect(log.warn).toHaveBeenCalledTimes(1)
  })

  it('never stops a booking when something cannot be read', async () => {
    for (const failing of ['invoice_inbox_items', 'journal_entries', 'transactions', 'document_attachments']) {
      log.warn.mockClear()
      const db = database({ invoice_inbox_items: [item('new'), booked()], journal_entries: [A123] })
      db.setTable(failing, { data: null, error: { message: 'boom' } })
      expect(await ask(db, { transactionIds: ['tx-1'] })).toEqual([])
      expect(log.warn).toHaveBeenCalledTimes(1)
      // A caller that must not book on an unread answer gets the failure.
      await expect(bookedInvoicesOf(db.supabase, COMPANY, { inboxItemId: 'new', transactionIds: ['tx-1'], lines: purchaseLines(1250) })).rejects.toThrow('boom')
    }
  })

  it('takes no copy for unbooked when the verifikat of its bank row cannot be read', async () => {
    const onItsRow = {
      'by its row alone': booked({ created_journal_entry_id: null, matched_transaction_id: 'tx-9' }),
      'by its row again after a storno': booked({ created_journal_entry_id: 'je-reversed', matched_transaction_id: 'tx-9' }),
    }
    for (const [how, copy] of Object.entries(onItsRow)) {
      const db = database({
        invoice_inbox_items: [item('new'), copy],
        transactions: [{ id: 'tx-9', journal_entry_id: null }],
        transaction_voucher_links: [{ transaction_id: 'tx-9', journal_entry_id: 'je-1' }],
        journal_entries: [A123],
      })
      const asked = { inboxItemId: 'new', lines: purchaseLines(1250) }
      expect(await bookedInvoicesOf(db.supabase, COMPANY, asked), how).toHaveLength(1)
      db.setTable('transaction_voucher_links', { data: null, error: { message: 'boom' } })
      await expect(bookedInvoicesOf(db.supabase, COMPANY, asked), how).rejects.toThrow('boom')
    }
  })

  it('still names the copy it could read to a person, when the bank row of another item cannot be read', async () => {
    const db = database({
      invoice_inbox_items: [item('new'), booked(), item('other', { matched_transaction_id: 'tx-9' }, { name: 'Annat AB', invoice: { invoiceNumber: '77' } })],
      transactions: [{ id: 'tx-9', journal_entry_id: null }],
      journal_entries: [A123],
    })
    db.setTable('transaction_voucher_links', { data: null, error: { message: 'boom' } })
    expect((await ask(db))[0]?.details.voucher).toBe('A123')
    await expect(bookedInvoicesOf(db.supabase, COMPANY, { inboxItemId: 'new', lines: purchaseLines(1250) })).rejects.toThrow('boom')
  })
})
