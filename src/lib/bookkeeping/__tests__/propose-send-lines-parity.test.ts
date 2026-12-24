/**
 * The send dialog previews the faktureringsmetoden verifikat and, once the
 * user edits any row, books its rows verbatim (customLines). The preview must
 * therefore be the entry the server books on every other door:
 * buildInvoiceJournalEntryInput for an invoice, createCreditNoteJournalEntry
 * for a credit note. These pin that parity on the shapes the old hand-kept
 * copy (rate-grouped, default revenue account only) got wrong.
 */
import { describe, it, expect, vi } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'
import type { CreateJournalEntryInput, CreateJournalEntryLineInput, Invoice, InvoiceItem, VatTreatment } from '@/types'
import type { FormLine } from '@/components/bookkeeping/JournalEntryForm'

vi.mock('../engine', () => ({
  findFiscalPeriod: vi.fn().mockResolvedValue('period-1'),
  createJournalEntry: vi.fn().mockImplementation(
    async (_supabase: unknown, _companyId: string, _userId: string, input: CreateJournalEntryInput) => ({
      id: 'entry-1',
      ...input,
    }),
  ),
}))

const { buildInvoiceJournalEntryInput, createCreditNoteJournalEntry } = await import('../invoice-entries')
const { proposeSendLines } = await import('../propose-send-lines')
const { buildCreditNoteFields } = await import('@/lib/invoices/build-credit-note')
const { buildCreditNoteItem } = await import('@/lib/invoices/build-credit-note-item')

const supabase = {} as SupabaseClient

function item(overrides: Partial<InvoiceItem> = {}): InvoiceItem {
  return {
    id: 'item-1',
    invoice_id: 'inv-1',
    description: 'Konsulttjänst',
    quantity: 1,
    unit: 'st',
    unit_price: 1000,
    line_total: 1000,
    vat_rate: 25,
    vat_amount: 250,
    sort_order: 0,
    created_at: '2026-09-01',
    ...overrides,
  }
}

function invoice(overrides: Partial<Invoice> = {}): Invoice {
  return {
    id: 'inv-1',
    invoice_number: '2026-042',
    invoice_date: '2026-09-15',
    total: 1250,
    total_sek: null,
    subtotal: 1000,
    subtotal_sek: null,
    vat_amount: 250,
    vat_amount_sek: null,
    currency: 'SEK',
    exchange_rate: null,
    vat_treatment: 'standard_25' as VatTreatment,
    credited_invoice_id: null,
    items: [item()],
    ...overrides,
  } as Invoice
}

/** A credit note as createCreditNoteDraft writes it (buildCreditNoteFields, buildCreditNoteItem). */
function creditNote(original: Invoice, overrides: Partial<Invoice> = {}): Invoice {
  return {
    ...original,
    ...buildCreditNoteFields(original, { originalReference: original.invoice_number ?? '', today: '2026-10-19' }),
    id: 'cn-1',
    invoice_number: 'KR-2026-007',
    items: (original.items ?? []).map((i) => ({ ...i, ...buildCreditNoteItem('cn-1', i) })),
    ...overrides,
  } as Invoice
}

type AnyLine = Pick<FormLine, 'account_number' | 'dimensions'> & {
  debit_amount: number | string
  credit_amount: number | string
  line_description?: string
}

const signature = (lines: AnyLine[]) =>
  lines.map((l) => ({
    account: l.account_number,
    debit: Number(l.debit_amount) || 0,
    credit: Number(l.credit_amount) || 0,
    description: l.line_description ?? '',
    dimensions: l.dimensions && Object.keys(l.dimensions).length > 0 ? l.dimensions : undefined,
  }))

const accounts = (lines: AnyLine[]) => lines.map((l) => l.account_number)

function propose(inv: Invoice) {
  return proposeSendLines({ invoice: inv, entityType: 'aktiebolag' })
}

async function booked(inv: Invoice): Promise<CreateJournalEntryLineInput[]> {
  if (inv.credited_invoice_id) {
    const entry = await createCreditNoteJournalEntry(supabase, 'company-1', 'user-1', inv, 'aktiebolag')
    return entry!.lines as unknown as CreateJournalEntryLineInput[]
  }
  const input = await buildInvoiceJournalEntryInput(supabase, 'company-1', inv, 'aktiebolag')
  return input!.lines
}

