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

  it('reads the answer whether the förening files an inkomstdeklaration when its column is there', async () => {
    enqueue({ data: { entity_type: 'ideell_forening', income_return_required: false }, error: null })

    const outcome = await getCompanySettings(ctx)

    expect(outcome).toMatchObject({ ok: true, data: { income_return_required: false } })
    expect(selects()[0]).toContain('income_return_required')
    expect(selects()).toHaveLength(1)
  })

  it('drops only income_return_required first, so the older recent columns keep their stored values', async () => {
    enqueue({ data: null, error: missing('income_return_required') })
    enqueue({ data: { entity_type: 'aktiebolag', invoice_email_simple: true }, error: null })

    const outcome = await getCompanySettings(ctx)

    expect(outcome).toMatchObject({ ok: true, data: { invoice_email_simple: true } })
    const [first, second] = selects()
    expect(first).toContain('income_return_required')
    expect(second).not.toContain('income_return_required')
    expect(second).toContain('invoice_email_simple')
    expect(selects()).toHaveLength(2)
  })

  it('drops invoice_email_simple next, so the older recent columns keep their stored values', async () => {
    enqueue({ data: null, error: missing('income_return_required') })
    enqueue({ data: null, error: missing('invoice_email_simple') })
    enqueue({ data: { entity_type: 'ideell_forening', ink3_exempt_through: '2027-12-31' }, error: null })

    const outcome = await getCompanySettings(ctx)

    expect(outcome).toMatchObject({ ok: true, data: { ink3_exempt_through: '2027-12-31' } })
    const [, second, third] = selects()
    expect(second).toContain('invoice_email_simple')
    expect(third).not.toContain('invoice_email_simple')
    expect(third).toContain('ink3_exempt_through')
    expect(selects()).toHaveLength(3)
  })

  it('drops ink3_exempt_through after it, so the older recent columns keep their stored values', async () => {
    enqueue({ data: null, error: missing('income_return_required') })
    enqueue({ data: null, error: missing('invoice_email_simple') })
    enqueue({ data: null, error: missing('ink3_exempt_through') })
    enqueue({ data: { entity_type: 'ideell_forening', receipt_voucher_series: 'K', invoice_show_org_number: true }, error: null })

    const outcome = await getCompanySettings(ctx)

    expect(outcome).toMatchObject({ ok: true, data: { receipt_voucher_series: 'K', invoice_show_org_number: true } })
    const [, , third, fourth] = selects()
    expect(third).toContain('ink3_exempt_through')
    expect(fourth).not.toContain('ink3_exempt_through')
    expect(fourth).toContain('invoice_show_org_number')
    expect(selects()).toHaveLength(4)
  })

  it('drops invoice_show_org_number after that, so the older recent columns keep their stored values', async () => {
    enqueue({ data: null, error: missing('income_return_required') })
    enqueue({ data: null, error: missing('invoice_email_simple') })
    enqueue({ data: null, error: missing('ink3_exempt_through') })
    enqueue({ data: null, error: missing('invoice_show_org_number') })
    enqueue({ data: { entity_type: 'aktiebolag', receipt_voucher_series: 'K' }, error: null })

    const outcome = await getCompanySettings(ctx)

    expect(outcome).toMatchObject({ ok: true, data: { receipt_voucher_series: 'K' } })
    const [, , , fourth, fifth] = selects()
    expect(fourth).toContain('invoice_show_org_number')
    expect(fifth).not.toContain('invoice_show_org_number')
    expect(fifth).toContain('receipt_voucher_series')
    expect(selects()).toHaveLength(5)
  })

  it('drops receipt_voucher_series then, so the older recent columns keep their stored values', async () => {
    enqueue({ data: null, error: missing('income_return_required') })
    enqueue({ data: null, error: missing('invoice_email_simple') })
    enqueue({ data: null, error: missing('ink3_exempt_through') })
    enqueue({ data: null, error: missing('invoice_show_org_number') })
    enqueue({ data: null, error: missing('receipt_voucher_series') })
    enqueue({ data: { entity_type: 'aktiebolag', peppol_gln: '7300009999999', invoice_show_project: true }, error: null })

    const outcome = await getCompanySettings(ctx)

    expect(outcome).toMatchObject({ ok: true, data: { peppol_gln: '7300009999999', invoice_show_project: true } })
    const [, , , , fifth, sixth] = selects()
    expect(fifth).toContain('receipt_voucher_series')
    expect(sixth).not.toContain('receipt_voucher_series')
    expect(sixth).toContain('peppol_gln')
    expect(selects()).toHaveLength(6)
  })

  it('drops peppol_gln last of the single columns, so the older recent columns keep their stored values', async () => {
    enqueue({ data: null, error: missing('income_return_required') })
    enqueue({ data: null, error: missing('invoice_email_simple') })
    enqueue({ data: null, error: missing('ink3_exempt_through') })
    enqueue({ data: null, error: missing('invoice_show_org_number') })
    enqueue({ data: null, error: missing('receipt_voucher_series') })
    enqueue({ data: null, error: missing('peppol_gln') })
    enqueue({ data: { entity_type: 'aktiebolag', vat_small_business_exemption: true, invoice_layout: 'letter', invoice_show_project: true }, error: null })

    const outcome = await getCompanySettings(ctx)

    expect(outcome).toMatchObject({ ok: true, data: { vat_small_business_exemption: true, invoice_layout: 'letter', invoice_show_project: true } })
    const seventh = selects()[6]
    expect(seventh).not.toContain('peppol_gln')
    expect(seventh).toContain('invoice_show_project')
    expect(selects()).toHaveLength(7)
  })

  it('falls back to the base columns when an older recent column is missing too', async () => {
    enqueue({ data: null, error: missing('income_return_required') })
    enqueue({ data: null, error: missing('invoice_email_simple') })
    enqueue({ data: null, error: missing('ink3_exempt_through') })
    enqueue({ data: null, error: missing('invoice_show_org_number') })
    enqueue({ data: null, error: missing('receipt_voucher_series') })
    enqueue({ data: null, error: missing('peppol_gln') })
    enqueue({ data: null, error: missing('invoice_show_project') })
    enqueue({ data: { entity_type: 'aktiebolag' }, error: null })

    const outcome = await getCompanySettings(ctx)

    expect(outcome).toMatchObject({ ok: true, data: { entity_type: 'aktiebolag' } })
    expect(selects()[7]).not.toContain('invoice_show_project')
    expect(selects()).toHaveLength(8)
  })
})
