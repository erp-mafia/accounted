/**
 * gnubok_import_sie with on_existing_year (issue #108): an imported year is
 * topped up with only the file's new vouchers. The argument is checked by
 * hand, the append is planned at staging (a refusal stages nothing) and the
 * staged params carry it to the approval. No new tool: tools/list is at its
 * size ceiling.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createQueuedMockSupabase } from '@/tests/helpers'
// The filed-momsperiod note (lib/pending-operations/filed-vat-note.ts, tested
// there) reads the filing record at staging: stubbed, so the queued reads stay
// the tool's own.
vi.mock('@/lib/pending-operations/filed-vat-note', () => ({ stagedFiledVatNote: async () => null }))

vi.mock('@/lib/import/sie-append', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/import/sie-append')>()), planSIEAppend: vi.fn(), appendBooksByMonth: vi.fn(),
}))
vi.mock('@/lib/import/sie-jobs', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/import/sie-jobs')>()),
  resolveSIEFiscalYear: vi.fn(async () => undefined),
}))

import { appendBooksByMonth, planSIEAppend } from '@/lib/import/sie-append'
import { tools } from '../server'

const importSie = tools.find((t) => t.name === 'gnubok_import_sie')!

const SIE = [
  '#FLAGGA 0', '#PROGRAM "Fortnox" "3.0"', '#SIETYP 4', '#ORGNR 5566778899', '#RAR 0 20260101 20261231',
  '#KONTO 1930 "Bank"', '#KONTO 3001 "Försäljning"',
  '#VER A 7 20261215 "Faktura 7"', '{', '#TRANS 1930 {} 100.00', '#TRANS 3001 {} -100.00', '}',
].join('\n')

const MAPPINGS = ['1930', '3001'].map((number) => ({
  sourceAccount: number, sourceName: 'Konto', targetAccount: number, targetName: 'Konto',
  confidence: 1, matchType: 'exact', isOverride: false,
}))

const PLAN = {
  fiscalPeriodId: 'period-2026', baseImportId: 'base-import', fiscalYear: { start: '2026-01-01', end: '2026-12-31' },
  counts: { total: 1, present: 0, conflicts: 0, possibleDuplicates: 0, new: 1, toAdd: 1 },
  vouchers: [{ sourceOrdinal: 0, sourceId: 'A7', date: '2026-12-15', description: 'Faktura 7', amount: 100, verdict: 'new',
    series: 'A', matchedVoucher: null, yearEnd: false }],
  vouchersTruncated: false, series: [{ source: 'A', target: 'A', exists: true, vouchers: 1 }], yearSeries: ['A'],
  warnings: [], refusal: null,
}

function stage(args: Record<string, unknown>) {
  const mock = createQueuedMockSupabase()
  mock.enqueue({ data: { org_number: '5566778899' }, error: null }) // companies: the file's own number
  mock.enqueue({ data: { id: 'op-append' }, error: null }) // pending_operations insert
  const result = importSie.execute({ file_content: SIE, filename: 'append.se', mappings: MAPPINGS, ...args },
    'company-1', 'user-1', mock.supabase as never, { type: 'api_key' })
  return { result, mock }
}

beforeEach(() => {
  vi.clearAllMocks()
  vi.mocked(planSIEAppend).mockResolvedValue(PLAN as never)
  vi.mocked(appendBooksByMonth).mockResolvedValue(false)
})

describe('gnubok_import_sie on_existing_year', () => {
  it('declares the argument as an enum, with no new tool', () => {
    const schema = importSie.inputSchema as { properties: Record<string, { enum?: string[] }> }
    expect(schema.properties.on_existing_year.enum).toEqual(['append', 'append_with_duplicates'])
    expect(tools.filter((t) => t.name.includes('append'))).toEqual([])
  })

  it('refuses a value it does not know, naming the argument', async () => {
    const { result, mock } = stage({ on_existing_year: 'replace' })
    await expect(result).rejects.toMatchObject({ code: 'VALIDATION_ERROR', issues: [{ field: 'on_existing_year' }] })
    expect(mock.findCall('pending_operations', 'insert')).toBeUndefined()
    expect(planSIEAppend).not.toHaveBeenCalled()
  })

  it('stages an append with its plan in the preview and the choice in the params', async () => {
    const { result, mock } = stage({ on_existing_year: 'append' })
    const staged = (await result) as { staged: boolean; preview: Record<string, unknown> }
    expect(staged.staged).toBe(true)
    expect(vi.mocked(planSIEAppend).mock.calls[0][4]).toEqual({ includePossibleDuplicates: false, splitVouchersByMonth: false })
    expect(staged.preview.append).toMatchObject({ base_import_id: 'base-import', counts: { toAdd: 1 } })
    expect(staged.preview.will).toContain('add 1 new vouchers')
    const params = (mock.findCall('pending_operations', 'insert')?.[0] as { params: Record<string, unknown> }).params
    expect(params).toMatchObject({ on_existing_year: 'append', include_possible_duplicates: false })
  })

  it('names a moved account from the plan, which books class 9 where the year has it', async () => {
    const internal = SIE.replace('#VER A 7', '#KONTO 9010 "Maskintid"\n#VER A 7').replace('#TRANS 1930 {} 100.00', '#TRANS 9010 {} 100.00')
    const at = (target: string) => [...MAPPINGS, { ...MAPPINGS[0], sourceAccount: '9010', targetAccount: target }]
    const remapped = async (reviewed: string, booked: string) => {
      vi.mocked(planSIEAppend).mockResolvedValue({ ...PLAN, mappings: at(booked) } as never)
      const staged = (await stage({ file_content: internal, mappings: at(reviewed), on_existing_year: 'append' }).result) as { preview: Record<string, unknown> }
      return staged.preview.remapped_accounts
    }
    expect(await remapped('2999', '9010')).toBeUndefined()
    expect(await remapped('9010', '2999')).toEqual([{ source: '9010', target: '2999' }])
  })

  it('tells the approver what the plan warns of, which the card has no row for', async () => {
    const note = async (...warnings: string[]) => {
      vi.mocked(planSIEAppend).mockResolvedValue({ ...PLAN, warnings } as never)
      const staged = (await stage({ on_existing_year: 'append' }).result) as { preview: Record<string, unknown> }
      return staged.preview.compliance_warning
    }
    expect(await note('Klass 9 är inte noll: 250,00 kr.', 'Momsdeklarationen är inlämnad.'))
      .toBe('Klass 9 är inte noll: 250,00 kr. Momsdeklarationen är inlämnad.')
    expect(await note()).toBeUndefined()
  })

  it('includes the possible duplicates only with append_with_duplicates', async () => {
    const { result, mock } = stage({ on_existing_year: 'append_with_duplicates' })
    await result
    expect(vi.mocked(planSIEAppend).mock.calls[0][4]).toEqual({ includePossibleDuplicates: true, splitVouchersByMonth: false })
    const params = (mock.findCall('pending_operations', 'insert')?.[0] as { params: Record<string, unknown> }).params
    expect(params).toMatchObject({ on_existing_year: 'append', include_possible_duplicates: true })
  })

  it('stages nothing when the plan refuses, answering with its code and sentence', async () => {
    vi.mocked(planSIEAppend).mockResolvedValue({ ...PLAN, refusal: {
      code: 'SIE_IMPORT_APPEND_CONFLICT', message: '1 av filens verifikationer har samma nummer: A7.', details: {},
    } } as never)
    const { result, mock } = stage({ on_existing_year: 'append' })
    await expect(result).rejects.toMatchObject({ code: 'SIE_IMPORT_APPEND_CONFLICT', message: '1 av filens verifikationer har samma nummer: A7.' })
    expect(mock.findCall('pending_operations', 'insert')).toBeUndefined()
  })

  describe('rows dated in another month than their voucher', () => {
    const MONTHS = { vouchers: 1, movable: 1, split: 0, added: 0, kept: 0, outside: 0, keptVouchers: [],
      examples: [{ voucher: 'A7', date: '2026-12-15', rowDates: ['2026-11-30'] }] }
    const file = (voucherDate = '20261215') => SIE.replace('20261215', voucherDate)
      .replace('#TRANS 1930 {} 100.00', '#TRANS 1930 {} 100.00 20261130').replace('#TRANS 3001 {} -100.00', '#TRANS 3001 {} -100.00 20261130')
    const staged = async (byMonth: boolean, args: Record<string, unknown> = {}) => {
      vi.mocked(appendBooksByMonth).mockResolvedValue(byMonth)
      vi.mocked(planSIEAppend).mockResolvedValue({ ...PLAN, voucherMonths: { ...MONTHS, byMonth } } as never)
      const { result, mock } = stage({ file_content: file(), on_existing_year: 'append', ...args })
      const { preview } = (await result) as { preview: Record<string, unknown> }
      return { warning: preview.compliance_warning, params: (mock.findCall('pending_operations', 'insert')?.[0] as { params: Record<string, unknown> }).params }
    }

    it.each([true, false, undefined])('are asked about with the answer given (%s), and the year\'s without one', async (answer) => {
      await staged(false, answer === undefined ? {} : { split_vouchers_by_month: answer })
      expect(vi.mocked(appendBooksByMonth).mock.lastCall?.slice(1)).toEqual(['company-1', expect.anything(), answer])
    })

    it('are approved as the preview showed them, whatever the year\'s imports answer by then', async () => {
      const byMonth = await staged(true)
      expect(vi.mocked(planSIEAppend).mock.lastCall![4]).toMatchObject({ splitVouchersByMonth: true })
      expect(byMonth.params.split_vouchers_by_month).toBe(true)
      expect(byMonth.warning).toBe('1 verifikation bokförs i sin helhet i den månad raderna är daterade i.')
      const onItsDate = await staged(false)
      expect(vi.mocked(planSIEAppend).mock.lastCall![4]).toMatchObject({ splitVouchersByMonth: false })
      expect(onItsDate.params.split_vouchers_by_month).toBe(false)
      expect(onItsDate.warning).toContain('De bokförs på verifikationens datum.')
    })

    it('are nothing the approval carries when the file has none', async () => {
      const { result, mock } = stage({ on_existing_year: 'append', split_vouchers_by_month: true })
      await result
      expect((mock.findCall('pending_operations', 'insert')?.[0] as { params: object }).params).not.toHaveProperty('split_vouchers_by_month')
    })

    it.each([true, false])('leave a voucher dated in another year to the plan, which knows whether the books hold it (%s)', async (byMonth) => {
      expect((await staged(byMonth, { file_content: file('20251231') })).params.split_vouchers_by_month).toBe(byMonth)
    })
  })

  it('leaves an ordinary import unplanned', async () => {
    const { result } = stage({})
    await result
    expect(planSIEAppend).not.toHaveBeenCalled()
  })
})

// crm#1751: voucher_series was dropped from an append, so a voucher the file
// gives no series was previewed and booked in B whatever the agent asked for,
// and the tool had no series_map although the dashboard and v1 do.
describe('gnubok_import_sie: the series of an append (crm#1751)', () => {
  // A card provider's SIE 4I export: the voucher has no series and no number.
  const SIE_4I = SIE.replace('#VER A 7 20261215 "Faktura 7"', '#VER "" "" 20261215 "Kortköp"')
  const MAPPED_PLAN = { ...PLAN,
    vouchers: [{ ...PLAN.vouchers[0], sourceId: '#1', series: 'A' }],
    series: [{ source: 'N', target: 'A', exists: false, vouchers: 1 }] }
  const paramsOf = (mock: ReturnType<typeof stage>['mock']) =>
    (mock.findCall('pending_operations', 'insert')?.[0] as { params: Record<string, unknown> }).params

  it('declares series_map beside voucher_series', () => {
    const schema = importSie.inputSchema as { properties: Record<string, { type?: string }> }
    expect(schema.properties.series_map.type).toBe('object')
  })

  it('previews the series the job books: voucher_series for a voucher without one, then the series map', async () => {
    vi.mocked(planSIEAppend).mockResolvedValue(MAPPED_PLAN as never)
    const { result, mock } = stage({ file_content: SIE_4I, on_existing_year: 'append', voucher_series: 'N', series_map: { N: 'A' } })
    const staged = (await result) as { preview: { append: { series: unknown; vouchers: Array<{ series: string }> } } }
    expect(vi.mocked(planSIEAppend).mock.calls[0][4]).toEqual({ includePossibleDuplicates: false, splitVouchersByMonth: false, voucherSeries: 'N', seriesMap: { N: 'A' } })
    expect(staged.preview.append.series).toEqual([{ source: 'N', target: 'A', exists: false, vouchers: 1 }])
    expect(staged.preview.append.vouchers[0].series).toBe('A')
    expect(paramsOf(mock)).toMatchObject({ on_existing_year: 'append', voucher_series: 'N', series_map: { N: 'A' } })
  })

  it('previews with voucher_series alone', async () => {
    const { result } = stage({ file_content: SIE_4I, on_existing_year: 'append', voucher_series: 'N' })
    await result
    expect(vi.mocked(planSIEAppend).mock.calls[0][4]).toEqual({ includePossibleDuplicates: false, splitVouchersByMonth: false, voucherSeries: 'N' })
  })

  it('previews without voucher_series when every voucher has a series of its own', async () => {
    const { result, mock } = stage({ on_existing_year: 'append', voucher_series: 'N', series_map: { K: 'A' } })
    await result
    expect(vi.mocked(planSIEAppend).mock.calls[0][4]).toEqual({ includePossibleDuplicates: false, splitVouchersByMonth: false, seriesMap: { K: 'A' } })
    expect(paramsOf(mock)).toMatchObject({ series_map: { K: 'A' } })
  })

  it('refuses a series_map that is not series to series, naming the argument', async () => {
    const { result, mock } = stage({ on_existing_year: 'append', series_map: { K: '' } })
    await expect(result).rejects.toMatchObject({ code: 'VALIDATION_ERROR', issues: [{ field: 'series_map' }] })
    expect(mock.findCall('pending_operations', 'insert')).toBeUndefined()
    expect(planSIEAppend).not.toHaveBeenCalled()
  })

  it('refuses a series_map on an ordinary import instead of dropping it', async () => {
    const { result, mock } = stage({ series_map: { K: 'A' } })
    await expect(result).rejects.toMatchObject({ code: 'VALIDATION_ERROR', issues: [{ field: 'series_map' }] })
    expect(mock.findCall('pending_operations', 'insert')).toBeUndefined()
  })
})
