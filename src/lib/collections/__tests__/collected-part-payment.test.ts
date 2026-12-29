/**
 * Part payments that come through debt collection, under faktureringsmetoden,
 * booked by the real settlement with the real payment verifikat: 1510 and the
 * clearing account move by the capital that was collected, never by what the
 * invoice still owes, so the two agree with the invoice and its payment rows
 * after every payment. Only the engine's own write is recorded.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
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

/** An issued invoice of `total` kronor, handed over, and one payment row per amount the provider collected. */
function seedWorld(total: number, collected: number[]) {
  mem.seed('collection_connections', [
    { id: 'connection-1', company_id: COMPANY, route: 'fake', state: 'active', user_id: USER, consented_by: USER, clearing_account: '1689', payout_account: '1930' },
  ])
  mem.seed('collection_cases', [{ id: 'case-1', company_id: COMPANY, invoice_id: INVOICE, connection_id: 'connection-1', opened_by: USER }])
  mem.seed('company_settings', [{ company_id: COMPANY, accounting_method: 'accrual', entity_type: 'aktiebolag' }])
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
      journal_entry_id: 'je-sale',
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
  // What 1510 carries of the invoice: the sale, less what the payments so far have cleared.
  mem.rpcs.set('document_carried_sek', () => ({ ok: true, sek: roundOre((mem.rows('invoices')[0]!.total as number) + moved('1510')) }))
  vi.mocked(createJournalEntry).mockImplementation(async (_db, companyId, _userId, input) => {
    booked.push(input)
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