async function expectParity(inv: Invoice) {
  const proposed = propose(inv)
  expect(proposed.length).toBeGreaterThan(0)
  expect(signature(proposed)).toEqual(signature(await booked(inv)))
  return proposed
}

describe('proposeSendLines proposes what the server books', () => {
  it('credits an item on its own revenue account, not the VAT rate default', async () => {
    const inv = invoice({ items: [item({ revenue_account: '3041' })] })
    const proposed = await expectParity(inv)
    expect(accounts(proposed)).toEqual(['1510', '3041', '2611'])
  })

  it('an invoice imported at its rounded total shows the 3740 row the issue books', async () => {
    // Rows 8 862 + 2 215,50 moms = 11 077,50 under a total of 11 078.
    const inv = invoice({
      total: 11078,
      subtotal: 8862.5,
      vat_amount: 2215.5,
      items: [item({ unit_price: 8862, line_total: 8862, vat_amount: 2215.5 })],
    })
    const proposed = await expectParity(inv)
    expect(proposed.map((l) => [l.account_number, l.debit_amount, l.credit_amount])).toEqual([
      ['1510', '11078', ''],
      ['3001', '', '8862'],
      ['2611', '', '2215.5'],
      ['3740', '', '0.5'],
    ])
  })

  it('goods delivered to another EU country book 3108, not 3308 (#2906)', async () => {
    const inv = invoice({
      vat_treatment: 'reverse_charge',
      delivery_country: 'DE',
      total: 1000,
      vat_amount: 0,
      items: [item({ vat_rate: 0, vat_amount: 0 })],
    })
    const proposed = await expectParity(inv)
    expect(accounts(proposed)).toEqual(['1510', '3108'])
  })

  it('goods exported outside the EU book 3105, not 3305 (#2906)', async () => {
    const inv = invoice({
      vat_treatment: 'export',
      delivery_country: 'NO',
      total: 1000,
      vat_amount: 0,
      items: [item({ vat_rate: 0, vat_amount: 0 })],
    })
    const proposed = await expectParity(inv)
    expect(accounts(proposed)).toEqual(['1510', '3105'])
  })

  it('items tagged differently keep their own revenue lines and merged bags', async () => {
    const inv = invoice({
      total: 2500,
      subtotal: 2000,
      vat_amount: 500,
      default_dimensions: { '6': 'P1' },
      items: [
        item({ id: 'a', dimensions: { '1': 'K1' } }),
        item({ id: 'b', dimensions: { '1': 'K2' } }),
      ],
    })
    const proposed = await expectParity(inv)
    expect(proposed.filter((l) => l.account_number === '3001').map((l) => l.dimensions)).toEqual([
      { '6': 'P1', '1': 'K1' },
      { '6': 'P1', '1': 'K2' },
    ])
    expect(proposed.find((l) => l.account_number === '1510')?.dimensions).toEqual({ '6': 'P1' })
  })

  it('a negative row on its own account books as a debit, never a negative credit', async () => {
    const inv = invoice({
      total: 1000,
      subtotal: 800,
      vat_amount: 200,
      items: [
        item(),
        item({ id: 'rabatt', description: 'Rabatt', revenue_account: '3730', unit_price: -200, line_total: -200, vat_amount: -50 }),
      ],
    })
    const proposed = await expectParity(inv)
    expect(proposed.find((l) => l.account_number === '3730')).toMatchObject({ debit_amount: '200', credit_amount: '' })
    for (const line of proposed) {
      expect(parseFloat(line.debit_amount) || 0).toBeGreaterThanOrEqual(0)
      expect(parseFloat(line.credit_amount) || 0).toBeGreaterThanOrEqual(0)
    }
  })

  it('ROT: 1513 per item, 1510 carries the customer share', async () => {
    // 1 000 labour + 25 % = 1 250; ROT 30 % = 375.
    const inv = invoice({ items: [item({ deduction_type: 'rot', revenue_account: '3041' })] })
    const proposed = await expectParity(inv)
    expect(accounts(proposed)).toEqual(['1510', '1513', '3041', '2611'])
    expect(proposed.find((l) => l.account_number === '1510')?.debit_amount).toBe('875')
  })

  it('a periodiserad row previews the 29xx interim account it books', async () => {
    const inv = invoice({
      items: [item({ accrual_period_start: '2026-10-01', accrual_period_end: '2027-09-30' })],
    })
    const proposed = await expectParity(inv)
    expect(accounts(proposed)).toEqual(['1510', '2970', '2611'])
  })

  it('a credit note reverses the original item account (3041), not 3001', async () => {
    const inv = creditNote(invoice({ items: [item({ revenue_account: '3041' })] }))
    const proposed = await expectParity(inv)
    expect(proposed.find((l) => l.account_number === '3041')?.debit_amount).toBe('1000')
    expect(proposed.find((l) => l.account_number === '1510')?.credit_amount).toBe('1250')
    expect(accounts(proposed)).not.toContain('3001')
  })

  it('a credit note credits back a rabatt row the original debited (accounted#58)', async () => {
    const inv = creditNote(invoice({
      total: 1000,
      subtotal: 800,
      vat_amount: 200,
      items: [
        item(),
        item({ id: 'rabatt', description: 'Rabatt', revenue_account: '3730', unit_price: -200, line_total: -200, vat_amount: -50 }),
      ],
    }))
    const proposed = await expectParity(inv)
    expect(proposed.find((l) => l.account_number === '3730')).toMatchObject({ debit_amount: '', credit_amount: '200' })
    expect(proposed.find((l) => l.account_number === '2611')?.debit_amount).toBe('200')
    expect(proposed.find((l) => l.account_number === '1510')?.credit_amount).toBe('1000')
  })

  it('a credit note on a periodiserad row reverses the 29xx interim account', async () => {
    const inv = creditNote(invoice({
      items: [item({ accrual_period_start: '2026-10-01', accrual_period_end: '2027-09-30' })],
    }))
    const proposed = await expectParity(inv)
    expect(accounts(proposed)).toEqual(['2970', '2611', '1510'])
  })

  it('a credit note of goods abroad reverses 3108 with item bags', async () => {
    const inv = creditNote(invoice({
      vat_treatment: 'reverse_charge',
      delivery_country: 'DE',
      total: 1000,
      vat_amount: 0,
      default_dimensions: { '6': 'P1' },
      items: [item({ vat_rate: 0, vat_amount: 0, dimensions: { '1': 'K1' } })],
    }))
    const proposed = await expectParity(inv)
    expect(proposed.find((l) => l.account_number === '3108')?.dimensions).toEqual({ '6': 'P1', '1': 'K1' })
  })

  it('EUR with a rate converts every leg the way the server does', async () => {
    const inv = invoice({ currency: 'EUR', exchange_rate: 11.5, items: [item({ revenue_account: '3041' })] })
    const proposed = await expectParity(inv)
    expect(proposed.find((l) => l.account_number === '1510')?.debit_amount).toBe('14375')
  })

  it('an invoice without items proposes the header fallback the server books', async () => {
    const inv = invoice({ items: [] })
    const proposed = await expectParity(inv)
    expect(accounts(proposed)).toEqual(['1510', '3001', '2611'])
  })
})

