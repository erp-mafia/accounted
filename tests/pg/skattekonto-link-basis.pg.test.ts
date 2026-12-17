import { randomUUID } from 'node:crypto'
import { createClient, type SupabaseClient } from '@supabase/supabase-js'
import { describe, expect, it } from 'vitest'
import { refreshSkattekontoProposals } from '@/extensions/general/skatteverket/lib/skattekonto-proposals'
import { runWithActor } from '@/lib/bookkeeping/actor-context-node'
import { linkSkattekontoRow, unlinkSkattekontoRow } from '@/lib/skatteverket/skattekonto-link'
import { insertPostedJournalEntry, seedCompany } from './fixtures'
import { createPgRest } from './postgrest-over-pg'
import { getPool } from './setup'

/**
 * Covers 20261217091137_skattekonto_link_basis_and_removed: a skattekonto row
 * records why it is linked, and that a link was taken off it, whichever path
 * took it, unless the verifikat itself is gone or the sync let go of its own
 * link. The sync links exact matches by itself and reads link_removed_at to
 * never put back a link someone took away. The vocabulary and evidence CHECKs
 * are covered with the other link tables in link-basis.pg.test.ts.
 *
 * The last block drives the sync's matching step itself (the real matcher,
 * rule and link code on a supabase-js client over the pool): an exact match is
 * linked, everything uncertain is proposed, a removed link stays removed at
 * the next sync, and a reversed verifikat lets its row go to the one that
 * replaces it.
 */

type Owner = Awaited<ReturnType<typeof seedCompany>>

const postedEntry = (owner: Owner, voucherNumber: number): Promise<string> =>
  insertPostedJournalEntry({ ...owner, voucherNumber, entryDate: '2026-06-15' })

async function openRow(companyId: string, belopp = 1000, date = '2026-06-15', status = 'booked'): Promise<string> {
  const id = randomUUID()
  await getPool().query(
    `INSERT INTO public.skattekonto_transactions
       (id, company_id, dedup_key, transaktionsdatum, transaktionstext, belopp_skatteverket, status)
     VALUES ($1, $2, $3, $4, 'Inbetalning bokförd', $5, $6)`,
    [id, companyId, `pg-real-${id}`, date, belopp, status],
  )
  return id
}

const reverse = (entryId: string) =>
  getPool().query(`UPDATE public.journal_entries SET status = 'reversed' WHERE id = $1`, [entryId])

async function linkByRule(rowId: string, entryId: string): Promise<void> {
  await getPool().query(
    `UPDATE public.skattekonto_transactions
        SET journal_entry_id = $2, link_basis = 'rule_amount_date', link_evidence = '{"rule_id":"skattekonto_exact_match"}'
      WHERE id = $1`,
    [rowId, entryId],
  )
}

interface LinkState {
  journal_entry_id: string | null
  link_basis: string | null
  link_evidence: unknown
  link_removed_at: Date | null
}

async function stateOf(rowId: string): Promise<LinkState> {
  const { rows } = await getPool().query<LinkState>(
    `SELECT journal_entry_id, link_basis, link_evidence, link_removed_at FROM public.skattekonto_transactions WHERE id = $1`,
    [rowId],
  )
  return rows[0]
}

