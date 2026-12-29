import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import sv from '@/messages/sv.json'
import en from '@/messages/en.json'

/**
 * The banks' ids for outgoing payment files (Swedbank's SignerID and
 * Corporate Pay id, Nordea's Signer ID and agreement id) are edited in one
 * place: Betalningar via banken, beside the accounts payments leave from.
 * Fakturor, the sales page, no longer carries them.
 */

const SECTIONS = join(__dirname, '..', 'sections')
const read = (file: string) => readFileSync(join(SECTIONS, file), 'utf8')
const SWEDBANK = /<SwedbankFileIdsSettings\b/g
const NORDEA = /<NordeaSignerIdSettings\b/g

describe('the payment-file ids have one home', () => {
  it('render under Betalningar via banken, once each', () => {
    const page = read('BankPaymentsSettingsContent.tsx')
    expect(page.match(SWEDBANK)).toHaveLength(1)
    expect(page.match(NORDEA)).toHaveLength(1)
  })

  it('no longer render under Fakturor', () => {
    const page = read('InvoicingSettingsContent.tsx')
    expect(page).not.toMatch(SWEDBANK)
    expect(page).not.toMatch(NORDEA)
    expect(page).not.toMatch(/swedbankFileIdUpdates|nordeaSignerIdUpdates/)
  })

  it('are rendered outside the bank payments availability, so every company that saw them still does', () => {
    const page = read('BankPaymentsSettingsContent.tsx')
    // The form is the last thing in the page body, after the availability branch closes.
    const form = page.indexOf('<PaymentFileIdsForm')
    const availabilityEnd = page.lastIndexOf('</SettingsGroup>\n        </>\n      )}')
    expect(form).toBeGreaterThan(availabilityEnd)
    expect(availabilityEnd).toBeGreaterThan(0)
  })

  it('are found by the settings search under Betalningar via banken, in both languages', () => {
    expect(sv.settings_nav.keywords_bank_payments).toContain('SignerID')
    expect(en.settings_nav.keywords_bank_payments).toContain('SignerID')
    for (const messages of [sv, en]) {
      expect(messages.settings_nav.keywords_bank_payments).toContain('ISO 1.0, B001')
    }
    expect(sv.settings_nav.keywords_invoicing).not.toContain('SignerID')
    expect(en.settings_nav.keywords_invoicing).not.toContain('SignerID')
    const navItems = readFileSync(join(__dirname, '..', 'useSettingsNavItems.ts'), 'utf8')
    expect(navItems).toContain("searchLink('bank_payments', '/settings/bank-payments', 'tools')")
  })
})
