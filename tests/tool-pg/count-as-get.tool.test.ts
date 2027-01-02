/**
 * A count sent as a GET for no rows (lib/supabase/count-as-get.ts) is the
 * number PostgREST names for the HEAD request supabase-js writes: asked both
 * ways of a real PostgREST, over the same rows.
 */
import { beforeAll, describe, expect, it } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'
import { seedCompany } from '@/tests/pg/fixtures'
import { getPool } from '@/tests/pg/setup'
import { withCountsAsGet } from '@/lib/supabase/count-as-get'
import { createToolPgClient } from './client'

describe('a count as HEAD and as GET', () => {
  let asHead: SupabaseClient
  let asGet: SupabaseClient
  let companyId: string

  beforeAll(async () => {
    asHead = createToolPgClient()
    asGet = createToolPgClient({ wrapFetch: withCountsAsGet })
    const seeded = await seedCompany()
    companyId = seeded.companyId
    await getPool().query(
      `INSERT INTO public.customers (user_id, company_id, name, customer_type, email)
       SELECT $1, $2, 'Kund ' || n, 'swedish_business', CASE WHEN n % 4 = 0 THEN 'kund' || n || '@example.com' END
         FROM generate_series(1, 1200) n`,
      [seeded.userId, companyId],
    )
  })

  const customers = (client: SupabaseClient, select = 'id') =>
    client.from('customers').select(select, { count: 'exact', head: true }).eq('company_id', companyId)

  it.each<[string, number, (client: SupabaseClient) => PromiseLike<unknown>]>([
    ['every row', 1200, (client) => customers(client)],
    ['every column', 1200, (client) => customers(client, '*')],
    ['a filter', 300, (client) => customers(client).not('email', 'is', null)],
    ['an or filter', 2, (client) => customers(client).or('name.eq.Kund 1,name.eq.Kund 2')],
    ['no row', 0, (client) => customers(client).eq('name', 'Ingen')],
    ['a limit', 1200, (client) => customers(client).limit(1)],
    ['a joined table', 300, (client) => customers(client, 'id, companies!inner(id)').eq('companies.id', companyId).not('email', 'is', null)],
  ])('%s: %i', async (_what, count, ask) => {
    const expected = { count, data: null, error: null }
    expect(await ask(asHead)).toMatchObject(expected)
    expect(await ask(asGet)).toMatchObject(expected)
  })
})