describe('skattekonto_transactions_link_ends', () => {
  it('a removed link leaves its mark and takes its basis along', async () => {
    const owner = await seedCompany()
    const entry = await postedEntry(owner, 1)
    const row = await openRow(owner.companyId)
    expect((await stateOf(row)).link_removed_at).toBeNull()

    await linkByRule(row, entry)
    expect(await stateOf(row)).toMatchObject({
      journal_entry_id: entry,
      link_basis: 'rule_amount_date',
      link_evidence: { rule_id: 'skattekonto_exact_match' },
      link_removed_at: null,
    })

    await getPool().query(`UPDATE public.skattekonto_transactions SET journal_entry_id = NULL WHERE id = $1`, [row])
    const removed = await stateOf(row)
    expect(removed).toMatchObject({ journal_entry_id: null, link_basis: null, link_evidence: null })
    expect(removed.link_removed_at).toBeInstanceOf(Date)
  })

  it('the mark stays when a person links the row again', async () => {
    const owner = await seedCompany()
    const entry = await postedEntry(owner, 1)
    const row = await openRow(owner.companyId)
    await linkByRule(row, entry)
    await getPool().query(`UPDATE public.skattekonto_transactions SET journal_entry_id = NULL WHERE id = $1`, [row])
    await getPool().query(
      `UPDATE public.skattekonto_transactions SET journal_entry_id = $2, link_basis = 'user_confirmed' WHERE id = $1`,
      [row, entry],
    )
    const again = await stateOf(row)
    expect(again).toMatchObject({ journal_entry_id: entry, link_basis: 'user_confirmed' })
    expect(again.link_removed_at).toBeInstanceOf(Date)
  })

  it('the sync letting go of its own link is no removal, and an earlier mark stays', async () => {
    const owner = await seedCompany()
    const entry = await postedEntry(owner, 1)
    const row = await openRow(owner.companyId)
    const letGo = () =>
      getPool().query(
        `UPDATE public.skattekonto_transactions SET journal_entry_id = NULL, link_basis = NULL, link_evidence = NULL WHERE id = $1`,
        [row],
      )

    await linkByRule(row, entry)
    await letGo()
    expect(await stateOf(row)).toEqual({ journal_entry_id: null, link_basis: null, link_evidence: null, link_removed_at: null })

    await linkByRule(row, entry)
    await getPool().query(`UPDATE public.skattekonto_transactions SET journal_entry_id = NULL WHERE id = $1`, [row])
    const { link_removed_at: marked } = await stateOf(row)
    expect(marked).toBeInstanceOf(Date)
    await linkByRule(row, entry)
    await letGo()
    expect((await stateOf(row)).link_removed_at).toEqual(marked)
  })

  it('a person who takes the link off a reversed verifikat is marked too: it can stand again', async () => {
    const owner = await seedCompany()
    const entry = await postedEntry(owner, 1)
    const row = await openRow(owner.companyId)
    await linkByRule(row, entry)
    await reverse(entry)
    await getPool().query(`UPDATE public.skattekonto_transactions SET journal_entry_id = NULL WHERE id = $1`, [row])
    expect((await stateOf(row)).link_removed_at).toBeInstanceOf(Date)
  })

  it('a deleted verifikat takes its links along and leaves no mark: a reset year can be imported again', async () => {
    const owner = await seedCompany()
    const draft = randomUUID()
    await getPool().query(
      `INSERT INTO public.journal_entries
         (id, user_id, company_id, fiscal_period_id, voucher_number, voucher_series, entry_date, description, source_type, status)
       VALUES ($1, $2, $3, $4, 0, 'A', '2026-06-15', 'Utkast', 'manual', 'draft')`,
      [draft, owner.userId, owner.companyId, owner.fiscalPeriodId],
    )
    const row = await openRow(owner.companyId)
    await linkByRule(row, draft)
    const client = await getPool().connect()
    try {
      await client.query('BEGIN')
      // The escape hatch every deletion door sets.
      await client.query(`SELECT set_config('gnubok.allow_delete', 'true', true)`)
      await client.query(`DELETE FROM public.journal_entries WHERE id = $1`, [draft])
      await client.query('COMMIT')
    } finally {
      client.release()
    }
    expect(await stateOf(row)).toEqual({ journal_entry_id: null, link_basis: null, link_evidence: null, link_removed_at: null })
  })

  it('a link that moves to another verifikat keeps its basis, and the sync rewriting the row marks nothing', async () => {
    const owner = await seedCompany()
    const [original, corrected] = [await postedEntry(owner, 1), await postedEntry(owner, 2)]
    const row = await openRow(owner.companyId)
    await getPool().query(`UPDATE public.skattekonto_transactions SET suggested_journal_entry_id = $2 WHERE id = $1`, [row, original])
    expect((await stateOf(row)).link_removed_at).toBeNull()

    await linkByRule(row, original)
    await getPool().query(`UPDATE public.skattekonto_transactions SET journal_entry_id = $2 WHERE id = $1`, [row, corrected])
    await getPool().query(`UPDATE public.skattekonto_transactions SET transaktionstext = 'Inbetalning' WHERE id = $1`, [row])
    expect(await stateOf(row)).toMatchObject({
      journal_entry_id: corrected,
      link_basis: 'rule_amount_date',
      link_removed_at: null,
    })
  })

  it('the audit row of an automatic link carries the rule, so the history can name it', async () => {
    const owner = await seedCompany()
    const row = await openRow(owner.companyId)
    await linkByRule(row, await postedEntry(owner, 1))
    const { rows } = await getPool().query<{ basis: string | null }>(
      `SELECT new_state ->> 'link_basis' AS basis FROM public.audit_log
        WHERE table_name = 'skattekonto_transactions' AND record_id = $1`,
      [row],
    )
    expect(rows).toEqual([{ basis: 'rule_amount_date' }])
  })
})

