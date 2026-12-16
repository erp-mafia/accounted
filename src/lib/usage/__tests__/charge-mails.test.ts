import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'
import { createTableMockSupabase } from '@/tests/helpers'

const mail = vi.hoisted(() => ({ isConfigured: vi.fn(), sendEmail: vi.fn() }))
vi.mock('@/lib/email/service', () => ({ getEmailService: vi.fn().mockResolvedValue(mail) }))
vi.mock('@/lib/email/brand-sender', () => ({
  getSenderForCompany: vi.fn().mockResolvedValue({ brand: null, fromName: null, fromAddress: null, replyTo: null }),
  getBaseUrlForBrand: () => 'https://app.example.se',
}))

import { sendUsageChargeReceipt, usageChargeMailParts, usageTermsSentence } from '../charge-mails'

const COMPANY = 'c0000000-0000-4000-8000-000000000001'
const NB = ' '
const base = { companyName: 'Bygg AB', baseUrl: 'https://app.example.se', companyId: COMPANY, kind: 'signing', included: 3, unitPriceOre: 1000 } as const

beforeEach(() => {
  vi.clearAllMocks()
  mail.isConfigured.mockReturnValue(true)
  mail.sendEmail.mockResolvedValue({ success: true, messageId: 'm-1' })
})

describe('usageTermsSentence', () => {
  const text = (...args: Parameters<typeof usageTermsSentence>) => usageTermsSentence(...args).replaceAll(NB, ' ')

  it('says what is included, what it costs after that, and how it is billed', () => {
    expect(text({ kind: 'signing', included: 3, unitPriceOre: 1000 })).toMatch(/^3 signeringar ingår\. Därefter kostar de 10(,00)? kr st exkl\. moms och faktureras månadsvis i efterskott\.$/)
    expect(text({ kind: 'bank_payment', included: 10, unitPriceOre: 200 })).toMatch(/^10 bankbetalningar ingår i månaden\. Därefter kostar de 2(,00)? kr st/)
    expect(text({ kind: 'kivra_send', included: 0, unitPriceOre: 300 })).toMatch(/^Det kostar 3(,00)? kr st exkl\. moms/)
    expect(text({ kind: 'peppol_addon', included: 0, unitPriceOre: 4900 })).toMatch(/^Det kostar 49(,00)? kr i månaden exkl\. moms/)
  })
})

describe('usageChargeMailParts', () => {
  it('is a receipt with the price, how to turn it off, the terms and a link that opens the right company', () => {
    const parts = usageChargeMailParts({ ...base, mail: 'on', who: 'Du' })
    expect(parts.title).toBe('Du slog på fler signeringar i Bygg AB')
    expect(parts.paragraphs[1]).toBe('Stäng av när ni vill under Inställningar, Abonnemang, Användning.')
    expect(parts.button.url).toBe(`https://app.example.se/oppna/${COMPANY}?next=${encodeURIComponent('/settings/billing?tab=usage')}`)
    expect(parts.footer).toBe('Villkor: https://app.example.se/terms')
  })

  it('never says that the Peppol add-on is turned off there', () => {
    expect(usageChargeMailParts({ ...base, kind: 'peppol_addon', included: 0, unitPriceOre: 4900, mail: 'on', who: 'Du' }).paragraphs[1]).toBe('Kontakta supporten om ni vill avsluta.')
  })

  it('asks with the price and what the person wrote', () => {
    const parts = usageChargeMailParts({ ...base, mail: 'ask', who: 'Anna Berg', message: 'Vi har fem avtal till' })
    expect(parts.title).toBe('Anna Berg vill slå på fler signeringar i Bygg AB')
    expect(parts.paragraphs[0]).toBe('”Vi har fem avtal till”')
    expect(parts.button.label).toBe('Slå på')
  })

  it('says what is still to be billed when it is turned off', () => {
    const parts = usageChargeMailParts({ ...base, mail: 'off', who: 'Anna Berg' })
    expect(parts.title).toBe('Anna Berg stängde av fler signeringar i Bygg AB')
    expect(parts.paragraphs).toEqual(['Det som redan är använt utöver det som ingår kommer på nästa faktura.'])
  })
})

describe('sendUsageChargeReceipt', () => {
  const log = () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }) as never
  const tables = {
    companies: { data: { name: 'Bygg AB', team_id: 'team-1' } },
    company_members: { data: [{ user_id: 'u-1', role: 'admin' }, { user_id: 'u-2', role: 'owner' }] },
    profiles: [
      { data: [{ id: 'u-1', email: 'anna@bygg.se', deleted_at: null }, { id: 'u-2', email: 'agare@bygg.se', deleted_at: null }] },
      { data: { full_name: 'Anna Berg' } },
    ],
  }
  const actor = () => ({ companyId: COMPANY, userId: 'u-1', email: 'anna@bygg.se', log: log() })
  const charge = { kind: 'signing', included: 3, unitPriceOre: 1000 } as const

  it('goes to the person who pressed and the others who decide, each once, in their own words', async () => {
    const db = createTableMockSupabase(tables)
    await sendUsageChargeReceipt(db.supabase as unknown as SupabaseClient, actor(), 'on', charge, { kind: 'subscription' })
    const sent = mail.sendEmail.mock.calls.map(([m]) => [(m as { to: string }).to, (m as { subject: string }).subject])
    expect(sent).toHaveLength(2)
    expect(Object.fromEntries(sent)).toEqual({
      'anna@bygg.se': 'Du slog på fler signeringar i Bygg AB',
      'agare@bygg.se': 'Anna Berg slog på fler signeringar i Bygg AB',
    })
  })

  it('goes to the byrå and not to its client where the byrå pays', async () => {
    const db = createTableMockSupabase({ ...tables, team_members: { data: [{ user_id: 'u-1' }] } })
    await sendUsageChargeReceipt(db.supabase as unknown as SupabaseClient, actor(), 'on', charge, { kind: 'byra', teamName: 'Byrån AB' })
    expect(mail.sendEmail.mock.calls.map(([m]) => (m as { to: string }).to)).toEqual(['anna@bygg.se'])
  })

  it('never fails what it tells about', async () => {
    mail.sendEmail.mockRejectedValue(new Error('provider down'))
    const db = createTableMockSupabase(tables)
    await expect(sendUsageChargeReceipt(db.supabase as unknown as SupabaseClient, actor(), 'off', charge, null)).resolves.toBeUndefined()
  })
})
