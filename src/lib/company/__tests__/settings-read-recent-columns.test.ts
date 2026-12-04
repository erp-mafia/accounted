import { beforeEach, describe, expect, it } from 'vitest'
import { createQueuedMockSupabase } from '@/tests/helpers'
import { getCompanySettings } from '@/lib/company/settings-service'

const { supabase, enqueue, reset, calls } = createQueuedMockSupabase()
const ctx = { supabase: supabase as never, companyId: 'company-1', userId: 'user-1', log: { error: () => {} } as never }

const missingColumn = { code: '42703', message: 'column company_settings.peppol_gln does not exist' }

function selects(): string[] {
  return calls.filter((c) => c.table === 'company_settings' && c.method === 'select').map((c) => String(c.args[0]))
}

describe('getCompanySettings while a recent column is on its way', () => {
  beforeEach(() => reset())

  it('drops only peppol_gln first, so the older recent columns keep their stored values', async () => {
    enqueue({ data: null, error: missingColumn })
    enqueue({ data: { entity_type: 'aktiebolag', vat_small_business_exemption: true, invoice_layout: 'letter', invoice_show_project: true }, error: null })

    const outcome = await getCompanySettings(ctx)

    expect(outcome).toMatchObject({ ok: true, data: { vat_small_business_exemption: true, invoice_layout: 'letter', invoice_show_project: true } })
    const [first, second] = selects()
    expect(first).toContain('peppol_gln')
    expect(second).not.toContain('peppol_gln')
    expect(second).toContain('invoice_show_project')
    expect(selects()).toHaveLength(2)
  })

  it('falls back to the base columns when an older recent column is missing too', async () => {
    enqueue({ data: null, error: missingColumn })
    enqueue({ data: null, error: { code: '42703', message: 'column company_settings.invoice_show_project does not exist' } })
    enqueue({ data: { entity_type: 'aktiebolag' }, error: null })

    const outcome = await getCompanySettings(ctx)

    expect(outcome).toMatchObject({ ok: true, data: { entity_type: 'aktiebolag' } })
    expect(selects()[2]).not.toContain('invoice_show_project')
  })
})