class UnusedRealtimeTransport {
  constructor() {
    throw new Error('pg-real: realtime is not used')
  }
}

function serviceClient(): { supabase: SupabaseClient; unsupported: string[] } {
  const rest = createPgRest({ role: 'service_role' })
  const supabase = createClient('http://pg-real.invalid', 'pg-real-service', {
    auth: { persistSession: false, autoRefreshToken: false },
    global: { fetch: rest.fetch },
    realtime: { transport: UnusedRealtimeTransport as never },
  })
  return { supabase, unsupported: rest.unsupported }
}

/** A payment into the skattekonto, booked D 1630 / C 1930. */
const payment = (owner: Owner, voucherNumber: number, amount: number, entryDate: string, sourceType = 'manual') =>
  insertPostedJournalEntry({
    ...owner,
    voucherNumber,
    entryDate,
    sourceType,
    lines: [
      { accountNumber: '1630', debitAmount: amount, creditAmount: 0 },
      { accountNumber: '1930', debitAmount: 0, creditAmount: amount },
    ],
  })

async function proposalOf(rowId: string): Promise<string | null> {
  const { rows } = await getPool().query<{ suggested_journal_entry_id: string | null }>(
    `SELECT suggested_journal_entry_id FROM public.skattekonto_transactions WHERE id = $1`,
    [rowId],
  )
  return rows[0].suggested_journal_entry_id
}

