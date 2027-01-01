/**
 * The approval card's note when a proposal goes past a warning, through the
 * operations that stage it: what the dry run answered, in the words of the
 * person who approves, and nothing when the warning did not apply.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { settingsUpdateBookkeepingLock } from '@/lib/operations/company-settings'
import { journalEntriesRedate } from '@/lib/operations/journal-entries'
import { posSalesDayBook } from '@/lib/operations/pos-sales'
import { salaryRunsMarkPaid } from '@/lib/operations/salary-run-structure'
import { spendItemBook, spendItemLinkVoucher } from '@/lib/operations/spend'
import { supplierPaymentBatchesCreate } from '@/lib/operations/supplier-payment-batches'
import type { AnyOperation } from '@/lib/operations/types'
import { deepChainNote, forcedSignoffNote } from '../skipped-warning-notes'

const card = (operation: unknown, preview: Record<string, unknown>) =>
  (operation as AnyOperation).mcp?.stage?.extras?.({}, preview).complianceNote?.replace(/\u00a0/g, ' ')

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(new Date('2026-12-16T10:00:00Z'))
})
afterEach(() => {
  vi.useRealTimers()
})

describe('the card of a proposal that goes past a warning', () => {
  it('a betalfil: names the invoices another active file already pays', () => {
    const item = (name: string, warnings: string[]) => ({ payee_name: name, amount: 1250, warnings })
    expect(card(supplierPaymentBatchesCreate, { items: [item('Testleverantör AB', ['already_batched']), item('Annan AB', ['unattested'])] })).toBe(
      '1 av 2 fakturor ligger redan i en annan aktiv betalfil: Testleverantör AB (1 250,00 kr). Laddas båda filerna upp i banken betalas beloppen i båda.',
    )
    expect(card(supplierPaymentBatchesCreate, { items: [item('Annan AB', [])] })).toBeUndefined()
  })

  it('a salary run paid before its day', () => {
    expect(card(salaryRunsMarkPaid, { payment_date: '2026-12-25', total_net: 30000 })).toContain('Utbetalningsdagen är 2026-12-25, men lönen räknas som utbetald när du godkänner.')
    expect(card(salaryRunsMarkPaid, { payment_date: '2026-12-16', total_net: 30000 })).toBeUndefined()
  })

  it('a lock date moved back over filed momsperioder: the warnings of the dry run', () => {
    const warnings = [{ code: 'X', message_sv: 'Deklarerade momsperioder öppnas igen (2026-Q1).', message_en: 'Filed VAT periods are reopened.' }]
    expect(card(settingsUpdateBookkeepingLock, { warnings })).toBe('Deklarerade momsperioder öppnas igen (2026-Q1).')
    expect(card(settingsUpdateBookkeepingLock, {})).toBeUndefined()
  })

  it('a verifikat moved on top of a long chain', () => {
    const moved = { old_entry_date: '2026-11-01', new_entry_date: '2026-11-02' }
    expect(card(journalEntriesRedate, { ...moved, chain_depth: 3 })).toContain('Verifikatet är redan rättat i 3 led.')
    expect(card(journalEntriesRedate, { ...moved, chain_depth: 2 })).toBeUndefined()
    expect(deepChainNote({ depth: 4, rootVoucher: 'A12' }).complianceNote).toContain('i 4 led (från verifikat A12)')
    expect(deepChainNote({ depth: 10 }).complianceNote).toContain('i minst 10 led')
  })

  it('an expense whose amount is not on the verifikat, and one flagged for review', () => {
    expect(card(spendItemLinkVoucher, { amount_matches: false, amount: 99.5, currency: 'EUR' })).toContain('utgiftens belopp (99,50 EUR)')
    expect(card(spendItemLinkVoucher, { amount_matches: true, amount: 99.5 })).toBeUndefined()
    expect(card(spendItemBook, { acknowledged_reasons: [{ code: 'provider_issue' }] })).toContain('markerad för granskning')
    expect(card(spendItemBook, { acknowledged_reasons: [] })).toBeUndefined()
  })

  it('a till day with issues', () => {
    expect(card(posSalesDayBook, { acknowledged_issues: [{ code: 'provider_issue' }] })).toContain('Kassasystemet har anmärkningar')
    expect(card(posSalesDayBook, { acknowledged_issues: [] })).toBeUndefined()
  })

  it('a forced sign-off: the difference and the explanation given', () => {
    const signed = forcedSignoffNote({ forced: true, unexplained_difference: 1250.5, currency: 'SEK' }, 'Avgift bokförs i januari').complianceNote
    expect(signed?.replace(/\u00a0/g, ' ')).toBe(
      'Kontot markeras som avstämt trots en oförklarad skillnad på 1 250,50 kr. Angiven förklaring: Avgift bokförs i januari',
    )
    expect(forcedSignoffNote({ forced: true, unexplained_difference: 100, currency: 'EUR' }, null).complianceNote).toMatch(/på 100(,00)?.€\./)
    expect(forcedSignoffNote({ forced: true, unexplained_difference: null }, null).complianceNote).toContain('saldot inte kunde jämföras')
    expect(forcedSignoffNote({ forced: false, unexplained_difference: 0 }, 'x')).toEqual({})
  })
})
