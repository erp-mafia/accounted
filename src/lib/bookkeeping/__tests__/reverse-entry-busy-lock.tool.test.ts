/**
 * reverseEntry against a real PostgREST and the real lock triggers while
 * another booking of the same company is being numbered: what "Ångra alla"
 * does to itself when it stornoes five bank rows at once.
 *
 * commit_journal_entry holds the company row until it commits. The storno's
 * lines insert and its compare-and-set on the original observe that row with
 * FOR SHARE NOWAIT and are refused with CASH_ACCOUNT_OPERATION_BUSY. Tried
 * once, the first cancelled the storno as a draft; the second cancelled it
 * after it had drawn its voucher number, or, when the cleanup was refused
 * too, left it posted beside an original still marked posted. The engine now
 * tries the refused statement again until the other booking is numbered.
 */
import type { PoolClient } from 'pg'
import { describe, expect, it } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'
import { reverseEntry } from '@/lib/bookkeeping/engine'
import { insertBalancedLines, insertDraftJournalEntry, insertPostedJournalEntry, seedCompany } from '@/tests/pg/fixtures'
import { getClient, getPool } from '@/tests/pg/setup'
import { createToolPgClient } from '@/tests/tool-pg/client'

type Company = Awaited<ReturnType<typeof seedCompany>>

/** A company with a posted verifikat to undo, its accounts in the chart. */
async function companyWithPostedVerifikat() {
  const company = await seedCompany()
  for (const [number, name, type] of [
    ['1930', 'Företagskonto', 'asset'],
    ['3001', 'Försäljning', 'revenue'],
  ] as const) {
    await getPool().query(
      `INSERT INTO public.chart_of_accounts
         (user_id, company_id, account_number, account_name, account_class,
          account_group, account_type, normal_balance, plan_type, is_system_account)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'full_bas', false)`,
      [company.userId, company.companyId, number, name, Number(number[0]), number.slice(0, 2), type,
        type === 'asset' ? 'debit' : 'credit'],
    )
  }
  const original = await insertPostedJournalEntry({ ...company, description: 'Bank row' })
  // Another booking of the company, numbered while the storno runs.
  const other = await insertDraftJournalEntry(company)
  await insertBalancedLines(other)
  return { company, original, other }
}

/**
 * Starts numbering `other` on its own connection and keeps the company row
 * until `holdMs` have passed. Resolves once the row is held; `released`
 * settles when the other booking has committed.
 */
async function numberAnotherBooking(company: Company, other: string, holdMs: number) {
  const holder: PoolClient = await getClient()
  await holder.query('BEGIN')
  await holder.query('SELECT * FROM commit_journal_entry($1, $2)', [company.companyId, other])
  const released = new Promise<void>((resolve, reject) => {
    setTimeout(() => {
      holder
        .query('COMMIT')
        .then(() => resolve(), reject)
        .finally(() => holder.release())
    }, holdMs)
  })
  return { released }
}

/**
 * The tool-pg client, except that its first compare-and-set on a verifikat
 * waits until `beforeFirst` has run: the other booking is then being
 * numbered at the very moment the storno marks its original reversed.
 */
function clientArmedAtTheCompareAndSet(beforeFirst: () => Promise<unknown>): SupabaseClient {
  const client = createToolPgClient()
  const from = client.from.bind(client)
  let armed = true
  ;(client as unknown as { from: (table: string) => unknown }).from = (table: string) => {
    const builder = from(table) as unknown as { update: (...args: unknown[]) => unknown }
    if (table !== 'journal_entries') return builder
    const update = builder.update.bind(builder)
    builder.update = (...args: unknown[]) => {
      const filter = update(...args) as { then: (...a: unknown[]) => unknown }
      if (armed && (args[0] as { status?: string } | undefined)?.status === 'reversed') {
        armed = false
        const then = filter.then.bind(filter)
        filter.then = (...a: unknown[]) => beforeFirst().then(() => then(...a))
      }
      return filter
    }
    return builder
  }
  return client
}

async function entriesOf(companyId: string) {
  const { rows } = await getPool().query<{ id: string; status: string; voucher_number: number; reversed_by_id: string | null }>(
    `SELECT id, status, voucher_number, reversed_by_id FROM public.journal_entries WHERE company_id = $1 ORDER BY voucher_number`,
    [companyId],
  )
  return rows
}

describe('reverseEntry while another booking of the company is being numbered (real PostgREST)', () => {
  it('posts the storno once the other booking is numbered: its lines insert is tried again', async () => {
    const { company, original, other } = await companyWithPostedVerifikat()

    const { released } = await numberAnotherBooking(company, other, 300)
    const storno = await reverseEntry(createToolPgClient(), company.companyId, company.userId, original)
    await released

    expect(storno).toMatchObject({ status: 'posted', reverses_id: original })
    const entries = await entriesOf(company.companyId)
    expect(entries.find((e) => e.id === original)).toMatchObject({ status: 'reversed', reversed_by_id: storno.id })
    expect(entries.filter((e) => e.status === 'cancelled')).toEqual([])
  })

  it('marks the original reversed once the other booking is numbered, and the storno keeps its number', async () => {
    const { company, original, other } = await companyWithPostedVerifikat()
    let released: Promise<void> = Promise.resolve()
    const client = clientArmedAtTheCompareAndSet(async () => {
      ;({ released } = await numberAnotherBooking(company, other, 300))
    })

    const storno = await reverseEntry(client, company.companyId, company.userId, original)
    await released

    expect(storno).toMatchObject({ status: 'posted', reverses_id: original })
    const entries = await entriesOf(company.companyId)
    expect(entries.find((e) => e.id === original)).toMatchObject({ status: 'reversed', reversed_by_id: storno.id })
    expect(entries.find((e) => e.id === storno.id)).toMatchObject({ status: 'posted', voucher_number: storno.voucher_number })
    // Nothing cancelled: no voucher number was drawn for a storno that does not stand.
    expect(entries.filter((e) => e.status === 'cancelled')).toEqual([])
  })
})
