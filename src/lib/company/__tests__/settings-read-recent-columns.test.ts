import { beforeEach, describe, expect, it } from 'vitest'
import { createQueuedMockSupabase } from '@/tests/helpers'
import { getCompanySettings } from '@/lib/company/settings-service'

const { supabase, enqueue, reset, calls } = createQueuedMockSupabase()
const ctx = { supabase: supabase as never, companyId: 'company-1', userId: 'user-1', log: { error: () => {} } as never }

const missing = (column: string) => ({ code: '42703', message: `column company_settings.${column} does not exist` })

function selects(): string[] {
  return calls.filter((c) => c.table === 'company_settings' && c.method === 'select').map((c) => String(c.args[0]))
}

describe('getCompanySettings while a recent column is on its way', () => {
  beforeEach(() => reset())

  it('drops only invoice_email_simple first, so the older recent columns keep their stored values', async () => {
    enqueue({ data: null, error: missing('invoice_email_simple') })
    enqueue({ data: { entity_type: 'ideell_forening', ink3_exempt_through: '2027-12-31' }, error: null })

    const outcome = await getCompanySettings(ctx)

    expect(outcome).toMatchObject({ ok: true, data: { ink3_exempt_through: '2027-12-31' } })
    const [first, second] = selects()
    expect(first).toContain('invoice_email_simple')
    expect(second).not.toContain('invoice_email_simple')
    expect(second).toContain('ink3_exempt_through')
    expect(selects()).toHaveLength(2)
  })

  it('drops ink3_exempt_through next, so the older recent columns keep their stored values', async () => {
    enqueue({ data: null, error: missing('invoice_email_simple') })
    enqueue({ data: null, error: missing('ink3_exempt_through') })
    enqueue({ data: { entity_type: 'ideell_forening', receipt_voucher_series: 'K', invoice_show_org_number: true }, error: null })

    const outcome = await getCompanySettings(ctx)

    expect(outcome).toMatchObject({ ok: true, data: { receipt_voucher_series: 'K', invoice_show_org_number: true } })
    const [, second, third] = selects()
    expect(second).toContain('ink3_exempt_through')
    expect(third).not.toContain('ink3_exempt_through')
    expect(third).toContain('invoice_show_org_number')
    expect(selects()).toHaveLength(3)
  })

  it('drops invoice_show_org_number after it, so the older recent columns keep their stored values', async () => {
    enqueue({ data: null, error: missing('invoice_email_simple') })
    enqueue({ data: null, error: missing('ink3_exempt_through') })
    enqueue({ data: null, error: missing('invoice_show_org_number') })
    enqueue({ data: { entity_type: 'aktiebolag', receipt_voucher_series: 'K' }, error: null })

    const outcome = await getCompanySettings(ctx)

    expect(outcome).toMatchObject({ ok: true, data: { receipt_voucher_series: 'K' } })
    const [, , third, fourth] = selects()
    expect(third).toContain('invoice_show_org_number')
    expect(fourth).not.toContain('invoice_show_org_number')
    expect(fourth).toContain('receipt_voucher_series')
    expect(selects()).toHaveLength(4)
  })

  it('drops receipt_voucher_series after that, so the older recent columns keep their stored values', async () => {
    enqueue({ data: null, error: missing('invoice_email_simple') })
    enqueue({ data: null, error: missing('ink3_exempt_through') })
    enqueue({ data: null, error: missing('invoice_show_org_number') })
    enqueue({ data: null, error: missing('receipt_voucher_series') })
    enqueue({ data: { entity_type: 'aktiebolag', peppol_gln: '7300009999999', invoice_show_project: true }, error: null })

    const outcome = await getCompanySettings(ctx)

    expect(outcome).toMatchObject({ ok: true, data: { peppol_gln: '7300009999999', invoice_show_project: true } })
    const [, , , fourth, fifth] = selects()
    expect(fourth).toContain('receipt_voucher_series')
    expect(fifth).not.toContain('receipt_voucher_series')
    expect(fifth).toContain('peppol_gln')
    expect(selects()).toHaveLength(5)
  })

  it('drops peppol_gln last of the single columns, so the older recent columns keep their stored values', async () => {
    enqueue({ data: null, error: missing('invoice_email_simple') })
    enqueue({ data: null, error: missing('ink3_exempt_through') })
    enqueue({ data: null, error: missing('invoice_show_org_number') })
    enqueue({ data: null, error: missing('receipt_voucher_series') })
    enqueue({ data: null, error: missing('peppol_gln') })
    enqueue({ data: { entity_type: 'aktiebolag', vat_small_business_exemption: true, invoice_layout: 'letter', invoice_show_project: true }, error: null })

    const outcome = await getCompanySettings(ctx)

    expect(outcome).toMatchObject({ ok: true, data: { vat_small_business_exemption: true, invoice_layout: 'letter', invoice_show_project: true } })
    const sixth = selects()[5]
    expect(sixth).not.toContain('peppol_gln')
    expect(sixth).toContain('invoice_show_project')
    expect(selects()).toHaveLength(6)
  })

  it('falls back to the base columns when an older recent column is missing too', async () => {
    enqueue({ data: null, error: missing('invoice_email_simple') })
    enqueue({ data: null, error: missing('ink3_exempt_through') })
    enqueue({ data: null, error: missing('invoice_show_org_number') })
    enqueue({ data: null, error: missing('receipt_voucher_series') })
    enqueue({ data: null, error: missing('peppol_gln') })
    enqueue({ data: null, error: missing('invoice_show_project') })
    enqueue({ data: { entity_type: 'aktiebolag' }, error: null })

    const outcome = await getCompanySettings(ctx)

    expect(outcome).toMatchObject({ ok: true, data: { entity_type: 'aktiebolag' } })
    expect(selects()[6]).not.toContain('invoice_show_project')
    expect(selects()).toHaveLength(7)
  })
})
