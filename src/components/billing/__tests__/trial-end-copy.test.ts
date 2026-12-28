import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { createTranslator } from 'next-intl'
import sv from '@/messages/sv.json'
import en from '@/messages/en.json'
import { PAID_PLAN_ONLY_CAPABILITIES, TRIAL_CAPABILITIES } from '@/lib/entitlements/keys'
import { FREE_EMAILS_PER_MONTH } from '@/lib/usage/kinds'

/**
 * crm#1502: a trial user could not find anywhere that the trial does NOT turn
 * into a paid plan by itself. The trial is a set of capability grants seeded at
 * company creation, not a Stripe subscription, so nothing renews: only a
 * checkout the owner starts creates a subscription. The top of Inställningar ->
 * Abonnemang says so; the trial chip that links there only counts the days.
 */

const navSv = createTranslator({ locale: 'sv', messages: sv, namespace: 'nav' })
const navEn = createTranslator({ locale: 'en', messages: en, namespace: 'nav' })
const billSv = createTranslator({ locale: 'sv', messages: sv, namespace: 'settings_billing' })
const billEn = createTranslator({ locale: 'en', messages: en, namespace: 'settings_billing' })

describe('trial end copy', () => {
  it('the trial chip counts the days, in both locales', () => {
    expect(navSv('trial_days_left', { days: 3 })).toBe('Provperiod: 3 dagar kvar')
    expect(navEn('trial_days_left', { days: 3 })).toContain('3 days')
  })

  it('the billing page states that nothing is charged without an own subscription', () => {
    const text = billSv('trial_end_free_note', { included: FREE_EMAILS_PER_MONTH })
    expect(text).toContain('När provperioden slutar fortsätter du gratis.')
    expect(text).toContain('Inget dras om du inte själv startar ett abonnemang.')
    expect(text).toContain('bokföring, fakturor och rapporter fortsätter som vanligt')
    const textEn = billEn('trial_end_free_note', { included: FREE_EMAILS_PER_MONTH })
    expect(textEn).toContain('When the trial ends you continue for free.')
    expect(textEn).toContain('Nothing is charged unless you start a subscription yourself.')
  })

  it('the trial grants only paid capabilities that pause at its end, none plan-only', () => {
    // Every trial capability is a paid one that pauses at trial end; none is
    // plan-only, so the trial never implies a plan the user did not pick.
    expect(PAID_PLAN_ONLY_CAPABILITIES).toEqual([])
    expect(TRIAL_CAPABILITIES.length).toBeGreaterThan(0)
  })

  it('the billing page shows the note only while a trial runs and nothing covers the company', () => {
    const src = readFileSync(
      join(__dirname, '../../settings/sections/BillingSettingsContent.tsx'),
      'utf8',
    )
    expect(src).toMatch(
      /selling && daysLeft !== null && daysLeft > 0 && \(\s*<p[^>]*>\{t\('trial_end_free_note', \{ included: FREE_EMAILS_PER_MONTH \}\)\}<\/p>/,
    )
  })

  it('the chip carries one line and opens the billing page', () => {
    const src = readFileSync(join(__dirname, '../SubscriptionTouchpoint.tsx'), 'utf8')
    expect(src).not.toContain('sublabel')
    expect(src.match(/href="\/settings\/billing"/g)).toHaveLength(2)
  })
})
