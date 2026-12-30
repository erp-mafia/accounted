/**
 * The Utlägg page named every company's own person "Ägare" and said their
 * claim is owed on 2893. A förening has members and owes them on 2890, and
 * an enskild firma books an egen insättning on 2018. A claim left without a
 * name was also stored as "Ägare" here and "Medlem" from Underlag, which
 * makes one member two people to pay (claims group by name).
 *
 * Pages are not rendered in this suite (vitest runs in `node`), so the
 * wiring is pinned on the source and the texts on the message files. The
 * noun per legal form is tested in lib/expenses/__tests__/payer.test.ts.
 */
import { describe, it, expect } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'
import sv from '@/messages/sv.json'
import en from '@/messages/en.json'

const page = fs.readFileSync(path.resolve(__dirname, '../../../app/(dashboard)/expenses/page.tsx'), 'utf8')

describe("the company's own person on the Utlägg page", () => {
  it('stores and shows an unnamed claim under the noun the other doors use', () => {
    expect(page).toContain('const ownerFallback = ownerFallbackName(entityType)')
    expect(page).toContain('body.claimant_name = ownerName || ownerFallback')
    expect(page).not.toContain("t('owner_fallback_name')")
  })

  it('offers a member, not an owner, where the legal form has no owners', () => {
    expect(page).toMatch(/hasOwners\(entityType\) \? 'form_claimant_owner' : 'form_claimant_member'/)
    expect(sv.expense_claims.form_claimant_member).toBe('Medlem ({account})')
    expect(en.expense_claims.form_claimant_member).toBe('Member ({account})')
  })

  it("names the account the company's own claims are booked on, whatever its legal form", () => {
    for (const messages of [sv, en]) {
      expect(messages.expense_claims.new_claim_help).toContain('{account}')
      expect(messages.expense_claims.new_claim_help).not.toContain('2893')
    }
    expect(page).not.toContain("t('new_claim_help')")
  })
})
