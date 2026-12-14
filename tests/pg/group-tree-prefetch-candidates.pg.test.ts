/**
 * pg-real tests for group_tree_prefetch_candidates as
 * 20261214173000_group_tree_prefetch_candidates_in_batches.sql leaves it:
 * the companies whose public ownership tree the hourly cron fetches before
 * anyone opens the group map (lib/commitments/tree-prefetch.ts), a batch at
 * a time after a cursor. Answered: a listed legal form, in use, never
 * fetched, each with its count of group signs (accounts for koncernföretag,
 * a company holder in the aktiebok, a group link, a holding name), 0 when it
 * shows none or a tree a member sees covers it. Only the service role may ask.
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

type Row = { company_id: string; org_number: string; created_at: Date; signals: number }

async function batch(after: string, size: number): Promise<Row[]> {
  const { rows } = await getPool().query<Row>(
    `SELECT company_id, org_number, provider_company_id, created_at, signals
     FROM public.group_tree_prefetch_candidates($1::text[], $2::text[], $3::text[], now() - interval '30 days', $4::uuid, $5)`,
    [['aktiebolag'], RANGE_STARTS, RANGE_ENDS, after, size],
  )
  return rows
}

/** Every company answered, paging as the job does. */
async function all(size = 200): Promise<Row[]> {
  const out: Row[] = []
  let after = '00000000-0000-0000-0000-000000000000'
  for (;;) {
    const rows = await batch(after, size)
    out.push(...rows)
    if (rows.length < size) return out
    after = rows[rows.length - 1].company_id
  }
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
  it('answers companies in use that were never fetched, and leaves out the idle, the fetched and other legal forms', async () => {
    const ids = new Set((await all()).map((r) => r.company_id))
    const answered = Object.entries(seeded).filter(([, c]) => ids.has(c.companyId)).map(([name]) => name).sort()
    expect(answered).toEqual(['books', 'covered', 'holding', 'linked', 'plain', 'stranger'])
  })

  it('counts the signs of a group, 0 without any and 0 when a tree a member sees covers the company', async () => {
    const rows = new Map((await all()).map((r) => [r.company_id, r]))
    const signs = (name: string) => rows.get(seeded[name].companyId)?.signals
    expect(signs('linked')).toBe(2)
    expect(signs('books')).toBe(1)
    expect(signs('holding')).toBe(1)
    expect(signs('stranger')).toBe(1)
    expect(signs('plain')).toBe(0)
    expect(signs('covered')).toBe(0)
    expect(rows.get(seeded.linked.companyId)?.org_number).toBe(seeded.linked.org)
  })

  it('answers a batch in id order after the cursor, no more than the batch size, nothing for 0', async () => {
    const first = await batch('00000000-0000-0000-0000-000000000000', 3)
    expect(first.length).toBeLessThanOrEqual(3)
    const ids = first.map((r) => r.company_id)
    expect([...ids].sort()).toEqual(ids)
    if (first.length > 0) {
      const next = await batch(first[first.length - 1].company_id, 3)
      for (const r of next) expect(r.company_id > first[first.length - 1].company_id).toBe(true)
    }
    expect(await batch('00000000-0000-0000-0000-000000000000', 0)).toHaveLength(0)
  })

  it('lets no signed-in user ask', async () => {
    await expect(
      withUserContext(seeded.holding.userId, (client) =>
        client.query(`SELECT * FROM public.group_tree_prefetch_candidates(ARRAY['aktiebolag'], ARRAY['1310'], ARRAY['1319'], now(), '00000000-0000-0000-0000-000000000000'::uuid, 10)`),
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
    const row = (await all()).find((r) => r.company_id === draftOnly.companyId)
    expect(row?.signals).toBe(0)
  })
})
