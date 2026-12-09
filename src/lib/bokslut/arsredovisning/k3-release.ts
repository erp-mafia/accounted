import { flagEnabled } from '@/lib/env/public-flags'
import { companyFeatureOn } from '@/lib/company-features/rollout'
import { hasK3ArsredovisningDocument, isEntityType } from '@/lib/company/entity-type'

/**
 * Whether a K3 årsredovisning for a mindre aktiebolag may be locked, signed
 * and filed on paper. Off by default: until an accountant has reviewed the
 * document every K3 report is a
 * granskningsutkast (AR-K3-DRAFT-ONLY), watermarked, and the paper package
 * is not offered.
 *
 * On (NEXT_PUBLIC_K3_ARSREDOVISNING_ENABLED=true): the K3 document is checked
 * against the disclosure matrix and the K3 scope checks instead, and a report
 * that passes them can be locked, BankID-signed and filed on paper. Digital
 * filing of K3 is a separate gate (capabilities.ts).
 *
 * A company the K3 switch names (k3SwitchedOnFor) gets the same for itself
 * alone while the flag is off. `companyId` null asks the flag alone.
 */
export function k3ArsredovisningEnabled(companyId: string | null): boolean {
  return flagEnabled(process.env.NEXT_PUBLIC_K3_ARSREDOVISNING_ENABLED) || k3SwitchedOnFor(companyId)
}

/**
 * The company's own K3 switch (company_features key k3_arsredovisning,
 * K3_ARSREDOVISNING_COMPANY_IDS): its K3 årsredovisning and K3 iXBRL document
 * as if both release flags were on, for that company alone, before K3 opens
 * for everyone. It never opens direct filing of K3 to Bolagsverket, which
 * stays behind the release flags (ixbrl/k3-release.ts: k3IxbrlReleased).
 */
export function k3SwitchedOnFor(companyId: string | null): boolean {
  return companyFeatureOn('k3_arsredovisning', companyId)
}

/**
 * Whether the K3 document is built for the form (the profile's
 * `filings.k3Document`): the aktiebolag today. Its equity specification,
 * förvaltningsberättelse and disclosure matrix follow ABL and the mindre
 * aktiebolag. An ekonomisk förening needs its own equity posts (ÅRL 3 kap.
 * 10 b §) and a bostadsrättsförening kapitel 38 (its key ratios, the kapitel
 * 38 disclosures and a kassaflödesanalys every year), none of which the
 * document carries yet. For any other form the K3 document stays a
 * granskningsutkast whatever the release flag says: it is never locked and
 * never offered on paper. An unknown form is never covered.
 */
export function k3DocumentCoversForm(entityType: string): boolean {
  return isEntityType(entityType) && hasK3ArsredovisningDocument(entityType)
}

/** The K3 document is released for this form and company: the release flag or the company's K3 switch is on, and the document covers the form. */
export function k3ArsredovisningReleasedFor(entityType: string, companyId: string | null): boolean {
  return k3ArsredovisningEnabled(companyId) && k3DocumentCoversForm(entityType)
}
