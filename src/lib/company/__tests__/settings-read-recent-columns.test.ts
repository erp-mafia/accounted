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

  it('reads the newest answers when their columns are there', async () => {
    enqueue({ data: { entity_type: 'enskild_firma', income_return_required: null, vat_byraanstand: true, vat_vmb_forenklad: true }, error: null })

    const outcome = await getCompanySettings(ctx)

    expect(outcome).toMatchObject({ ok: true, data: { vat_byraanstand: true, vat_vmb_forenklad: true } })
    expect(selects()[0]).toContain('swedbank_iso1_agreement_id')
    expect(selects()[0]).toContain('invoice_email_show_logo')
    expect(selects()[0]).toContain('vat_vmb_forenklad')
    expect(selects()[0]).toContain('vat_byraanstand')
    expect(selects()[0]).toContain('income_return_required')
    expect(selects()).toHaveLength(1)
  })

  it('drops swedbank_iso1_agreement_id first, so the older recent columns keep their stored values', async () => {
    enqueue({ data: null, error: missing('swedbank_iso1_agreement_id') })
    enqueue({ data: { entity_type: 'aktiebolag', invoice_email_show_logo: false }, error: null })

    const outcome = await getCompanySettings(ctx)

    expect(outcome).toMatchObject({ ok: true, data: { invoice_email_show_logo: false } })
    expect(selects()[0]).toContain('swedbank_iso1_agreement_id')
    expect(selects()[1]).not.toContain('swedbank_iso1_agreement_id')
    expect(selects()[1]).toContain('invoice_email_show_logo')
    expect(selects()).toHaveLength(2)
  })

  it('drops invoice_email_show_logo next, so the older recent columns keep their stored values', async () => {
    enqueue({ data: null, error: missing('swedbank_iso1_agreement_id') })
    enqueue({ data: null, error: missing('invoice_email_show_logo') })
    enqueue({ data: { entity_type: 'aktiebolag', vat_vmb_forenklad: true }, error: null })

    const outcome = await getCompanySettings(ctx)

    expect(outcome).toMatchObject({ ok: true, data: { vat_vmb_forenklad: true } })
    expect(selects()[1]).toContain('invoice_email_show_logo')
    expect(selects()[2]).not.toContain('invoice_email_show_logo')
    expect(selects()[2]).toContain('vat_vmb_forenklad')
    expect(selects()).toHaveLength(3)
  })

  it('drops vat_vmb_forenklad next, so the older recent columns keep their stored values', async () => {
    enqueue({ data: null, error: missing('swedbank_iso1_agreement_id') })
    enqueue({ data: null, error: missing('invoice_email_show_logo') })
    enqueue({ data: null, error: missing('vat_vmb_forenklad') })
    enqueue({ data: { entity_type: 'enskild_firma', vat_byraanstand: true }, error: null })

    const outcome = await getCompanySettings(ctx)

    expect(outcome).toMatchObject({ ok: true, data: { vat_byraanstand: true } })
    expect(selects()[2]).toContain('vat_vmb_forenklad')
    expect(selects()[3]).not.toContain('vat_vmb_forenklad')
    expect(selects()[3]).toContain('vat_byraanstand')
    expect(selects()).toHaveLength(4)
  })

  it('drops vat_byraanstand next, so the older recent columns keep their stored values', async () => {
    enqueue({ data: null, error: missing('swedbank_iso1_agreement_id') })
    enqueue({ data: null, error: missing('invoice_email_show_logo') })
    enqueue({ data: null, error: missing('vat_vmb_forenklad') })
    enqueue({ data: null, error: missing('vat_byraanstand') })
    enqueue({ data: { entity_type: 'ideell_forening', income_return_required: false }, error: null })

    const outcome = await getCompanySettings(ctx)

    expect(outcome).toMatchObject({ ok: true, data: { income_return_required: false } })
    expect(selects()[3]).toContain('vat_byraanstand')
    expect(selects()[4]).not.toContain('vat_byraanstand')
    expect(selects()[4]).toContain('income_return_required')
    expect(selects()).toHaveLength(5)
  })

  it('drops income_return_required next, so the older recent columns keep their stored values', async () => {
    enqueue({ data: null, error: missing('swedbank_iso1_agreement_id') })
    enqueue({ data: null, error: missing('invoice_email_show_logo') })
    enqueue({ data: null, error: missing('vat_vmb_forenklad') })
    enqueue({ data: null, error: missing('vat_byraanstand') })
    enqueue({ data: null, error: missing('income_return_required') })
    enqueue({ data: { entity_type: 'aktiebolag', invoice_email_simple: true }, error: null })

    const outcome = await getCompanySettings(ctx)

    expect(outcome).toMatchObject({ ok: true, data: { invoice_email_simple: true } })
    expect(selects()[4]).toContain('income_return_required')
    expect(selects()[5]).not.toContain('income_return_required')
    expect(selects()[5]).toContain('invoice_email_simple')
    expect(selects()).toHaveLength(6)
  })

  it('drops invoice_email_simple next, so the older recent columns keep their stored values', async () => {
    enqueue({ data: null, error: missing('swedbank_iso1_agreement_id') })
    enqueue({ data: null, error: missing('invoice_email_show_logo') })
    enqueue({ data: null, error: missing('vat_vmb_forenklad') })
    enqueue({ data: null, error: missing('vat_byraanstand') })
    enqueue({ data: null, error: missing('income_return_required') })
    enqueue({ data: null, error: missing('invoice_email_simple') })
    enqueue({ data: { entity_type: 'ideell_forening', ink3_exempt_through: '2027-12-31' }, error: null })

    const outcome = await getCompanySettings(ctx)

    expect(outcome).toMatchObject({ ok: true, data: { ink3_exempt_through: '2027-12-31' } })
    expect(selects()[5]).toContain('invoice_email_simple')
    expect(selects()[6]).not.toContain('invoice_email_simple')
    expect(selects()[6]).toContain('ink3_exempt_through')
    expect(selects()).toHaveLength(7)
  })

  it('drops ink3_exempt_through next, so the older recent columns keep their stored values', async () => {
    enqueue({ data: null, error: missing('swedbank_iso1_agreement_id') })
    enqueue({ data: null, error: missing('invoice_email_show_logo') })
    enqueue({ data: null, error: missing('vat_vmb_forenklad') })
    enqueue({ data: null, error: missing('vat_byraanstand') })
    enqueue({ data: null, error: missing('income_return_required') })
    enqueue({ data: null, error: missing('invoice_email_simple') })
    enqueue({ data: null, error: missing('ink3_exempt_through') })
    enqueue({ data: { entity_type: 'ideell_forening', receipt_voucher_series: 'K', invoice_show_org_number: true }, error: null })

    const outcome = await getCompanySettings(ctx)

    expect(outcome).toMatchObject({ ok: true, data: { receipt_voucher_series: 'K', invoice_show_org_number: true } })
    expect(selects()[6]).toContain('ink3_exempt_through')
    expect(selects()[7]).not.toContain('ink3_exempt_through')
    expect(selects()[7]).toContain('invoice_show_org_number')
    expect(selects()).toHaveLength(8)
  })

  it('drops invoice_show_org_number next, so the older recent columns keep their stored values', async () => {
    enqueue({ data: null, error: missing('swedbank_iso1_agreement_id') })
    enqueue({ data: null, error: missing('invoice_email_show_logo') })
    enqueue({ data: null, error: missing('vat_vmb_forenklad') })
    enqueue({ data: null, error: missing('vat_byraanstand') })
    enqueue({ data: null, error: missing('income_return_required') })
    enqueue({ data: null, error: missing('invoice_email_simple') })
    enqueue({ data: null, error: missing('ink3_exempt_through') })
    enqueue({ data: null, error: missing('invoice_show_org_number') })
    enqueue({ data: { entity_type: 'aktiebolag', receipt_voucher_series: 'K' }, error: null })

    const outcome = await getCompanySettings(ctx)

    expect(outcome).toMatchObject({ ok: true, data: { receipt_voucher_series: 'K' } })
    expect(selects()[7]).toContain('invoice_show_org_number')
    expect(selects()[8]).not.toContain('invoice_show_org_number')
    expect(selects()[8]).toContain('receipt_voucher_series')
    expect(selects()).toHaveLength(9)
  })

  it('drops receipt_voucher_series next, so the older recent columns keep their stored values', async () => {
    enqueue({ data: null, error: missing('swedbank_iso1_agreement_id') })
    enqueue({ data: null, error: missing('invoice_email_show_logo') })
    enqueue({ data: null, error: missing('vat_vmb_forenklad') })
    enqueue({ data: null, error: missing('vat_byraanstand') })
    enqueue({ data: null, error: missing('income_return_required') })
    enqueue({ data: null, error: missing('invoice_email_simple') })
    enqueue({ data: null, error: missing('ink3_exempt_through') })
    enqueue({ data: null, error: missing('invoice_show_org_number') })
    enqueue({ data: null, error: missing('receipt_voucher_series') })
    enqueue({ data: { entity_type: 'aktiebolag', peppol_gln: '7300009999999', invoice_show_project: true }, error: null })

    const outcome = await getCompanySettings(ctx)

    expect(outcome).toMatchObject({ ok: true, data: { peppol_gln: '7300009999999', invoice_show_project: true } })
    expect(selects()[8]).toContain('receipt_voucher_series')
    expect(selects()[9]).not.toContain('receipt_voucher_series')
    expect(selects()[9]).toContain('peppol_gln')
    expect(selects()).toHaveLength(10)
  })

  it('drops peppol_gln next, so the older recent columns keep their stored values', async () => {
    enqueue({ data: null, error: missing('swedbank_iso1_agreement_id') })
    enqueue({ data: null, error: missing('invoice_email_show_logo') })
    enqueue({ data: null, error: missing('vat_vmb_forenklad') })
    enqueue({ data: null, error: missing('vat_byraanstand') })
    enqueue({ data: null, error: missing('income_return_required') })
    enqueue({ data: null, error: missing('invoice_email_simple') })
    enqueue({ data: null, error: missing('ink3_exempt_through') })
    enqueue({ data: null, error: missing('invoice_show_org_number') })
    enqueue({ data: null, error: missing('receipt_voucher_series') })
    enqueue({ data: null, error: missing('peppol_gln') })
    enqueue({ data: { entity_type: 'aktiebolag', vat_small_business_exemption: true, invoice_layout: 'letter', invoice_show_project: true }, error: null })

    const outcome = await getCompanySettings(ctx)

    expect(outcome).toMatchObject({ ok: true, data: { vat_small_business_exemption: true, invoice_layout: 'letter', invoice_show_project: true } })
    expect(selects()[9]).toContain('peppol_gln')
    expect(selects()[10]).not.toContain('peppol_gln')
    expect(selects()[10]).toContain('invoice_show_project')
    expect(selects()).toHaveLength(11)
  })

  it('falls back to the base columns when an older recent column is missing too', async () => {
    enqueue({ data: null, error: missing('swedbank_iso1_agreement_id') })
    enqueue({ data: null, error: missing('invoice_email_show_logo') })
    enqueue({ data: null, error: missing('vat_vmb_forenklad') })
    enqueue({ data: null, error: missing('vat_byraanstand') })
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
    expect(selects()[11]).not.toContain('invoice_show_project')
    expect(selects()).toHaveLength(12)
  })
})
