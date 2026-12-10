/**
 * pg-real tests for 20261210230000_company_ownership_trees.sql: the saved
 * public ownership tree of the group map. Members read their companies' trees
 * and nothing else; no member writes, changes or removes one (the service
 * role writes a fetched tree); the CHECKs hold.
 */
import { beforeAll, describe, expect, it } from 'vitest'
import { getPool, withUserContext } from './setup'
import { seedCompany } from './fixtures'

let a: { userId: string; companyId: string }
let b: { userId: string; companyId: string }

const TREE = JSON.stringify({ nodes: [{ key: 'org:5590001003', kind: 'company', name: 'Exempel Holding AB', org_number: '5590001003', country: 'SE' }], edges: [] })

beforeAll(async () => {
  a = await seedCompany()
  b = await seedCompany()
  await getPool().query(
    `INSERT INTO public.company_ownership_trees (company_id, source, fetched_at, tree) VALUES ($1, 'tic', now(), $3::jsonb), ($2, 'tic', now(), $3::jsonb)`,
    [a.companyId, b.companyId, TREE],
  )
})

describe('company_ownership_trees', () => {
  it('lets a member read their own company\'s tree and not another company\'s', async () => {
    const rows = await withUserContext(a.userId, (client) =>
      client.query<{ company_id: string }>(`SELECT company_id FROM public.company_ownership_trees WHERE company_id = ANY($1::uuid[])`, [[a.companyId, b.companyId]]),
    )
    expect(rows.rows.map((r) => r.company_id)).toEqual([a.companyId])
  })

  it('lets no member write, change or remove a tree', async () => {
    await expect(
      withUserContext(a.userId, (client) =>
        client.query(`INSERT INTO public.company_ownership_trees (company_id, source, fetched_at, tree) VALUES ($1, 'tic', now(), '{}'::jsonb)`, [a.companyId]),
      ),
    ).rejects.toThrow(/permission denied|row-level security/)
    await expect(
      withUserContext(a.userId, (client) => client.query(`UPDATE public.company_ownership_trees SET tree = '{}'::jsonb WHERE company_id = $1`, [a.companyId])),
    ).rejects.toThrow(/permission denied/)
    await expect(
      withUserContext(a.userId, (client) => client.query(`DELETE FROM public.company_ownership_trees WHERE company_id = $1`, [a.companyId])),
    ).rejects.toThrow(/permission denied/)
  })

  it('keeps one tree per company, from a known source, as an object', async () => {
    await expect(
      getPool().query(`INSERT INTO public.company_ownership_trees (company_id, source, fetched_at, tree) VALUES ($1, 'tic', now(), '{}'::jsonb)`, [a.companyId]),
    ).rejects.toThrow(/company_ownership_trees_pkey/)
    const c = await seedCompany()
    await expect(
      getPool().query(`INSERT INTO public.company_ownership_trees (company_id, source, fetched_at, tree) VALUES ($1, 'roaring', now(), '{}'::jsonb)`, [c.companyId]),
    ).rejects.toThrow(/company_ownership_trees_source_check/)
    await expect(
      getPool().query(`INSERT INTO public.company_ownership_trees (company_id, source, fetched_at, tree) VALUES ($1, 'tic', now(), '[]'::jsonb)`, [c.companyId]),
    ).rejects.toThrow(/company_ownership_trees_tree_check/)
  })

})
