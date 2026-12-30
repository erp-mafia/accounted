import { createHash } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'
import { createQueuedMockSupabase } from '@/tests/helpers'
import { prepareSIEJob } from '../sie-job-preparation'
import { parseSIEFile } from '../sie-parser'
import type { SIEJob } from '../sie-job-contract'

/**
 * One voucher of the file has a single row and is left out, so the import books
 * an omföringsverifikation for what #UB and #RES say is missing. The file's #RES
 * is the result before its own closing: the job has to find that closing on
 * the 28th of a leap year too, or it books the year's result a second time.
 */
const ACCOUNTS = ['1930', '3001', '2099']
const mapping = (a: string) => ({ sourceAccount: a, sourceName: a, targetAccount: a, targetName: a, confidence: 1, matchType: 'exact', isOverride: false })

async function omforingOf(closingDay: string, rarEnd: string) {
  const source = ['#FLAGGA 0', '#SIETYP 4', '#FNAMN "Exempel AB"', `#RAR 0 20230301 ${rarEnd}`,
    '#KONTO 1930 "Bank"', '#KONTO 3001 "Försäljning"', '#KONTO 2099 "Årets resultat"',
    '#UB 0 1930 1100', '#UB 0 2099 -1000', '#RES 0 3001 -1000',
    '#VER A 1 20230510 "Försäljning"', '{', '#TRANS 1930 {} 1000', '#TRANS 3001 {} -1000', '}',
    '#VER A 2 20230601 "En rad"', '{', '#TRANS 1930 {} 100', '}',
    `#VER A 3 ${closingDay} "Årets resultat"`, '{', '#TRANS 3001 {} 1000', '#TRANS 2099 {} -1000', '}',
  ].join('\n')
  const parsed = parseSIEFile(source)
  const fileHash = createHash('sha256').update(source).digest('hex')
  const job = {
    id: 'import-1', company_id: 'company-1', user_id: 'user-1', fiscal_period_id: 'fp-1',
    fiscal_year_start: '2023-03-01', fiscal_year_end: '2024-02-29',
    file_hash: fileHash, file_storage_path: `company-1/sie-jobs/${fileHash}.se`, prepared_through: 0,
    manifest: {
      input: {
        version: 1, sourceHash: fileHash, mappings: ACCOUNTS.map(mapping),
        options: { filename: 'x.se', createFiscalPeriod: false, importOpeningBalances: true, importTransactions: true, voucherSeries: 'A' },
      },
      snapshotComplete: true, metadataComplete: true, effectiveOpeningBalances: [], derivedFromPriorYearUB: false, class9Movements: {},
    },
  } as unknown as SIEJob
  const { supabase, enqueueMany } = createQueuedMockSupabase()
  enqueueMany([
    // The root snapshot, the chunks already prepared, the chart and the one group of vouchers.
    { data: { payload: [{ parsed: { ...parsed, vouchers: [] }, voucherGroups: 1, metadataGroups: 0, hasCurrentYearIb: false, sourceSeries: ['A'], openingBalanceVoucherCandidate: false }] } },
    { data: [] },
    { data: [...ACCOUNTS, '3740'].map((a) => ({ id: `acc-${a}`, account_number: a })) },
    { data: { payload: [parsed.vouchers.map((v) => ({ ...v, sourceId: `${v.series}${v.number}` }))] } },
    { data: { entity_type: 'aktiebolag' } },
  ])
  await expect(prepareSIEJob(supabase as unknown as SupabaseClient, job, Infinity)).resolves.toBe(true)
  const calls = supabase.rpc.mock.calls as [string, Record<string, unknown>][]
  const finalize = calls.find(([name, args]) => name === 'save_sie_import_chunk' && args.p_phase === 'finalize')
  const [booked] = (finalize?.[1].p_payload ?? []) as Array<{ date: string; lines: Array<{ account_number: string; debit_amount: number; credit_amount: number }> }>
  return { date: booked?.date, lines: booked?.lines.map((l) => [l.account_number, l.debit_amount, l.credit_amount]) }
}

describe('the import job and a resultatavslut dated 28 February in a leap year', () => {
  it.each([
    ['20240228', '20240228'],
    ['20240228', '20240229'],
    ['20240229', '20240229'],
  ])('closing on %s, #RAR ending %s: only the left-out voucher is made up for, on the last day', async (closingDay, rarEnd) => {
    expect(await omforingOf(closingDay, rarEnd)).toEqual({ date: '2024-02-29', lines: [['1930', 100, 0], ['3740', 0, 100]] })
  })
})
