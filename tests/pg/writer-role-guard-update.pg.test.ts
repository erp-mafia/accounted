import { describe, expect, it } from 'vitest'
import type { PoolClient } from 'pg'
import { getPool, withUserContext } from './setup'
import { insertCompanyMember, seedCompany } from './fixtures'

/**
 * 20270101114118_writer_role_guard_before_and_after_update.sql: an update needs a
 * writing role in the company the row has before it and in the one it has after
 * it, on tables with a company_id of their own and on child tables that take
 * their company from a parent row.
 */

type Role = 'admin' | 'member' | 'viewer'

async function one(sql: string, params: unknown[]): Promise<string> {
  return (await getPool().query<{ id: string }>(sql, params)).rows[0]!.id
}

/** Two companies. The owner of `own` has `role` in `books`, which holds an article and a recurring invoice. */
async function seedTwoCompanies(role: Role) {
  const books = await seedCompany()
  const own = await seedCompany()
  await insertCompanyMember({ companyId: books.companyId, userId: own.userId, role })

  const customer = (c: { companyId: string; userId: string }) =>
    one(
      `INSERT INTO public.customers (user_id, company_id, name, customer_type)
       VALUES ($1, $2, 'Kund', 'swedish_business') RETURNING id`,
      [c.userId, c.companyId],
    )
  const schedule = (c: { companyId: string; userId: string }, customerId: string) =>
    one(
      `INSERT INTO public.recurring_invoice_schedules
         (user_id, company_id, customer_id, name, day_of_month, next_run_date)
       VALUES ($1, $2, $3, 'Abonnemang', 1, '2027-02-01') RETURNING id`,
      [c.userId, c.companyId, customerId],
    )

  const ownCustomerId = await customer(own)
  const ownScheduleId = await schedule(own, ownCustomerId)
  const scheduleId = await schedule(books, await customer(books))
  const scheduleItemId = await one(
    `INSERT INTO public.recurring_invoice_schedule_items
       (schedule_id, description, quantity, unit_price, vat_rate)
     VALUES ($1, 'Abonnemang', 1, 100, 25) RETURNING id`,
    [scheduleId],
  )
  const articleId = await one(
    `INSERT INTO public.articles (user_id, company_id, name) VALUES ($1, $2, 'Artikel') RETURNING id`,
    [books.userId, books.companyId],
  )
  return { caller: own.userId, books, own, ownCustomerId, ownScheduleId, scheduleId, scheduleItemId, articleId }
}

type Seed = Awaited<ReturnType<typeof seedTwoCompanies>>

const moves: Array<[string, (c: PoolClient, s: Seed) => Promise<{ rowCount: number | null }>]> = [
  [
    'a row with its own company',
    (c, s) => c.query(`UPDATE public.articles SET company_id = $2 WHERE id = $1`, [s.articleId, s.own.companyId]),
  ],
  [
    'a row that changes its customer with it',
    (c, s) =>
      c.query(`UPDATE public.recurring_invoice_schedules SET company_id = $2, customer_id = $3 WHERE id = $1`, [
        s.scheduleId,
        s.own.companyId,
        s.ownCustomerId,
      ]),
  ],
  [
    'a row that takes its company from a parent',
    (c, s) =>
      c.query(`UPDATE public.recurring_invoice_schedule_items SET schedule_id = $2 WHERE id = $1`, [
        s.scheduleItemId,
        s.ownScheduleId,
      ]),
  ],
]

describe('the writer-role guards ask about the company before and after an update (pg)', () => {
  it.each(moves)('needs a writing role in the company it has: %s', async (_label, move) => {
    const seed = await seedTwoCompanies('viewer')
    await expect(withUserContext(seed.caller, (c) => move(c, seed))).rejects.toMatchObject({ code: '42501' })
  })

  it.each(moves)('takes the update from someone who writes in both companies: %s', async (_label, move) => {
    const seed = await seedTwoCompanies('member')
    expect((await withUserContext(seed.caller, (c) => move(c, seed))).rowCount).toBe(1)
  })

  it('needs a writing role in the company it gets', async () => {
    const seed = await seedTwoCompanies('viewer')
    const ownArticleId = await one(
      `INSERT INTO public.articles (user_id, company_id, name) VALUES ($1, $2, 'Egen') RETURNING id`,
      [seed.caller, seed.own.companyId],
    )
    await expect(
      withUserContext(seed.caller, (c) =>
        c.query(`UPDATE public.articles SET company_id = $2 WHERE id = $1`, [ownArticleId, seed.books.companyId]),
      ),
    ).rejects.toMatchObject({ code: '42501' })
  })

  it('needs a writing role in the company of the parent it gets', async () => {
    const seed = await seedTwoCompanies('viewer')
    const ownItemId = await one(
      `INSERT INTO public.recurring_invoice_schedule_items
         (schedule_id, description, quantity, unit_price, vat_rate)
       VALUES ($1, 'Egen rad', 1, 100, 25) RETURNING id`,
      [seed.ownScheduleId],
    )
    await expect(
      withUserContext(seed.caller, (c) =>
        c.query(`UPDATE public.recurring_invoice_schedule_items SET schedule_id = $2 WHERE id = $1`, [
          ownItemId,
          seed.scheduleId,
        ]),
      ),
    ).rejects.toMatchObject({ code: '42501' })
  })
})

describe('the writer-role guards on writes inside one company (pg)', () => {
  const writes = (c: PoolClient, s: Seed) => ({
    update: () => c.query(`UPDATE public.articles SET name = 'Nytt namn' WHERE id = $1`, [s.articleId]),
    updateLine: () =>
      c.query(`UPDATE public.recurring_invoice_schedule_items SET description = 'Ny rad' WHERE id = $1`, [
        s.scheduleItemId,
      ]),
    insert: () =>
      c.query(`INSERT INTO public.articles (user_id, company_id, name) VALUES ($1, $2, 'Ny')`, [
        s.caller,
        s.books.companyId,
      ]),
    deleteLine: () => c.query(`DELETE FROM public.recurring_invoice_schedule_items WHERE id = $1`, [s.scheduleItemId]),
    delete: () => c.query(`DELETE FROM public.articles WHERE id = $1`, [s.articleId]),
  })
  const names = ['update', 'updateLine', 'insert', 'deleteLine', 'delete'] as const

  it.each(names)('takes the %s of a member', async (name) => {
    const seed = await seedTwoCompanies('member')
    expect((await withUserContext(seed.caller, (c) => writes(c, seed)[name]())).rowCount).toBe(1)
  })

  it.each(names)('refuses the %s of a viewer', async (name) => {
    const seed = await seedTwoCompanies('viewer')
    await expect(withUserContext(seed.caller, (c) => writes(c, seed)[name]())).rejects.toMatchObject({ code: '42501' })
  })
})
