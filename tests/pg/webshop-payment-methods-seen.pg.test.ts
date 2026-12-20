import { describe, it, expect } from 'vitest'
import { getPool, withUserContext } from './setup'
import { seedCompany } from './fixtures'

/** webshop_store_payment_methods (20261220151700) for a store with these orders, as its member reads it. */
async function paymentMethodsSeen(rows: Array<Record<string, string | null>>) {
  const { userId, companyId } = await seedCompany()
  for (const row of rows) {
    await getPool().query(
      `INSERT INTO public.webshop_orders (company_id, user_id, platform, store_scope, external_id, platform_order_id,
         order_number, order_date, currency, total, payment_method, payment_method_title, status)
       VALUES ($1, $2, 'zettle', 'kassan', gen_random_uuid(), '1', '1', '2026-12-01', 'SEK', 100, $3, $4, $5)`,
      [companyId, userId, row.payment_method, row.payment_method_title, row.status],
    )
  }
  return withUserContext(userId, async (client) => {
    const read = `SELECT method, title FROM public.webshop_store_payment_methods($1, 'zettle', 'kassan')`
    return (await client.query(read, [companyId])).rows
  })
}

describe('paymentMethodsSeen', () => {
  it('lists each method once, the most used first, with its title', async () => {
    await expect(
      paymentMethodsSeen([
        { payment_method: 'SWISH', payment_method_title: 'Swish', status: 'paid' },
        { payment_method: 'IZETTLE_CARD', payment_method_title: 'Kort', status: 'paid' },
        { payment_method: 'SWISH', payment_method_title: 'Swish', status: 'refunded' },
      ]),
    ).resolves.toEqual([
      { method: 'SWISH', title: 'Swish' },
      { method: 'IZETTLE_CARD', title: 'Kort' },
    ])
  })

  it('skips rows without a payment method (Shopify sends an empty gateway name)', async () => {
    await expect(
      paymentMethodsSeen([
        { payment_method: null, payment_method_title: null, status: 'paid' },
        { payment_method: '', payment_method_title: null, status: 'paid' },
      ]),
    ).resolves.toEqual([])
  })

  it('never takes a needs_review title as the method name, and lets a later row name it', async () => {
    // Zettle stores why a purchase is held in the title of a needs_review row.
    await expect(
      paymentMethodsSeen([
        {
          payment_method: 'IZETTLE_CARD',
          payment_method_title: 'Dricks ingår: bokför manuellt',
          status: 'needs_review',
        },
        { payment_method: 'IZETTLE_CASH', payment_method_title: 'Delad betalning: bokför manuellt', status: 'needs_review' },
        { payment_method: 'IZETTLE_CARD', payment_method_title: 'Kort', status: 'paid' },
      ]),
    ).resolves.toEqual([
      { method: 'IZETTLE_CARD', title: 'Kort' },
      { method: 'IZETTLE_CASH', title: null },
    ])
  })
})
