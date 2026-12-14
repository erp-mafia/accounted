/**
 * pg-real tests for 20261214160100_group_tree_prefetch_candidates.sql: the
 * companies whose public ownership tree the hourly cron fetches before
 * anyone opens the group map (lib/commitments/tree-prefetch.ts). Picked:
 * a listed legal form, in use, with a sign of a group (accounts for
 * koncernföretag, a company holder in the aktiebok, a group link, a holding
 * name), never fetched and not already in a tree a member sees; most signs
 * first. Only the service role may ask.
 *
 * Other test files share the database, so every check reads only the
 * companies this file seeds.
 */
import { beforeAll, describe, expect, it } from 'vitest'
import { randomUUID } from 'node:crypto'
import { getPool, withUserContext } from './setup'
import { insertAuthUser, insertCompany, insertCompanyMember, insertFiscalPeriod, insertPostedJournalEntry } from './fixtures'

const RANGE_STARTS = ['1310', '2860', '8820']
const RANGE_ENDS = ['1319', '2869', '8829']

function orgNumber(): string {
  return `559${String(Math.floor(Math.random() * 10_000_000)).padStart(7, '0')}`
}

async function company(params: { name: string; entityType?: 'aktiebolag' | 'enskild_firma'; signedIn?: boolean; userId?: string }) {
  const userId = params.userId ?? (await insertAuthUser())
  const companyId = await insertCompany({ createdBy: userId, name: params.name, entityType: params.entityType })
  const org = orgNumber()
  await getPool().query(`UPDATE public.companies SET org_number = $2 WHERE id = $1`, [companyId, org])
  await insertCompanyMember({ companyId, userId, role: 'owner' })
  if (params.signedIn !== false) {
    await getPool().query(`UPDATE auth.users SET last_sign_in_at = now() WHERE id = $1`, [userId])
  }
  return { userId, companyId, org }
}

async function saveTree(companyId: string, orgNumbers: string[]) {
  const tree = { nodes: orgNumbers.map((o) => ({ key: `org:${o}`, kind: 'company', name: 'X AB', org_number: o, country: 'SE' })), edges: [] }
  await getPool().query(
    `INSERT INTO public.company_ownership_trees (company_id, source, fetched_at, tree) VALUES ($1, 'tic', now(), $2::jsonb)`,
    [companyId, JSON.stringify(tree)],
  )
}

async function candidates(limit = 1000): Promise<Array<{ company_id: string; org_number: string; signals: number }>> {
  const { rows } = await getPool().query(
    `SELECT company_id, org_number, provider_company_id, signals
     FROM public.group_tree_prefetch_candidates($1::text[], $2::text[], $3::text[], now() - interval '30 days', $4)`,
    [['aktiebolag'], RANGE_STARTS, RANGE_ENDS, limit],
  )
  return rows
}

const seeded: Record<string, { userId: string; companyId: string; org: string }> = {}

