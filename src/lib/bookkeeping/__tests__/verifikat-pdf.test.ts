import { describe, it, expect, vi, beforeEach } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'
import { createPagedMockSupabase, manyRows } from '@/tests/helpers'

vi.mock('@/lib/company/context', () => ({
  getCompanyDisplayName: vi.fn().mockResolvedValue('Testbolaget AB'),
}))
vi.mock('@/lib/company/org-number', () => ({
  readCompanyOrgNumber: vi.fn().mockResolvedValue('556677-8899'),
}))
const referencesMock = vi.fn()
vi.mock('@/lib/core/bookkeeping/journal-entry-references', () => ({
  getJournalEntryUnderlagReferences: (...args: unknown[]) => referencesMock(...args),
}))

import { buildVerifikatPdf, verifikatPdfFileName, type VerifikatPdfRattelseLogRow } from '../verifikat-pdf'

const ENTRY = {
  id: 'je-1',
  voucher_series: 'a',
  voucher_number: 12,
  entry_date: '2026-03-04',
  description: 'Inköp kontorsmaterial',
  status: 'posted',
  committed_at: '2026-03-04T23:30:00.000Z',
  reverses_id: null,
  reversed_by_id: null,
  correction_of_id: null,
  source_voucher_series: null,
  source_voucher_number: null,
}

function line(over: Record<string, unknown>) {
  return {
    account_number: '1930',
    debit_amount: 0,
    credit_amount: 0,
    line_description: null,
    currency: 'SEK',
    amount_in_currency: null,
    dimensions: {},
    sort_order: 0,
    ...over,
  }
}

const asClient = (supabase: unknown) => supabase as SupabaseClient
const NOW = new Date('2026-12-07T09:00:00.000Z')

