import { beforeEach, describe, expect, it } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'
import { createQueuedMockSupabase } from '@/tests/helpers'
import { setCompanyPeppolGln } from '@/lib/invoices/peppol-gln'

const { supabase, enqueue, reset, findCall } = createQueuedMockSupabase()
const service = supabase as unknown as SupabaseClient

const soleTrader = { org_number: '800101-1231', entity_type: 'enskild_firma' }

describe('setCompanyPeppolGln (support sets a sole trader\'s GLN)', () => {
  beforeEach(() => reset())

  it('stores a GLN with a valid check digit, spaces and hyphens dropped', async () => {
    enqueue({ data: soleTrader, error: null })
    enqueue({ data: [{ company_id: 'company-1' }], error: null })

    await expect(setCompanyPeppolGln(service, 'company-1', ' 730001-000000 1 ')).resolves.toEqual({ ok: true, gln: '7300010000001' })
    expect(findCall('company_settings', 'update')?.[0]).toEqual({ peppol_gln: '7300010000001' })
  })

  it('refuses a wrong check digit before reading anything', async () => {
    await expect(setCompanyPeppolGln(service, 'company-1', '7300010000002')).resolves.toEqual({ ok: false, reason: 'invalid' })
    expect(findCall('company_settings', 'update')).toBeUndefined()
  })

  it('refuses a company that sends as its organisationsnummer', async () => {
    enqueue({ data: { org_number: '559538-6219', entity_type: 'aktiebolag' }, error: null })

    await expect(setCompanyPeppolGln(service, 'company-1', '7300010000001')).resolves.toEqual({ ok: false, reason: 'not_sole_trader' })
    expect(findCall('company_settings', 'update')).toBeUndefined()
  })

  it('refuses a GLN another company holds', async () => {
    enqueue({ data: soleTrader, error: null })
    enqueue({ data: null, error: { code: '23505', message: 'duplicate key value violates unique constraint "company_settings_peppol_gln_unique"' } })

    await expect(setCompanyPeppolGln(service, 'company-1', '7300010000001')).resolves.toEqual({ ok: false, reason: 'taken' })
  })

  it('clears it with null, and says when the company has no settings row', async () => {
    enqueue({ data: soleTrader, error: null })
    enqueue({ data: [{ company_id: 'company-1' }], error: null })
    await expect(setCompanyPeppolGln(service, 'company-1', null)).resolves.toEqual({ ok: true, gln: null })
    expect(findCall('company_settings', 'update')?.[0]).toEqual({ peppol_gln: null })

    reset()
    enqueue({ data: null, error: null })
    await expect(setCompanyPeppolGln(service, 'company-2', '7300010000001')).resolves.toEqual({ ok: false, reason: 'not_found' })
  })
})
