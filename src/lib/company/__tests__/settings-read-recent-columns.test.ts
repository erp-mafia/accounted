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

  it('drops only invoice_show_org_number first, so the older recent columns keep their stored values', async () => {
    enqueue({ data: null, error: missing('invoice_show_org_number') })
    enqueue({ data: { entity_type: 'aktiebolag', receipt_voucher_series: 'K' }, error: null })

    const outcome = await getCompanySettings(ctx)

    expect(outcome).toMatchObject({ ok: true, data: { receipt_voucher_series: 'K' } })
    const [first, second] = selects()
    expect(first).toContain('invoice_show_org_number')
    expect(second).not.toContain('invoice_show_org_number')
    expect(second).toContain('receipt_voucher_series')
    expect(selects()).toHaveLength(2)
  })

  it('drops receipt_voucher_series next, so the older recent columns keep their stored values', async () => {
    enqueue({ data: null, error: missing('invoice_show_org_number') })
    enqueue({ data: null, error: missing('receipt_voucher_series') })
    enqueue({ data: { entity_type: 'aktiebolag', peppol_gln: '7300009999999', invoice_show_project: true }, error: null })

    const outcome = await getCompanySettings(ctx)

    expect(outcome).toMatchObject({ ok: true, data: { peppol_gln: '7300009999999', invoice_show_project: true } })
    const [, second, third] = selects()
    expect(second).toContain('receipt_voucher_series')
    expect(third).not.toContain('receipt_voucher_series')
    expect(third).toContain('peppol_gln')
    expect(selects()).toHaveLength(3)
  })

  it('drops peppol_gln after it, so the older recent columns keep their stored values', async () => {
    enqueue({ data: null, error: missing('invoice_show_org_number') })
    enqueue({ data: null, error: missing('receipt_voucher_series') })
    enqueue({ data: null, error: missing('peppol_gln') })
    enqueue({ data: { entity_type: 'aktiebolag', vat_small_business_exemption: true, invoice_layout: 'letter', invoice_show_project: true }, error: null })

    const outcome = await getCompanySettings(ctx)

    expect(outcome).toMatchObject({ ok: true, data: { vat_small_business_exemption: true, invoice_layout: 'letter', invoice_show_project: true } })
    const fourth = selects()[3]
    expect(fourth).not.toContain('peppol_gln')
    expect(fourth).toContain('invoice_show_project')
    expect(selects()).toHaveLength(4)
  })

  it('falls back to the base columns when an older recent column is missing too', async () => {
    enqueue({ data: null, error: missing('invoice_show_org_number') })
    enqueue({ data: null, error: missing('receipt_voucher_series') })
    enqueue({ data: null, error: missing('peppol_gln') })
    enqueue({ data: null, error: missing('invoice_show_project') })
    enqueue({ data: { entity_type: 'aktiebolag' }, error: null })

    const outcome = await getCompanySettings(ctx)

    expect(outcome).toMatchObject({ ok: true, data: { entity_type: 'aktiebolag' } })
    expect(selects()[4]).not.toContain('invoice_show_project')
    expect(selects()).toHaveLength(5)
  })
})
