/**
 * Part payments that come through debt collection, under faktureringsmetoden,
 * booked by the real settlement with the real payment verifikat: 1510 and the
 * clearing account move by the capital that was collected, never by what the
 * invoice still owes, so the two agree with the invoice and its payment rows
 * after every payment. Only the engine's own write is recorded.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { roundOre } from '@/lib/money'
import type { CreateJournalEntryInput } from '@/types'
import { createMemorySupabase, type MemorySupabase } from './memory-supabase'

vi.mock('@/lib/bookkeeping/engine', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/bookkeeping/engine')>()),
  findFiscalPeriod: vi.fn(async () => 'fp-1'),
  createJournalEntry: vi.fn(),
}))

const { createJournalEntry } = await import('@/lib/bookkeeping/engine')
const { bookCollectedPayment } = await import('../collected-payments')

const COMPANY = 'company-1'
const INVOICE = 'invoice-1'
const USER = 'user-1'

let mem: MemorySupabase
let booked: CreateJournalEntryInput[]
/** What the sale's verifikat put on 1510; the invoice's exact total unless a test says otherwise. */
let saleOn1510: number | null

/** An issued invoice of `total` kronor, handed over, and one payment row per amount the provider collected. */
function seedWorld(total: number, collected: number[], accountingMethod: 'accrual' | 'cash' = 'accrual', claim = Math.round(total)) {
  mem.seed('collection_connections', [
    { id: 'connection-1', company_id: COMPANY, route: 'fake', state: 'active', user_id: USER, consented_by: USER, clearing_account: '1689', payout_account: '1930' },
  ])
  mem.seed('collection_cases', [{ id: 'case-1', company_id: COMPANY, invoice_id: INVOICE, connection_id: 'connection-1', opened_by: USER, claim_amount: claim }])
  mem.seed('company_settings', [{ company_id: COMPANY, accounting_method: accountingMethod, entity_type: 'aktiebolag' }])
  mem.seed('invoices', [
    {
      id: INVOICE,
      company_id: COMPANY,
      invoice_number: 'F-1',
      document_type: 'invoice',
      status: 'overdue',
      currency: 'SEK',
      total,
      paid_amount: 0,
      remaining_amount: total,
      journal_entry_id: accountingMethod === 'accrual' ? 'je-sale' : null,
      vat_treatment: 'standard_25',
      subtotal: roundOre(total / 1.25),
      vat_amount: roundOre(total - roundOre(total / 1.25)),
    },
  ])
  mem.seed(
    'collection_collected_payments',
    collected.map((capital_paid, i) => ({
      id: `collected-${i + 1}`,
      company_id: COMPANY,
      case_id: 'case-1',
      invoice_id: INVOICE,
      provider_payment_ref: `pay-${i + 1}`,
      paid_at: `2026-09-2${i + 1}`,
      total: capital_paid,
      capital_paid,
      to_creditor_other: 0,
      to_agency: 0,
      status: 'pending',
    })),
  )
}

/** The payment record is archived before the verifikat and linked to it after. */
const archiveRecord = async () => {
  const id = `record-${mem.rows('document_attachments').length + 1}`
  mem.seed('document_attachments', [{ id, company_id: COMPANY, journal_entry_id: null, file_name: 'record.pdf' }])
  return id
}

const book = (n: number) => bookCollectedPayment({ db: mem.client, companyId: COMPANY, archiveRecord }, `collected-${n}`, { userId: USER })

/** Debit less credit on an account over every verifikat booked so far. */
const moved = (account: string) =>
  roundOre(
    booked
      .flatMap((input) => input.lines)
      .filter((line) => line.account_number === account)
      .reduce((sum, line) => sum + (line.debit_amount ?? 0) - (line.credit_amount ?? 0), 0),
  )