describe("the sync's matching step", () => {
  it('links the exact match, proposes the uncertain one and leaves equal rows to a person', async () => {
    const owner = await seedCompany()
    const exactEntry = await payment(owner, 1, 5000, '2026-06-13')
    const farEntry = await payment(owner, 2, 7000, '2026-06-05')
    await payment(owner, 3, 300, '2026-06-15')
    const soonEntry = await payment(owner, 4, 900, '2026-06-15')
    const monthlyEntry = await payment(owner, 5, 2100, '2026-06-15')
    const exact = await openRow(owner.companyId, 5000)
    const far = await openRow(owner.companyId, 7000)
    const twins = [await openRow(owner.companyId, 300), await openRow(owner.companyId, 300, '2026-06-20')]
    // An equal row is on its way, and an equal one from last month has no verifikat.
    const soon = await openRow(owner.companyId, 900)
    await openRow(owner.companyId, 900, '2026-06-22', 'upcoming')
    const monthly = await openRow(owner.companyId, 2100)
    await openRow(owner.companyId, 2100, '2026-05-12')
    const { supabase, unsupported } = serviceClient()

    const result = await refreshSkattekontoProposals(supabase, owner.companyId, '1630')

    expect(unsupported).toEqual([])
    expect(result.linked).toEqual([{ skattekonto_transaction_id: exact, journal_entry_id: exactEntry }])
    expect(await stateOf(exact)).toMatchObject({ journal_entry_id: exactEntry, link_basis: 'rule_amount_date' })
    for (const [row, entry] of [[far, farEntry], [soon, soonEntry], [monthly, monthlyEntry]]) {
      expect((await stateOf(row)).journal_entry_id).toBeNull()
      expect(await proposalOf(row)).toBe(entry)
    }
    for (const twin of twins) expect((await stateOf(twin)).journal_entry_id).toBeNull()
  })

  it('a link a person removed stays removed: the next sync only proposes it, and a person may link it again', async () => {
    const owner = await seedCompany()
    const entry = await payment(owner, 1, 5000, '2026-06-15')
    const row = await openRow(owner.companyId, 5000)
    const { supabase, unsupported } = serviceClient()
    expect((await refreshSkattekontoProposals(supabase, owner.companyId, '1630')).linked).toHaveLength(1)

    await unlinkSkattekontoRow(supabase, owner.companyId, row)
    for (let sync = 0; sync < 2; sync++) {
      expect((await refreshSkattekontoProposals(supabase, owner.companyId, '1630')).linked).toEqual([])
      expect((await stateOf(row)).journal_entry_id).toBeNull()
      expect(await proposalOf(row)).toBe(entry)
    }
    // Nor does a sync that read the row before the link was taken off.
    await expect(
      linkSkattekontoRow(supabase, owner.companyId, row, entry, { account: '1630', linkBasis: { basis: 'rule_amount_date' } }),
    ).rejects.toMatchObject({ code: 'LINK_RACE' })

    await linkSkattekontoRow(supabase, owner.companyId, row, entry, { account: '1630' })
    expect(await stateOf(row)).toMatchObject({ journal_entry_id: entry, link_basis: 'user_confirmed' })
    expect(unsupported).toEqual([])
  })

  it("lets go of its own link when the verifikat is reversed, links the one that replaces it, and leaves a person's link", async () => {
    const owner = await seedCompany()
    const undone = await payment(owner, 1, 5000, '2026-06-15')
    const chosen = await payment(owner, 2, 700, '2026-06-15')
    const [row, byHand] = [await openRow(owner.companyId, 5000), await openRow(owner.companyId, 700)]
    const { supabase, unsupported } = serviceClient()
    await linkSkattekontoRow(supabase, owner.companyId, byHand, chosen, { account: '1630' })
    expect((await refreshSkattekontoProposals(supabase, owner.companyId, '1630')).linked).toHaveLength(1)

    await reverse(undone)
    await reverse(chosen)
    expect((await refreshSkattekontoProposals(supabase, owner.companyId, '1630')).linked).toEqual([])
    expect(await stateOf(row)).toMatchObject({ journal_entry_id: null, link_basis: null, link_removed_at: null })
    expect(await stateOf(byHand)).toMatchObject({ journal_entry_id: chosen, link_basis: 'user_confirmed' })

    const replacement = await payment(owner, 3, 5000, '2026-06-15')
    expect((await refreshSkattekontoProposals(supabase, owner.companyId, '1630')).linked).toEqual([
      { skattekonto_transaction_id: row, journal_entry_id: replacement },
    ])
    expect(await stateOf(row)).toMatchObject({ journal_entry_id: replacement, link_basis: 'rule_amount_date' })
    expect(unsupported).toEqual([])
  })

  it('a sync an API key started only proposes; the scheduled one links the same row', async () => {
    const owner = await seedCompany()
    const entry = await payment(owner, 1, 5000, '2026-06-15')
    const row = await openRow(owner.companyId, 5000)
    const { supabase, unsupported } = serviceClient()

    const byKey = await runWithActor({ type: 'api_key' }, () => refreshSkattekontoProposals(supabase, owner.companyId, '1630'))
    expect(byKey.linked).toEqual([])
    expect((await stateOf(row)).journal_entry_id).toBeNull()
    expect(await proposalOf(row)).toBe(entry)

    const scheduled = await runWithActor({ type: 'cron' }, () => refreshSkattekontoProposals(supabase, owner.companyId, '1630'))
    expect(scheduled.linked).toEqual([{ skattekonto_transaction_id: row, journal_entry_id: entry }])
    expect(await stateOf(row)).toMatchObject({ journal_entry_id: entry, link_basis: 'rule_amount_date' })
    expect(unsupported).toEqual([])
  })

  it('proposes an ingående balans of the same amount, never links it', async () => {
    const owner = await seedCompany()
    const opening = await payment(owner, 1, 5000, '2026-06-15', 'opening_balance')
    const row = await openRow(owner.companyId, 5000)
    const { supabase, unsupported } = serviceClient()
    expect((await refreshSkattekontoProposals(supabase, owner.companyId, '1630')).linked).toEqual([])
    expect((await stateOf(row)).journal_entry_id).toBeNull()
    expect(await proposalOf(row)).toBe(opening)
    expect(unsupported).toEqual([])
  })
})
