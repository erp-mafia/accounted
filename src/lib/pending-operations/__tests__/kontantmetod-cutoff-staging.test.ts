import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('@/lib/core/bookkeeping/kontantmetod-cutoff', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/core/bookkeeping/kontantmetod-cutoff')>()),
  assessKontantmetodCutoff: vi.fn(),
  previewPaidBeforePostingCorrections: vi.fn(),
}))
// The pre-flight runs for real over these two reads.
vi.mock('@/lib/api/v1/check-period-lock', () => ({ checkPeriodLock: vi.fn() }))
vi.mock('@/lib/vat/filing-record-store', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/vat/filing-record-store')>()),
  listVatFilings: vi.fn(),
}))

import {
  kontantmetodCutoffReadFailed,
  kontantmetodCutoffRefusalForPerson,
  prepareKontantmetodCutoffStaging,
} from '../kontantmetod-cutoff-staging'
import {
  assessKontantmetodCutoff,
  buildCutoffLines,
  previewPaidBeforePostingCorrections,
  type CutoffCollection,
  type KontantmetodCarryPlan,
  type KontantmetodCutoffAssessment,
} from '@/lib/core/bookkeeping/kontantmetod-cutoff'
import { checkPeriodLock } from '@/lib/api/v1/check-period-lock'
import { listVatFilings } from '@/lib/vat/filing-record-store'
import type { VatFilingRecord } from '@/lib/vat/filing-record'

const PERIOD = {
  id: 'fp-1', name: '2026', period_start: '2026-01-01', period_end: '2026-12-31',
  is_closed: false, locked_at: null,
}

function makeSupabase(rows: Record<string, unknown> = {}, errors: Record<string, { message: string; code?: string }> = {}) {
  const tables: Record<string, unknown> = {
    fiscal_periods: PERIOD,
    company_settings: { accounting_method: 'cash', entity_type: 'enskild_firma' },
    ...rows,
  }
  const from = vi.fn((table: string) => {
    const chain: Record<string, unknown> = {}
    const filters: Record<string, unknown> = {}
    for (const name of ['select', 'in', 'gte', 'lte', 'order', 'limit', 'is']) chain[name] = () => chain
    chain.eq = (column: string, value: unknown) => {
      filters[column] = value
      return chain
    }
    // The seeded period is company-1's: any other company reads nothing.
    const visible = () => table !== 'fiscal_periods' || filters.company_id === 'company-1'
    chain.maybeSingle = async () =>
      errors[table]
        ? { data: null, error: errors[table] }
        : { data: visible() ? tables[table] ?? null : null, error: null }
    chain.single = async () => ({ data: tables[table] ?? null, error: null })
    chain.then = (resolve: (value: unknown) => unknown) => resolve({ data: tables[table] ?? null, error: null })
    return chain
  })
  return { from } as never
}

const plan: KontantmetodCarryPlan = {
  side: 'customer',
  invoiceId: 'inv-1',
  reference: 'F-1',
  creditNote: false,
  mode: 'full',
  description: 'Kundfaktura F-1: obetald vid bokslut (kontantmetoden)',
  notes: 'Årsomföring kontantmetoden, BFL 5 kap 2 §, faktura F-1',
  lines: [
    { account_number: '1510', debit_amount: 1250, credit_amount: 0 },
    { account_number: '3001', debit_amount: 0, credit_amount: 1000 },
    { account_number: '2611', debit_amount: 0, credit_amount: 250 },
  ],
  total: 1250,
}

const COLLECTION: CutoffCollection = {
  receivables: [], payables: [], unknownVatTreatment: [], strayVatOnZeroRate: [], undatedSettlements: [],
  rowlessSupplierInvoices: [], uncarriable: [], overpaid: [], carries: [], rotPartialManual: [],
  rotPartialManualInvoices: [], paidBeforePosting: [], paidBeforePostingManual: [], legacyCovered: [],
}

const ASSESSMENT: KontantmetodCutoffAssessment = {
  mode: 'per_invoice',
  plans: [plan],
  lines: buildCutoffLines([], [], 'enskild_firma'),
  postings: {
    complete: false, hasAny: false, receivableEntryId: null, receivableReversalId: null,
    payableEntryId: null, payableReversalId: null, missing: [], duplicates: [],
  },
  complete: false,
  legacyCutoffs: [],
  collection: COLLECTION,
}