beforeEach(() => {
  mem = createMemorySupabase()
  booked = []
  saleOn1510 = null
  // What 1510 carries of the invoice: the sale, less what the payments so far have cleared.
  mem.rpcs.set('document_carried_sek', () => ({ ok: true, sek: roundOre((saleOn1510 ?? (mem.rows('invoices')[0]!.total as number)) + moved('1510')) }))
  vi.mocked(createJournalEntry).mockImplementation(async (_db, companyId, _userId, input) => {
    booked.push(input)
    mem.seed('journal_entry_lines', input.lines.map((line, i) => ({ id: `je-${booked.length}-${i}`, journal_entry_id: `je-${booked.length}`, ...line })))
    const entry = { id: `je-${booked.length}`, company_id: companyId, status: 'posted' }
    mem.seed('journal_entries', [entry])
    return entry as never
  })
})

describe('part payments through debt collection under faktureringsmetoden', () => {
  it('clears 1510 by what was collected, and by the rest when it comes', async () => {
    seedWorld(1250, [500, 750])

    expect(await book(1)).toMatchObject({ ok: true, journalEntryId: 'je-1' })
    expect(booked[0]!.description).toContain('Delbetalning')
    expect([moved('1689'), moved('1510')]).toEqual([500, -500])
    expect(mem.rows('invoices')[0]).toMatchObject({ status: 'partially_paid', paid_amount: 500, remaining_amount: 750 })

    expect(await book(2)).toMatchObject({ ok: true, journalEntryId: 'je-2' })
    expect(booked[1]!.description).toContain('Inbetalning')
    expect([moved('1689'), moved('1510')]).toEqual([1250, -1250])
    expect(mem.rows('invoices')[0]).toMatchObject({ status: 'paid', paid_amount: 1250, remaining_amount: 0 })
  })

  it('books each of several part payments at its own öre', async () => {
    seedWorld(1000.5, [333.33, 333.33, 333.84])
    for (const n of [1, 2, 3]) {
      expect(await book(n)).toMatchObject({ ok: true, journalEntryId: `je-${n}` })
      const row = mem.rows('invoices')[0]!
      expect([moved('1689'), moved('1510')], `payment ${n}`).toEqual([row.paid_amount, -(row.paid_amount as number)])
    }
    expect(mem.rows('invoices')[0]).toMatchObject({ status: 'paid', remaining_amount: 0 })
  })

  it('books a payment of the whole invoice as before', async () => {
    seedWorld(1250, [1250])
    await book(1)
    expect(booked[0]!.description).toContain('Inbetalning')
    expect([moved('1689'), moved('1510')]).toEqual([1250, -1250])
  })
})

/**
 * The provider is given the claim as the invoice prints it ("Att betala", in
 * whole kronor unless the company turned öresavrundning off), so that is what
 * it collects. What is left of the invoice is
 * paid by it, and 3740 takes the öre, as when a bank row pays an invoice.
 */
