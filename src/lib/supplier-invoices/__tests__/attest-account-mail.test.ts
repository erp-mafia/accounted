import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'
import { createRowsMockSupabase } from '@/tests/helpers'

const sendAttestAccountMail = vi.fn()
vi.mock('@/lib/email/send-attest-batch', () => ({ sendAttestAccountMail: (...args: unknown[]) => sendAttestAccountMail(...args) }))
vi.mock('@/lib/email/brand-sender', () => ({ getBaseUrlForCompany: async () => 'https://app.example' }))

import { runAttestAccountMails } from '../attest-account-mail'

/** Who hears that the account changed after their yes, and that they hear it once. */

const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn(), child: vi.fn() } as never
const AT = '2026-12-01T09:00:00Z'
/** The policy row, with the embedded substitutes' date filters as the rows mock reads them. */
const policy = (enabled: boolean) => ({
  company_id: 'c1', enabled, threshold_amount: null, mode: 'any', attesters: ['anna', 'bo'], preparer_may_attest: false,
  'company_attest_substitutes.starts_on': '2000-01-01', 'company_attest_substitutes.ends_on': '2099-01-01',
})

function world(over: Record<string, Record<string, unknown>[]> = {}) {
  const invoice = {
    id: 'si-1',
    company_id: 'c1',
    status: 'approved',
    supplier_invoice_number: 'F-1',
    arrival_number: 1,
    total: 1250,
    currency: 'SEK',
    supplier: { name: 'Kontorsvaror AB' },
    registration_journal_entry_id: null,
    items: [{ id: 'item-1', account_number: '5070', line_total: 1000, accrual_balance_account: null }],
    entry: null,
  }
  return {
    company_attest_policies: [policy(true)],
    companies: [{ id: 'c1', name: 'Bygg AB', team_id: null }],
    company_members: ['anna', 'bo', 'cilla'].map((user_id) => ({ company_id: 'c1', user_id, role: 'member' })),
    profiles: ['anna', 'bo', 'cilla'].map((id) => ({ id, email: `${id}@example.se`, full_name: id })),
    notification_settings: [],
    supplier_invoices: [invoice],
    supplier_invoice_attestations: [
      { id: 'a-1', company_id: 'c1', supplier_invoice_id: 'si-1', user_id: 'anna', decision: 'approved', decided_at: AT, accounts: ['5410'], invoice, 'invoice.status': 'approved', 'companies.archived_at': null },
    ],
    supplier_invoice_attest_mail_state: [{ supplier_invoice_id: 'si-1', company_id: 'c1', asked_at: AT, accounts_told: null }],
    audit_log: [{ company_id: 'c1', table_name: 'supplier_invoice_items', record_id: 'item-1', actor_id: 'cilla', created_at: '2026-12-02T09:00:00Z' }],
    ...over,
  }
}

function run(tables: ReturnType<typeof world>, mayStart?: () => boolean) {
  const writes: { table: string; method: string; row: unknown }[] = []
  const { supabase } = createRowsMockSupabase(tables, writes, { answerWrite: () => ({ data: [{ supplier_invoice_id: 'si-1' }], error: null }) })
  return runAttestAccountMails(supabase as unknown as SupabaseClient, log, mayStart).then((result) => ({ result, writes }))
}

describe('runAttestAccountMails', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    sendAttestAccountMail.mockResolvedValue({ outcome: 'sent' })
  })

  it('tells the attester what the account was and is, and marks it told', async () => {
    const { result, writes } = await run(world())
    expect(result).toMatchObject({ mails_sent: 1, failed_companies: 0 })
    expect(sendAttestAccountMail).toHaveBeenCalledTimes(1)
    expect(sendAttestAccountMail.mock.calls[0][0]).toMatchObject({
      email: 'anna@example.se',
      data: {
        companyName: 'Bygg AB',
        url: 'https://app.example/supplier-invoices/si-1',
        invoices: [{ supplierName: 'Kontorsvaror AB', from: ['5410'], to: ['5070'] }],
      },
    })
    expect(writes).toEqual([{ table: 'supplier_invoice_attest_mail_state', method: 'update', row: { accounts_told: ['5070'] } }])
  })

  it('says nothing when the account is the same, when it was told already, or when the attest step is off', async () => {
    const same = world()
    ;(same.supplier_invoice_attestations[0] as Record<string, unknown>).accounts = ['5070']
    const told = world({ supplier_invoice_attest_mail_state: [{ supplier_invoice_id: 'si-1', company_id: 'c1', asked_at: AT, accounts_told: ['5070'] }] })
    const off = world({ company_attest_policies: [policy(false)] })
    for (const tables of [same, told, off]) expect((await run(tables)).writes).toEqual([])
    expect(sendAttestAccountMail).not.toHaveBeenCalled()
  })

  it('does not tell whoever made the change, who turned the mails off, or who has left', async () => {
    const byAnna = world({ audit_log: [{ company_id: 'c1', table_name: 'supplier_invoice_items', record_id: 'item-1', actor_id: 'anna', created_at: '2026-12-02T09:00:00Z' }] })
    const off = world({ notification_settings: [{ user_id: 'anna', attest_request_email_enabled: false }] })
    const left = world({ company_members: [{ company_id: 'c1', user_id: 'bo', role: 'member' }] })
    for (const tables of [byAnna, off, left]) expect((await run(tables)).result.mails_sent).toBe(0)
    expect(sendAttestAccountMail).not.toHaveBeenCalled()
  })

  it('gives the telling back only when the mail was refused', async () => {
    sendAttestAccountMail.mockResolvedValue({ outcome: 'refused' })
    expect((await run(world())).writes.map((w) => w.row)).toEqual([{ accounts_told: ['5070'] }, { accounts_told: null }])
    sendAttestAccountMail.mockResolvedValue({ outcome: 'unknown' })
    expect((await run(world())).writes).toHaveLength(1)
  })

  it('leaves a company for the next run when the time is out', async () => {
    expect((await run(world(), () => false)).result).toMatchObject({ mails_sent: 0, companies_deferred: 1 })
  })
})