const filedQ4: VatFilingRecord = {
  deadline_id: 'dl-1', period_type: 'quarterly', year: 2026, period: 4, tax_period: '2026-Q4',
  period_start: '2026-10-01', period_end: '2026-12-31', filed_on: '2027-02-12',
  source: 'manual', reference: null,
}

const input = (over: Partial<Parameters<typeof prepareKontantmetodCutoffStaging>[2]> = {}) => ({
  fiscalPeriodId: 'fp-1',
  acknowledgedFiledVatPeriods: [],
  acknowledgedLegacyInvoiceIds: [],
  ...over,
})

beforeEach(() => {
  vi.clearAllMocks()
  vi.useFakeTimers()
  vi.setSystemTime(new Date('2027-02-20T12:00:00Z'))
  vi.mocked(assessKontantmetodCutoff).mockResolvedValue(ASSESSMENT)
  vi.mocked(previewPaidBeforePostingCorrections).mockResolvedValue({ corrections: [], refusals: [] })
  vi.mocked(checkPeriodLock).mockResolvedValue({ locked: false, fiscal_period_id: 'fp-1' })
  vi.mocked(listVatFilings).mockResolvedValue([])
})

afterEach(() => {
  vi.useRealTimers()
})

describe('prepareKontantmetodCutoffStaging', () => {
  it('is null for a period that is not the company\'s', async () => {
    expect(await prepareKontantmetodCutoffStaging(makeSupabase(), 'company-2', input())).toBeNull()
    expect(await prepareKontantmetodCutoffStaging(makeSupabase({ fiscal_periods: null }), 'company-1', input())).toBeNull()
    expect(assessKontantmetodCutoff).not.toHaveBeenCalled()
  })

  // An agent that passes a period's name or year gets PERIOD_NOT_FOUND from
  // the MCP tool, which points it to the period list, not "something went wrong".
  it('is null for a period id that is no uuid', async () => {
    const notUuid = { message: 'invalid input syntax for type uuid: "2025"', code: '22P02' }
    expect(await prepareKontantmetodCutoffStaging(makeSupabase({}, { fiscal_periods: notUuid }), 'company-1', input())).toBeNull()
    expect(assessKontantmetodCutoff).not.toHaveBeenCalled()
  })

  it('builds the proposal every door stages: one carry per open invoice on the period end', async () => {
    const staging = await prepareKontantmetodCutoffStaging(makeSupabase(), 'company-1', input())
    expect(staging?.title.text).toBe('Kontantmetodens bokslutsavgränsning: 2026')
    expect(staging?.periodEnd).toBe('2026-12-31')
    expect(staging?.params).toMatchObject({
      fiscal_period_id: 'fp-1',
      period_end: '2026-12-31',
      entity_type: 'enskild_firma',
      acknowledge_filed_vat_periods: [],
      acknowledge_legacy_invoice_ids: [],
      manual_carries: [],
      preview_fingerprint: expect.stringMatching(/^[a-f0-9]{64}$/),
    })
    expect(staging?.preview).toMatchObject({
      carry_count: 1,
      correction_count: 0,
      entries: [expect.objectContaining({ invoice_id: 'inv-1', entry_date: '2026-12-31', kind: 'carry', lines: plan.lines })],
    })
    expect(staging?.complianceNote).toBeUndefined()
  })

  it('refuses a period that has not ended, in Swedish and for a person in English, before reading the invoices', async () => {
    vi.setSystemTime(new Date('2026-12-14T12:00:00Z'))
    const refused = await prepareKontantmetodCutoffStaging(makeSupabase(), 'company-1', input()).catch((err: unknown) => err)
    expect(refused).toBeInstanceOf(Error)
    expect((refused as Error).message).toBe('Kontantmetodens bokslutsavgränsning kan bokföras först efter periodens slut')
    expect(kontantmetodCutoffRefusalForPerson(refused)).toEqual({
      messageSv: 'Kontantmetodens bokslutsavgränsning kan bokföras först efter periodens slut',
      messageEn: 'The cash method year-end cut-off can be booked only after the fiscal year has ended.',
      filedVatPeriods: [],
    })
    expect(assessKontantmetodCutoff).not.toHaveBeenCalled()
  })

  it('tells a person which filed VAT period to acknowledge, and stages once it is', async () => {
    vi.mocked(listVatFilings).mockResolvedValue([filedQ4])
    const refused = await prepareKontantmetodCutoffStaging(makeSupabase(), 'company-1', input()).catch((err: unknown) => err)
    // What the MCP door reads is unchanged: the code and the English sentence.
    expect(refused).toMatchObject({ code: 'KONTANTMETOD_CUTOFF_VAT_PERIOD_FILED', message: expect.stringContaining('2026-Q4') })
    expect(kontantmetodCutoffRefusalForPerson(refused)).toEqual({
      messageSv: expect.stringContaining('2026-Q4 (inlämnad 2027-02-12)'),
      messageEn: expect.stringContaining('2026-Q4 (filed 2027-02-12)'),
      filedVatPeriods: ['2026-Q4'],
    })

    // Acknowledged twice by a door that did not deduplicate: once in the proposal.
    const staging = await prepareKontantmetodCutoffStaging(
      makeSupabase(), 'company-1', input({ acknowledgedFiledVatPeriods: ['2026-Q4', '2026-Q4'] }),
    )
    expect(staging?.params).toMatchObject({ acknowledge_filed_vat_periods: ['2026-Q4'] })
    expect(staging?.preview).toMatchObject({
      amended_vat_periods_required: [expect.objectContaining({ tax_period: '2026-Q4' })],
      acknowledged_filed_vat_periods: ['2026-Q4'],
    })
    expect(staging?.complianceNote).toMatch(/rättad momsdeklaration/)
  })

  it('names the invoices of a coded refusal for a person, and keeps the agent\'s sentence', async () => {
    vi.mocked(assessKontantmetodCutoff).mockResolvedValue({
      ...ASSESSMENT,
      collection: { ...COLLECTION, rowlessSupplierInvoices: ['L-1'] },
    })
    const refused = await prepareKontantmetodCutoffStaging(makeSupabase(), 'company-1', input()).catch((err: unknown) => err)
    expect(refused).toMatchObject({
      code: 'KONTANTMETOD_CUTOFF_ROWLESS_SUPPLIER_INVOICE',
      message: expect.stringContaining('stage again'),
    })
    expect(kontantmetodCutoffRefusalForPerson(refused)).toEqual({
      messageSv: expect.stringMatching(/saknar fakturarader.* Fakturor: L-1\.$/),
      messageEn: expect.stringMatching(/has no rows.* Invoices: L-1\.$/),
      filedVatPeriods: [],
    })
  })

  it('tells a person about the filed VAT period of a payment it cannot correct', async () => {
    vi.mocked(assessKontantmetodCutoff).mockResolvedValue({
      ...ASSESSMENT,
      plans: [],
      collection: {
        ...COLLECTION,
        paidBeforePostingManual: [{
          side: 'customer', invoiceId: 'inv-9', reference: 'F-9', entryId: 'je-batch',
          entryDate: '2026-02-10', paymentRowId: 'p-9', reason: 'shared_verifikat',
        }],
      },
    })
    vi.mocked(listVatFilings).mockResolvedValue([{
      ...filedQ4, period: 1, tax_period: '2026-Q1', period_start: '2026-01-01', period_end: '2026-03-31', filed_on: '2026-05-12',
    }])
    const refused = await prepareKontantmetodCutoffStaging(makeSupabase(), 'company-1', input()).catch((err: unknown) => err)
    expect(refused).toMatchObject({
      code: 'KONTANTMETOD_CUTOFF_PAID_BEFORE_POSTING_MANUAL',
      amended_vat_periods_required: [expect.objectContaining({ tax_period: '2026-Q1' })],
    })
    expect(kontantmetodCutoffRefusalForPerson(refused)).toMatchObject({
      messageSv: expect.stringMatching(/Fakturor: F-9\. En rättad momsdeklaration behövs för 2026-Q1/),
      messageEn: expect.stringMatching(/Invoices: F-9\. A corrected VAT return is needed for 2026-Q1/),
    })
  })

  it('marks a lock state that could not be read as a failed read, not a lock refusal', async () => {
    vi.mocked(checkPeriodLock).mockResolvedValue({ locked: true, reason: 'lookup_failed' })
    const failedRead = await prepareKontantmetodCutoffStaging(makeSupabase(), 'company-1', input()).catch((err: unknown) => err)
    // The agent reads the coded refusal it always did, retryable by its text.
    expect(failedRead).toMatchObject({
      code: 'KONTANTMETOD_CUTOFF_PERIOD_LOCKED',
      message: expect.stringMatching(/could not be read.*try again/),
    })
    expect(kontantmetodCutoffReadFailed(failedRead)).toBe(true)
    expect(kontantmetodCutoffRefusalForPerson(failedRead)).toBeNull()

    vi.mocked(checkPeriodLock).mockResolvedValue({ locked: true, reason: 'company_lock_date_covers', fiscal_period_id: 'fp-1' })
    const locked = await prepareKontantmetodCutoffStaging(makeSupabase(), 'company-1', input()).catch((err: unknown) => err)
    expect(kontantmetodCutoffReadFailed(locked)).toBe(false)
    expect(kontantmetodCutoffRefusalForPerson(locked)?.messageEn).toMatch(/date that is locked.* Date: 2026-12-31\.$/)
  })

  it('throws a failed period or settings read, never answering it as no period or not the cash method', async () => {
    const timeout = { message: 'canceling statement due to statement timeout' }
    for (const table of ['fiscal_periods', 'company_settings']) {
      const failed = await prepareKontantmetodCutoffStaging(makeSupabase({}, { [table]: timeout }), 'company-1', input())
        .catch((err: unknown) => err)
      expect(failed).toBeInstanceOf(Error)
      expect((failed as Error).message).toMatch(/kunde inte läsa.*statement timeout/)
      expect(kontantmetodCutoffRefusalForPerson(failed)).toBeNull()
      expect(kontantmetodCutoffReadFailed(failed)).toBe(false)
    }
    expect(assessKontantmetodCutoff).not.toHaveBeenCalled()
  })

  it('names in English what the nothing-to-carry answer rests on, as the Swedish does', async () => {
    vi.mocked(assessKontantmetodCutoff).mockResolvedValue({
      ...ASSESSMENT,
      plans: [],
      collection: { ...COLLECTION, undatedSettlements: ['F-2'], overpaid: ['F-3'] },
    })
    const refused = await prepareKontantmetodCutoffStaging(makeSupabase(), 'company-1', input()).catch((err: unknown) => err)
    expect(kontantmetodCutoffRefusalForPerson(refused)).toMatchObject({
      messageSv: expect.stringMatching(/saknar betalningsdatum.*betald med mer än sitt belopp.*F-3/),
      messageEn: expect.stringMatching(
        /^No customer or supplier invoices were unpaid.* 1 invoice has no payment date: .*2026-12-31.* 1 invoice was paid more than its amount.*: F-3\./,
      ),
    })
  })

  it('names an invoice that cannot be carried without its Swedish reason in English', async () => {
    vi.mocked(assessKontantmetodCutoff).mockResolvedValue({
      ...ASSESSMENT,
      plans: [],
      collection: {
        ...COLLECTION,
        uncarriable: [{ side: 'supplier', invoiceId: 'inv-2', reference: 'L-2', reason: 'valutakursen saknas' }],
      },
    })
    const refused = await prepareKontantmetodCutoffStaging(makeSupabase(), 'company-1', input()).catch((err: unknown) => err)
    expect(refused).toMatchObject({ code: 'KONTANTMETOD_CUTOFF_INVOICE_NOT_CARRIABLE' })
    expect(kontantmetodCutoffRefusalForPerson(refused)).toMatchObject({
      messageSv: expect.stringMatching(/Fakturor: L-2 \(valutakursen saknas\)\.$/),
      messageEn: expect.stringMatching(/Invoices: L-2\.$/),
    })
  })

  it('carries nothing for a person when a read fails: that is no refusal', async () => {
    vi.mocked(assessKontantmetodCutoff).mockRejectedValue(
      new Error('Kontantmetodens bokslutsavgränsning kunde inte läsa fakturorna: statement timeout'),
    )
    const failed = await prepareKontantmetodCutoffStaging(makeSupabase(), 'company-1', input()).catch((err: unknown) => err)
    expect(failed).toBeInstanceOf(Error)
    expect(kontantmetodCutoffRefusalForPerson(failed)).toBeNull()
  })
})