describe('buildVerifikatPdf', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    referencesMock.mockResolvedValue([])
  })

  it('answers JOURNAL_ENTRY_NOT_FOUND for a verifikat outside the company', async () => {
    const { supabase } = createPagedMockSupabase({ journal_entries: [] })
    const result = await buildVerifikatPdf(asClient(supabase), 'company-1', 'je-1', [], NOW)
    expect(result).toEqual({ ok: false, code: 'JOURNAL_ENTRY_NOT_FOUND' })
  })

  it('refuses a draft: it has no voucher number and is not a verifikation yet', async () => {
    const { supabase } = createPagedMockSupabase({
      journal_entries: [{ ...ENTRY, status: 'draft', voucher_number: 0 }],
    })
    const result = await buildVerifikatPdf(asClient(supabase), 'company-1', 'je-1', [], NOW)
    expect(result).toEqual({ ok: false, code: 'JOURNAL_ENTRY_PDF_DRAFT' })
  })

  it('prints the lines with account names, dimensions, foreign amounts and the sums of the lines that count', async () => {
    referencesMock.mockResolvedValue([
      { type: 'supplier_invoice', id: 'si-1', number: 'F-88' },
      { type: 'invoice', id: 'inv-1', number: '1043' },
      { type: 'salary_run', id: 'run-1', number: '2026-02' },
      { type: 'mileage', id: 'je-1', number: '1' },
      { type: 'mileage', id: 'je-1', number: '2' },
    ])
    const { supabase, findCalls } = createPagedMockSupabase({
      journal_entries: [ENTRY],
      journal_entry_lines: [
        line({ account_number: '6110', debit_amount: 800, sort_order: 0, dimensions: { '1': 'KS01', '6': 'P001' }, line_description: 'Papper' }),
        line({ account_number: '2641', debit_amount: 200, sort_order: 1 }),
        line({ account_number: '1930', credit_amount: 1000, sort_order: 2, currency: 'EUR', amount_in_currency: -90 }),
      ],
      chart_of_accounts: [
        { account_number: '6110', account_name: 'Kontorsmateriel' },
        { account_number: '2641', account_name: 'Debiterad ingående moms' },
        { account_number: '1930', account_name: 'Företagskonto' },
        { account_number: '4010', account_name: 'Inköp material' },
      ],
      dimensions: [
        { id: 'd1', sie_dim_no: 1, name: 'Kostnadsställe' },
        { id: 'd6', sie_dim_no: 6, name: 'Projekt' },
      ],
      dimension_values: [
        { dimension_id: 'd1', code: 'KS01', name: 'Butik' },
        { dimension_id: 'd6', code: 'P001', name: 'P001' },
      ],
      document_attachments: [
        { file_name: 'kvitto.pdf', link_struck_at: null, link_struck_by: null, link_struck_reason: null },
        {
          file_name: 'fel-kvitto.pdf',
          link_struck_at: '2026-03-05T10:00:00Z',
          link_struck_by: 'user-2',
          link_struck_reason: ' Fel kvitto ',
        },
      ],
    })
    const rattelseLog: VerifikatPdfRattelseLogRow[] = [
      {
        rattelse_type: 'lines',
        struck_lines: [
          {
            account_number: '4010',
            debit_amount: 800,
            credit_amount: 0,
            line_description: null,
            currency: 'EUR',
            amount_in_currency: 72,
            dimensions: { '1': 'KS01' },
            sort_order: 0,
          },
        ],
        added_lines: [{ account_number: '6110', debit_amount: 800, credit_amount: 0, line_description: 'Papper', sort_order: 0 }],
        actor_label: 'Anna Ek',
        created_at: '2026-03-05T09:00:00Z',
        source: 'user',
      },
      {
        rattelse_type: 'metadata',
        old_description: 'Inköp',
        new_description: 'Inköp kontorsmaterial',
        old_entry_date: '2026-03-04',
        new_entry_date: '2026-03-04',
        actor_label: null,
        created_at: '2026-03-05T08:00:00Z',
        source: 'user',
      },
    ]

    const userLabels = vi.fn().mockResolvedValue(new Map([['user-2', 'Bo Ek']]))
    const result = await buildVerifikatPdf(asClient(supabase), 'company-1', 'je-1', rattelseLog, NOW, userLabels)
    if (!result.ok) throw new Error(result.code)
    const data = result.data

    expect(data.voucher).toBe('A12')
    expect(data.companyName).toBe('Testbolaget AB')
    expect(data.companyOrgNumber).toBe('556677-8899')
    // Posted 00:30 Stockholm time on 5 March: the Stockholm day, not the UTC one.
    expect(data.postedOn).toBe('2026-03-05')

    // The struck original sits above its replacement and does not count.
    expect(data.lines.map((l) => [l.account_number, l.account_name, !!l.struck])).toEqual([
      ['4010', 'Inköp material', true],
      ['6110', 'Kontorsmateriel', false],
      ['2641', 'Debiterad ingående moms', false],
      ['1930', 'Företagskonto', false],
    ])
    expect(data.lines[0].struck).toEqual({ at: '2026-03-05T09:00:00Z', by: 'Anna Ek', imported: false })
    // The struck line keeps its own currency and dimensions from the log.
    expect(data.lines[0].foreign_amount).toBe('72,00 EUR')
    expect(data.lines[0].dimensions).toBe('Kostnadsställe: Butik')
    expect(data.lines[1].dimensions).toBe('Kostnadsställe: Butik · Projekt: P001')
    expect(data.lines[1].text).toBe('Papper')
    expect(data.lines[3].foreign_amount).toMatch(/90,00 EUR$/)
    expect(data.totalDebit).toBe(1000)
    expect(data.totalCredit).toBe(1000)

    expect(data.documents).toEqual([
      { fileName: 'kvitto.pdf', struck: null },
      { fileName: 'fel-kvitto.pdf', struck: { at: '2026-03-05T10:00:00Z', by: 'Bo Ek', reason: 'Fel kvitto' } },
    ])
    expect(userLabels).toHaveBeenCalledWith(['user-2'])
    expect(data.references).toEqual([
      'Leverantörsfaktura F-88',
      'Kundfaktura 1043',
      'Lönekörning 2026-02',
      'Körjournal, 1 resa',
      'Körjournal, 2 resor',
    ])

    expect(data.rattelser).toHaveLength(2)
    expect(data.rattelser[0]).toMatchObject({
      kind: 'lines',
      struckLines: [{ account_number: '4010', debit: 800, credit: 0 }],
      addedLines: [{ account_number: '6110', debit: 800, credit: 0 }],
    })
    expect(data.rattelser[1]).toMatchObject({
      kind: 'metadata',
      description: { from: 'Inköp', to: 'Inköp kontorsmaterial' },
      date: null,
    })

    // Every read is held to the company.
    for (const table of ['journal_entries', 'chart_of_accounts', 'document_attachments', 'dimensions', 'dimension_values']) {
      expect(findCalls(table, 'eq')).toContainEqual(['company_id', 'company-1'])
    }
    expect(findCalls('document_attachments', 'eq')).toContainEqual(['is_current_version', true])
  })

  it('names the verifikat it stornerar, the one it corrects and the storno that reversed it', async () => {
    const { supabase } = createPagedMockSupabase({
      journal_entries: [
        { ...ENTRY, status: 'reversed', reverses_id: 'je-5', correction_of_id: 'je-6', reversed_by_id: 'je-9' },
        { id: 'je-5', voucher_series: 'A', voucher_number: 5, entry_date: '2025-11-02' },
        { id: 'je-6', voucher_series: 'A', voucher_number: 6, entry_date: '2025-11-03' },
        // The storno that reversed it also points back: named once.
        { id: 'je-9', voucher_series: 'A', voucher_number: 9, entry_date: '2026-03-10', status: 'posted', reverses_id: 'je-1' },
      ],
    })
    const result = await buildVerifikatPdf(asClient(supabase), 'company-1', 'je-1', [], NOW)
    if (!result.ok) throw new Error(result.code)
    expect(result.data.status).toBe('reversed')
    expect(result.data.links).toEqual([
      'Stornerar A5 (2025-11-02)',
      'Rättelse av A6 (2025-11-03)',
      'Stornerad genom A9 (2026-03-10)',
    ])
  })

  it('names a storno and a correction moved past a lock, which leave the original untouched', async () => {
    const { supabase, findCalls } = createPagedMockSupabase({
      journal_entries: [
        ENTRY,
        { id: 'je-20', voucher_series: 'A', voucher_number: 3, entry_date: '2027-01-10', status: 'posted', reverses_id: 'je-1', correction_of_id: null },
        { id: 'je-21', voucher_series: 'A', voucher_number: 4, entry_date: '2027-01-10', status: 'posted', reverses_id: null, correction_of_id: 'je-1' },
        // A storno cancelled when its posting failed is no hänvisning.
        { id: 'je-22', voucher_series: 'A', voucher_number: 2, entry_date: '2027-01-09', status: 'cancelled', reverses_id: 'je-1', correction_of_id: null },
      ],
    })
    const result = await buildVerifikatPdf(asClient(supabase), 'company-1', 'je-1', [], NOW)
    if (!result.ok) throw new Error(result.code)
    expect(result.data.status).toBe('posted')
    expect(result.data.links).toEqual(['Stornerad genom A3 (2027-01-10)', 'Rättad genom A4 (2027-01-10)'])
    expect(findCalls('journal_entries', 'or')).toContainEqual(['reverses_id.eq.je-1,correction_of_id.eq.je-1'])
    expect(findCalls('journal_entries', 'eq').filter(([column]) => column === 'company_id')).toHaveLength(2)
  })

  it('says who struck a line in the source system for imported rättelse history', async () => {
    const { supabase } = createPagedMockSupabase({ journal_entries: [ENTRY] })
    const result = await buildVerifikatPdf(
      asClient(supabase),
      'company-1',
      'je-1',
      [
        {
          rattelse_type: 'lines',
          struck_lines: [{ account_number: '3001', debit_amount: 0, credit_amount: 50, line_description: null, sort_order: 1 }],
          actor_label: null,
          created_at: '2026-01-10T00:00:00Z',
          source: 'sie_import',
          external_signature: 'EK',
        },
      ],
      NOW,
    )
    if (!result.ok) throw new Error(result.code)
    expect(result.data.lines[0].struck).toEqual({ at: '2026-01-10T00:00:00Z', by: 'EK', imported: true })
    expect(result.data.rattelser[0]).toMatchObject({
      imported: true,
      by: 'EK',
      kind: 'lines',
      struckLines: [{ account_number: '3001', debit: 0, credit: 50 }],
      addedLines: [],
    })
    expect(result.data.totalCredit).toBe(0)
  })

  it('prints every line of a verifikat past the 1,000 rows PostgREST answers at once', async () => {
    const { supabase } = createPagedMockSupabase({
      journal_entries: [ENTRY],
      journal_entry_lines: manyRows(1201, (i) => line({ account_number: '1930', debit_amount: 1, sort_order: i })),
    })
    const result = await buildVerifikatPdf(asClient(supabase), 'company-1', 'je-1', [], NOW)
    if (!result.ok) throw new Error(result.code)
    expect(result.data.lines).toHaveLength(1201)
    expect(result.data.totalDebit).toBe(1201)
  })
})

describe('verifikatPdfFileName', () => {
  it('carries the voucher and the date, since series numbers restart each year', () => {
    expect(verifikatPdfFileName({ voucher: 'A12', entryDate: '2026-03-04' })).toBe('verifikation_A12_2026-03-04.pdf')
  })
})
