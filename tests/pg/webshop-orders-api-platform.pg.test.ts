import { describe, it, expect } from 'vitest'
import { randomUUID } from 'crypto'
import { getPool, withUserContext } from './setup'
import { seedCompany } from './fixtures'

/**
 * Covers 20261212170000_webshop_platform_api and its validation
 * (20261212170100): the three platform CHECK constraints take 'api', the
 * platform of the orders and refunds a merchant's own system sends over the
 * API (operation webshop-orders.import), still refuse a platform nobody
 * writes, and are validated. Unit tests mock Supabase and never meet the
 * constraints (the Zettle feed was refused at the database for that reason,
 * 20260909100400).
 */

async function insertApiRow(companyId: string, userId: string, platform = 'api') {
  const storeKey = `store-${randomUUID()}`
  return getPool().query(
    `INSERT INTO public.webshop_orders
       (company_id, user_id, platform, store_scope, store_label, row_type, external_id,
        platform_order_id, order_number, status, is_paid, order_date, paid_date,
        currency, total, total_tax, total_sek, exchange_rate, vat_breakdown,
        customer_country, customer_country_taxed,
        payment_method, payment_method_title, gateway_reference)
     VALUES ($1, $2, $3, $4, 'Exempelbutiken', 'order', $5,
             '1042', '1042', 'paid', true, '2026-12-01', '2026-12-01',
             'SEK', 1250.00, 250.00, 1250.00, 1, '[{"rate":25,"net":1000,"tax":250}]'::jsonb,
             'SE', true,
             'card', 'Kort', null)
     RETURNING platform`,
    [companyId, userId, platform, storeKey, `api_${storeKey}_order_1042`],
  )
}

describe('webshop platform api', () => {
  it('webshop_orders takes an api row, which a member then reads', async () => {
    const { userId, companyId } = await seedCompany()
    const inserted = await insertApiRow(companyId, userId)
    expect(inserted.rows).toEqual([{ platform: 'api' }])

    await withUserContext(userId, async (client) => {
      const read = await client.query(
        `SELECT platform, customer_country, customer_country_taxed
           FROM public.webshop_orders WHERE company_id = $1`,
        [companyId],
      )
      expect(read.rows).toEqual([{ platform: 'api', customer_country: 'SE', customer_country_taxed: true }])
    })
  })

  it('webshop_orders still refuses a platform nobody writes', async () => {
    const { userId, companyId } = await seedCompany()
    await expect(insertApiRow(companyId, userId, 'amazon')).rejects.toMatchObject({ code: '23514' })
  })

  it('webshop_store_settings takes an api store, so its payment accounts and country rules can be set', async () => {
    const { userId, companyId } = await seedCompany()
    await withUserContext(userId, async (client) => {
      const inserted = await client.query(
        `INSERT INTO public.webshop_store_settings
           (company_id, user_id, platform, store_scope, payment_method_account_map, country_account_rules)
         VALUES ($1, $2, 'api', $3,
                 '{"card":{"mode":"book","account":"1686"}}'::jsonb,
                 '[{"country":"EU","vat_rate":null,"mode":"accounts","revenue_account":"3106","vat_account":"2670"}]'::jsonb)
         RETURNING platform`,
        [companyId, userId, `store-${randomUUID()}`],
      )
      expect(inserted.rows).toEqual([{ platform: 'api' }])
    })
  })

  it('webshop_store_settings still refuses a platform nobody writes', async () => {
    const { userId, companyId } = await seedCompany()
    await expect(
      getPool().query(
        `INSERT INTO public.webshop_store_settings (company_id, user_id, platform, store_scope)
         VALUES ($1, $2, 'amazon', $3)`,
        [companyId, userId, `store-${randomUUID()}`],
      ),
    ).rejects.toMatchObject({ code: '23514' })
  })

  it('webshop_payouts takes the platform and still refuses one without payouts', async () => {
    const { userId, companyId } = await seedCompany()
    const insertPayout = (platform: string) =>
      getPool().query(
        `INSERT INTO public.webshop_payouts
           (company_id, user_id, platform, store_scope, external_id, payout_date, currency, amount, lines)
         VALUES ($1, $2, $3, $4, $5, '2026-12-02', 'SEK', 1200.00, '[{"kind":"sale","amount":1200}]'::jsonb)
         RETURNING platform`,
        [companyId, userId, platform, 'exempelbutiken', `payout-${randomUUID()}`],
      )
    expect((await insertPayout('api')).rows).toEqual([{ platform: 'api' }])
    await expect(insertPayout('woocommerce')).rejects.toMatchObject({ code: '23514' })
  })

  it('the three checks are validated: every stored row holds a listed platform', async () => {
    const { rows } = await getPool().query(
      `SELECT conname, convalidated
         FROM pg_constraint
        WHERE conname IN ('webshop_orders_platform_check',
                          'webshop_store_settings_platform_check',
                          'webshop_payouts_platform_check')
        ORDER BY conname`,
    )
    expect(rows).toEqual([
      { conname: 'webshop_orders_platform_check', convalidated: true },
      { conname: 'webshop_payouts_platform_check', convalidated: true },
      { conname: 'webshop_store_settings_platform_check', convalidated: true },
    ])
  })
})
