/**
 * The reverse-charge basis scan beside an annulled momsredovisning, on real
 * Postgres: the storno is the engine's own (reverseEntry), and the verifikat
 * left out are those vat_declaration_special_entries names, the function the
 * declaration reads.
 *
 * The storno of a momsredovisning credits 2614 with the period's whole fiktiv
 * moms and carries no basis, as it should. Read as a purchase it blocked the
 * filing of a period whose rutor were right.
 */
import { createClient, type SupabaseClient } from '@supabase/supabase-js'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createServiceClientNoCookies } from '@/lib/auth/api-keys'
import { reverseEntry } from '@/lib/bookkeeping/engine'
import { findRcBasisGaps } from '@/lib/reports/rc-basis-gaps'
import { vatFilingVerdict } from '@/lib/reports/vat-close-check'
import { computeVatDeclaration } from '@/lib/reports/vat-declaration'
import { insertPostedJournalEntry, seedCompany, type PostedJournalEntryLine } from './fixtures'
import { getPool } from './setup'
import { createPgRest, type PgRest } from './postgrest-over-pg'

const shim = vi.hoisted(() => ({ rest: null as PgRest | null }))

class UnusedRealtimeTransport {
  constructor() {
    throw new Error('pg-real: realtime is not used')
  }
}

vi.mock('@/lib/supabase/service-client', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/supabase/service-client')>()
  const { createPgRest } = await import('./postgrest-over-pg')
  shim.rest ??= createPgRest({ role: 'service_role' })
  return {
    ...actual,
    createServiceRoleClient: (_url: string, _key: string, options?: Parameters<typeof actual.createServiceRoleClient>[2]) =>
      actual.createServiceRoleClient('http://pg-real.invalid', 'pg-real-service-role', {
        ...options,
        global: { ...options?.global, fetch: shim.rest!.fetch },
        realtime: { transport: UnusedRealtimeTransport as never },
      }),
  }
})

type Line = [account: string, debit: number, credit: number]

let company: Awaited<ReturnType<typeof seedCompany>>
let supabase: ReturnType<typeof createServiceClientNoCookies>
let voucherNumber: number

async function post(entryDate: string, lines: Line[], sourceType = 'manual'): Promise<string> {
  return insertPostedJournalEntry({
    ...company,
    entryDate,
    sourceType,
    voucherNumber: ++voucherNumber,
    lines: lines.map(([accountNumber, debitAmount, creditAmount]): PostedJournalEntryLine => ({ accountNumber, debitAmount, creditAmount })),
  })
}

/**
 * EU goods with their basis pair. The supplier's moms is in whole kronor, so
 * each purchase is 30 öre from moms / sats and three are 90: past the gate's
 * per-rate tolerance, where a gap blocks instead of warning.
 */
const purchase = (entryDate: string) => post(entryDate, [
  ['4010', 1000.3, 0], ['2440', 0, 1000.3],
  ['4515', 1000.3, 0], ['4598', 0, 1000.3],
  ['2645', 250, 0], ['2614', 0, 250],
])

const SETTLEMENT: Line[] = [['2611', 2000, 0], ['2614', 750, 0], ['2645', 0, 750], ['2650', 0, 2000]]

const gaps = (as: SupabaseClient = supabase) => findRcBasisGaps(as, company.companyId, 'quarterly', 2026, 2)

function signedIn(userId: string): SupabaseClient {
  return createClient('http://pg-real.invalid', 'pg-real-anon', {
    auth: { persistSession: false, autoRefreshToken: false },
    global: { fetch: createPgRest({ role: 'authenticated', userId }).fetch },
    realtime: { transport: UnusedRealtimeTransport as never },
  })
}

async function verdict() {
  const { declaration } = await computeVatDeclaration(supabase, company.companyId, 'quarterly', 2026, 2)
  return { declaration, ...(await vatFilingVerdict(supabase, company.companyId, declaration)) }
}

beforeEach(async () => {
  company = await seedCompany()
  supabase = createServiceClientNoCookies()
  // Clear of the numbers the engine gives the stornos, which start at 1.
  voucherNumber = 1000
  await getPool().query(
    `INSERT INTO public.company_settings (user_id, company_id, entity_type, accounting_method, vat_registered, moms_period)
     VALUES ($1, $2, 'aktiebolag', 'accrual', true, 'quarterly')`,
    [company.userId, company.companyId],
  )
  // The engine reverses only on accounts in the company's kontoplan.
  await getPool().query(
    `INSERT INTO public.chart_of_accounts (user_id, company_id, account_number, account_name, account_class, account_type, normal_balance)
     SELECT $1, $2, a, a, left(a, 1)::int, CASE left(a, 1) WHEN '2' THEN 'liability' ELSE 'expense' END,
            CASE left(a, 1) WHEN '2' THEN 'credit' ELSE 'debit' END
     FROM unnest($3::text[]) a ON CONFLICT DO NOTHING`,
    [company.userId, company.companyId, ['2440', '2611', '2614', '2645', '2650', '6540']],
  )
  await post('2026-04-10', [['1510', 10000, 0], ['3001', 0, 8000], ['2611', 0, 2000]])
  for (const date of ['2026-04-15', '2026-05-15', '2026-06-15']) await purchase(date)
})

describe('the reverse-charge basis scan and an annulled momsredovisning', () => {
  it.each([
    ['the app booked', 'vat_settlement'],
    ['booked by hand', 'manual'],
  ])('does not read the storno of one %s as a purchase', async (_name, sourceType) => {
    const before = await verdict()
    expect(before.blocked).toBe(false)

    const settlement = await post('2026-06-30', SETTLEMENT, sourceType)
    await reverseEntry(supabase, company.companyId, company.userId, settlement)
    await post('2026-06-30', SETTLEMENT, sourceType)

    const after = await verdict()
    expect(after.declaration.rutor).toEqual(before.declaration.rutor)
    expect(after.declaration.rutor).toMatchObject({ ruta20: 3000.9, ruta30: 750 })
    expect(after.gaps).toEqual([])
    // The worklist reads as the signed-in user, under row level security.
    expect(await gaps(signedIn(company.userId))).toEqual([])
    expect(after.checks).toEqual(before.checks)
    expect(after.blocked).toBe(false)
  })

  it('still names a purchase without its basis beside the storno, and blocks on it', async () => {
    const settlement = await post('2026-06-30', SETTLEMENT, 'vat_settlement')
    await reverseEntry(supabase, company.companyId, company.userId, settlement)
    const short = await post('2026-06-20', [['6540', 4000, 0], ['2440', 0, 4000], ['2645', 1000, 0], ['2614', 0, 1000]])

    const named = [expect.objectContaining({ entryId: short, rcOutputAccount: '2614', missingBasisAmount: 4000 })]
    expect(await gaps()).toEqual(named)
    expect(await gaps(signedIn(company.userId))).toEqual(named)
    expect((await verdict()).blocked).toBe(true)
  })
})