beforeAll(async () => {
  seeded.holding = await company({ name: 'Prefetch Holding AB' })
  seeded.linked = await company({ name: 'Prefetch Länk Holding AB' })
  await getPool().query(
    `INSERT INTO public.company_group_links (company_id, user_id, relation, counterparty_name) VALUES ($1, $2, 'subsidiary', 'Dotter AB')`,
    [seeded.linked.companyId, seeded.linked.userId],
  )
  seeded.books = await company({ name: 'Prefetch Böcker AB' })
  const period = await insertFiscalPeriod({ userId: seeded.books.userId, companyId: seeded.books.companyId })
  await insertPostedJournalEntry({
    userId: seeded.books.userId,
    companyId: seeded.books.companyId,
    fiscalPeriodId: period,
    voucherNumber: 1,
    entryDate: '2026-03-15',
    lines: [
      { accountNumber: '1930', debitAmount: 500, creditAmount: 0 },
      { accountNumber: '2860', debitAmount: 0, creditAmount: 500 },
    ],
  })
  seeded.plain = await company({ name: 'Prefetch Vanlig AB' })
  seeded.idle = await company({ name: 'Prefetch Vilande Holding AB', signedIn: false })
  seeded.fetched = await company({ name: 'Prefetch Hämtad Holding AB' })
  await saveTree(seeded.fetched.companyId, [seeded.fetched.org])
  seeded.parent = await company({ name: 'Prefetch Moder AB' })
  seeded.covered = await company({ name: 'Prefetch Täckt Holding AB', userId: seeded.parent.userId })
  await saveTree(seeded.parent.companyId, [seeded.parent.org, seeded.covered.org])
  seeded.stranger = await company({ name: 'Prefetch Främling Holding AB' })
  // A tree of a company no member of the stranger's sees: it still needs its own.
  const other = await company({ name: 'Prefetch Annan AB' })
  await saveTree(other.companyId, [other.org, seeded.stranger.org])
  seeded.firm = await company({ name: 'Prefetch Holding', entityType: 'enskild_firma' })
})

describe('group_tree_prefetch_candidates', () => {
  it('picks companies in use with a sign of a group, never fetched and not in a tree a member sees', async () => {
    const ids = new Set((await candidates()).map((r) => r.company_id))
    const picked = Object.entries(seeded).filter(([, c]) => ids.has(c.companyId)).map(([name]) => name).sort()
    expect(picked).toEqual(['books', 'holding', 'linked', 'stranger'])
  })

  it('answers the org number as its 10-digit key and counts the signs', async () => {
    const rows = await candidates()
    const linked = rows.find((r) => r.company_id === seeded.linked.companyId)
    expect(linked).toMatchObject({ org_number: seeded.linked.org, signals: 2 })
    expect(rows.find((r) => r.company_id === seeded.books.companyId)?.signals).toBe(1)
  })

  it('puts the companies with the most signs first', async () => {
    const rows = await candidates()
    const order = rows.map((r) => r.company_id)
    expect(order.indexOf(seeded.linked.companyId)).toBeLessThan(order.indexOf(seeded.holding.companyId))
    for (let i = 1; i < rows.length; i++) expect(rows[i - 1].signals).toBeGreaterThanOrEqual(rows[i].signals)
  })

  it('answers no more than the limit, and nothing for a limit of 0', async () => {
    expect(await candidates(1)).toHaveLength(1)
    expect(await candidates(0)).toHaveLength(0)
  })

  it('lets no signed-in user ask', async () => {
    await expect(
      withUserContext(seeded.holding.userId, (client) =>
        client.query(`SELECT * FROM public.group_tree_prefetch_candidates(ARRAY['aktiebolag'], ARRAY['1310'], ARRAY['1319'], now(), 10)`),
      ),
    ).rejects.toThrow(/permission denied/)
  })

  it('reads the books from the ledger summaries, so a draft alone is no sign', async () => {
    const draftOnly = await company({ name: 'Prefetch Utkast AB' })
    const period = await insertFiscalPeriod({ userId: draftOnly.userId, companyId: draftOnly.companyId })
    const entryId = randomUUID()
    await getPool().query(
      `INSERT INTO public.journal_entries (id, user_id, company_id, fiscal_period_id, voucher_number, voucher_series, entry_date, description, source_type, status)
       VALUES ($1, $2, $3, $4, 0, 'A', '2026-03-15', 'Utkast', 'manual', 'draft')`,
      [entryId, draftOnly.userId, draftOnly.companyId, period],
    )
    await getPool().query(
      `INSERT INTO public.journal_entry_lines (journal_entry_id, account_number, debit_amount, credit_amount) VALUES ($1, '2860', 0, 100), ($1, '1930', 100, 0)`,
      [entryId],
    )
    const ids = new Set((await candidates()).map((r) => r.company_id))
    expect(ids.has(draftOnly.companyId)).toBe(false)
  })
})