describe('rows edited in the dialog before the invoice had its number', () => {
  // Its confirm can create the invoice too: the rows were made before that.
  const draft = invoice({ id: '7c9e6679-7425-40de-944b-e07fc1f90ae7', invoice_number: null })

  async function bookedAs(numbered: Invoice, edit: (line: CreateJournalEntryLineInput) => CreateJournalEntryLineInput) {
    const customLines = propose(draft).map(({ account_number, debit_amount, credit_amount, line_description, dimensions }) =>
      edit({ account_number, debit_amount: Number(debit_amount) || 0, credit_amount: Number(credit_amount) || 0, line_description, dimensions }),
    )
    const input = await buildInvoiceJournalEntryInput(supabase, 'company-1', numbered, 'aktiebolag', undefined, { customLines })
    return input!.lines
  }

  it.each(['2026-042', 'A$&7'])('are booked with the number the confirm gave it: %s', async (invoice_number) => {
    const numbered = { ...draft, invoice_number }
    expect(signature(await bookedAs(numbered, (line) => line))).toEqual(signature(await booked(numbered)))
  })

  it('keep every text a person wrote', async () => {
    const own = ['Konsultation, etapp 1', 'Enligt utkast 1a2b3c4d', '']
    const lines = await bookedAs({ ...draft, invoice_number: '2026-042' }, (line) => ({ ...line, line_description: own[['1510', '3001', '2611'].indexOf(line.account_number)] }))
    expect(lines.map((line) => line.line_description)).toEqual(own)
  })
})