describe('a claim collected at the rounded amount the invoice prints', () => {
  const settled = (total: number) => ({ status: 'paid', paid_amount: total, remaining_amount: 0 })
  const balanced = () => {
    for (const input of booked) {
      expect(roundOre(input.lines.reduce((sum, line) => sum + (line.debit_amount ?? 0) - (line.credit_amount ?? 0), 0))).toBe(0)
    }
  }

  it.each([
    { total: 999.75, collected: [1000], ore: -0.25 },
    { total: 1000.4, collected: [1000], ore: 0.4 },
    { total: 999.75, collected: [500, 500], ore: -0.25 },
    { total: 1000.4, collected: [300.2, 699.8], ore: 0.4 },
  ])('$total collected as $collected settles it, $ore on 3740', async ({ total, collected, ore }) => {
    seedWorld(total, collected)
    for (const n of collected.keys()) expect(await book(n + 1)).toMatchObject({ ok: true })
    balanced()
    expect(mem.rows('invoices')[0]).toMatchObject(settled(total))
    expect([moved('1689'), moved('1510'), moved('3740')]).toEqual([1000, -total, ore])
  })

  it.each([
    { collected: [1000], ore: 0 },
    { collected: [500, 500], ore: 0 },
    { collected: [500, 499.75], ore: 0.25 },
  ])('999.75 issued at 1 000 on 1510, collected as $collected, leaves nothing on 1510 or 1689', async ({ collected, ore }) => {
    seedWorld(999.75, collected)
    saleOn1510 = 1000
    for (const n of collected.keys()) expect(await book(n + 1)).toMatchObject({ ok: true })
    balanced()
    expect(mem.rows('invoices')[0]).toMatchObject(settled(999.75))
    expect([moved('1689'), moved('1510'), moved('3740')]).toEqual([roundOre(1000 - ore), -1000, ore])
  })

  it('books the sale at its exact amounts under kontantmetoden, the öre on 3740 without moms', async () => {
    seedWorld(999.75, [1000], 'cash')
    expect(await book(1)).toMatchObject({ ok: true })
    balanced()
    expect(mem.rows('invoices')[0]).toMatchObject(settled(999.75))
    expect([moved('1689'), moved('3001'), moved('2611'), moved('3740')]).toEqual([1000, -799.8, -199.95, -0.25])
  })

  it('keeps what the provider still claims open: öre short of the claim is a part payment', async () => {
    // Öresavrundning is off, so the claim is 1 000.40.
    seedWorld(1000.4, [1000, 0.4], 'accrual', 1000.4)
    expect(await book(1)).toMatchObject({ ok: true })
    expect(mem.rows('invoices')[0]).toMatchObject({ status: 'partially_paid', paid_amount: 1000, remaining_amount: 0.4 })
    expect(moved('3740')).toBe(0)
    expect(await book(2)).toMatchObject({ ok: true })
    expect(mem.rows('invoices')[0]).toMatchObject(settled(1000.4))
    expect([moved('1689'), moved('1510'), moved('3740')]).toEqual([1000.4, -1000.4, 0])
  })

  it('takes the claim in the order it is paid, the öre with the last payment', async () => {
    seedWorld(1000.4, [999.5, 0.5])
    expect(await book(1)).toMatchObject({ ok: true })
    expect(mem.rows('invoices')[0]).toMatchObject({ status: 'partially_paid', remaining_amount: 0.9 })
    expect(await book(2)).toMatchObject({ ok: true })
    balanced()
    expect(mem.rows('invoices')[0]).toMatchObject(settled(1000.4))
    expect([moved('1689'), moved('1510'), moved('3740')]).toEqual([1000, -1000.4, 0.4])
  })

  it('counts a ROT share out of the claim', async () => {
    seedWorld(1000.4, [700], 'accrual', 700)
    Object.assign(mem.rows('invoices')[0]!, { deduction_total: 300, remaining_amount: 700.4 })
    saleOn1510 = 700.4
    expect(await book(1)).toMatchObject({ ok: true })
    balanced()
    expect(mem.rows('invoices')[0]).toMatchObject({ status: 'paid', remaining_amount: 0 })
    expect([moved('1689'), moved('1510'), moved('3740')]).toEqual([700, -700.4, 0.4])
  })

  it('leaves a payment a krona or more too large to a person', async () => {
    seedWorld(999.75, [1000.75])
    expect(await book(1)).toMatchObject({ ok: false, outcome: 'needs_review', reason: 'MATCH_AMOUNT_EXCEEDS_REMAINING' })
    expect(booked).toHaveLength(0)
  })

  describe('in part payments under kontantmetoden, with CASH_PARTIAL_PAYMENTS_ENABLED on', () => {
    afterEach(() => vi.unstubAllEnvs())

    it('books the last one at the rest of the sale and what was collected, the öre on 3740', async () => {
      vi.stubEnv('CASH_PARTIAL_PAYMENTS_ENABLED', '1')
      seedWorld(999.75, [500, 500], 'cash')
      expect(await book(1)).toMatchObject({ ok: true })
      expect([moved('1689'), moved('3740')]).toEqual([500, 0])
      expect(await book(2)).toMatchObject({ ok: true })
      balanced()
      expect(mem.rows('invoices')[0]).toMatchObject(settled(999.75))
      expect([moved('1689'), moved('3001'), moved('2611'), moved('3740')]).toEqual([1000, -799.8, -199.95, -0.25])
    })
  })
})
