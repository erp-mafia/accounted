/**
 * The release flag for the K3 iXBRL document: NEXT_PUBLIC_K3_IXBRL_ENABLED,
 * default off. Off, no K3 iXBRL input is built and no K3 document is
 * offered (resolveEntryPoint refuses K3, capabilities.ts keeps K3's
 * ixbrl_preview and connected_filing off). It is switched on only after
 * the independent review of the K3 document and Bolagsverket's test of K3
 * files, and it sits on top of the connected-filing release gate
 * (NEXT_PUBLIC_BOLAGSVERKET_FILING_ENABLED), never instead of it.
 *
 * It also requires the K3 årsredovisning itself to be released
 * (NEXT_PUBLIC_K3_ARSREDOVISNING_ENABLED, arsredovisning/k3-release.ts):
 * the iXBRL document is the same årsredovisning in another format, so it
 * never exists while the K3 report is still a watermarked granskningsutkast.
 * Every K3 iXBRL gate reads these two functions, so flipping only the iXBRL
 * flag opens nothing.
 *
 * A company the K3 switch names (arsredovisning/k3-release.ts:
 * k3SwitchedOnFor) gets its K3 document built and offered as if both flags
 * were on, with its K3 report released. Direct filing of K3 reads the flags
 * alone (k3IxbrlReleased): the switch never files. What builds a K3 document
 * also asks the legal form (k3IxbrlEnabledFor): the K3 entry point is the
 * aktiebolag's, so no other form gets one, flags or switch.
 *
 * Read at call time, as a value (lib/env/public-flags), so tests and the
 * Docker image's runtime substitution both see the configured value.
 */
import { flagEnabled } from '@/lib/env/public-flags'
import {
  k3ArsredovisningEnabled,
  k3DocumentCoversForm,
  k3SwitchedOnFor,
} from '@/lib/bokslut/arsredovisning/k3-release'

/** The K3 iXBRL document is built and offered for this company: the release flags are on, or the company's K3 switch is. */
export function k3IxbrlEnabled(companyId: string | null): boolean {
  return k3IxbrlReleased() || k3SwitchedOnFor(companyId)
}

/**
 * The K3 iXBRL document for this company and legal form: switched on for the
 * company (k3IxbrlEnabled) and a form the K3 document is built for
 * (k3DocumentCoversForm). A förening's K3 report stays a granskningsutkast,
 * so it gets no K3 iXBRL document either.
 */
export function k3IxbrlEnabledFor(entityType: string, companyId: string | null): boolean {
  return k3IxbrlEnabled(companyId) && k3DocumentCoversForm(entityType)
}

/**
 * The release flags alone, the same for every company: what direct filing of
 * K3 to Bolagsverket and the documentation read. A company's own K3 switch
 * never opens it.
 */
export function k3IxbrlReleased(): boolean {
  return k3ArsredovisningEnabled(null) && flagEnabled(process.env.NEXT_PUBLIC_K3_IXBRL_ENABLED)
}
