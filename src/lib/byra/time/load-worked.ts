/**
 * Reads what a person did at the byrå's clients, from the records that
 * already name them. Nothing is written for it, and it is only ever read for
 * the person themselves: the page on their own session, the agent doors for
 * the key's own user (./agent.ts).
 *
 * Read are verifikat the person booked by hand (an agent's, a scheduled run's
 * and imported history are not their work), salary runs they approved or
 * booked, AGI they submitted, accounts they signed off, steps of the
 * årsredovisning and supplier invoices they approved.
 */
import type { SupabaseClient } from '@supabase/supabase-js'
import { applyVoucherWhoFilter } from '@/lib/bookkeeping/voucher-actor'
import { addDaysIso, stockholmWallTimeToUtc } from '@/lib/dates/iso'
import { fetchAllRows } from '@/lib/supabase/fetch-all'
import { readInSlices } from '@/lib/supabase/read-in-slices'
import type { WorkedKind, WorkedRecord } from './worked'

/** The verifikat that are part of a payroll, a VAT return or a bokslut; every other is bookkeeping. */
const KIND_OF_SOURCE: Readonly<Record<string, WorkedKind>> = {
  salary_payment: 'payroll',
  vat_settlement: 'vat',
  year_end: 'year_end',
  result_appropriation: 'year_end',
}

/** The tables where a person's approval or sign-off is a column, and what each one is. */
const SIGNED_RECORDS: ReadonlyArray<{ table: string; person: string; at: string; kind: WorkedKind }> = [
  { table: 'salary_runs', person: 'approved_by', at: 'approved_at', kind: 'payroll' },
  { table: 'salary_runs', person: 'booked_by', at: 'booked_at', kind: 'payroll' },
  { table: 'agi_declarations', person: 'submitted_by', at: 'submitted_at', kind: 'payroll' },
  { table: 'account_reconciliations', person: 'signed_by', at: 'signed_at', kind: 'reconciliations' },
  { table: 'annual_report_step_approvals', person: 'approved_by', at: 'approved_at', kind: 'year_end' },
  { table: 'supplier_invoices', person: 'approved_by', at: 'approved_at', kind: 'invoice_approvals' },
]

/** The records that name `userId` at these companies on the Swedish calendar days from..to, both included. */
export async function loadWorkedRecords(
  supabase: Pick<SupabaseClient, 'from'>,
  companyIds: readonly string[],
  userId: string,
  range: { from: string; to: string },
): Promise<WorkedRecord[]> {
  if (companyIds.length === 0) return []
  const since = stockholmWallTimeToUtc(range.from, '00:00').toISOString()
  const until = stockholmWallTimeToUtc(addDaysIso(range.to, 1), '00:00').toISOString()

  /** Every row of a table that names the person in the range, over every company. */
  const read = async <Row>(page: (slice: string[], from: number, to: number) => PromiseLike<{ data: unknown; error: { message: string } | null }>) => {
    const { data, error } = await readInSlices<Row>(
      companyIds,
      async (slice) => ({ data: await fetchAllRows<Row>(({ from, to }) => page(slice, from, to) as never), error: null }),
    )
    if (error) throw error
    return data
  }

  const [vouchers, ...signed] = await Promise.all([
    read<{ company_id: string; source_type: string | null; committed_at: string }>((slice, from, to) =>
      applyVoucherWhoFilter(
        supabase
          .from('journal_entries')
          .select('company_id, source_type, committed_at')
          .in('company_id', slice)
          .in('status', ['posted', 'reversed'])
          .eq('committed_by', userId)
          .gte('committed_at', since)
          .lt('committed_at', until),
        'person',
      )
        .order('id', { ascending: true })
        .range(from, to),
    ),
    ...SIGNED_RECORDS.map(async ({ table, person, at, kind }): Promise<WorkedRecord[]> => {
      const rows = await read<{ company_id: string; at: string }>((slice, from, to) =>
        supabase
          .from(table)
          .select(`company_id, at:${at}`)
          .in('company_id', slice)
          .eq(person, userId)
          .gte(at, since)
          .lt(at, until)
          .order('id', { ascending: true })
          .range(from, to),
      )
      return rows.map((row) => ({ company_id: row.company_id, kind, at: row.at }))
    }),
  ])

  const booked = vouchers.map((row): WorkedRecord => ({ company_id: row.company_id, kind: KIND_OF_SOURCE[row.source_type ?? ''] ?? 'vouchers', at: row.committed_at }))
  return [...booked, ...signed.flat()]
}
