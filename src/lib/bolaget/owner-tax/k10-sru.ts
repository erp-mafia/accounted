/**
 * The K10 SRU file of one delägare and inkomstår: INFO.SRU and
 * BLANKETTER.SRU with one K10 blankettblock (k10-blankett.ts) under the
 * owner's personnummer, per Skatteverket's "Teknisk information om
 * filöverföring" and the field-name table of the edition. The envelope
 * (line endings, sanitising, blankett type, INFO.SRU) is the shared one in
 * lib/reports/sru/envelope.ts; amounts are hela kronor (sruAmount).
 *
 * Two ways to file it. The owner imports blanketter.sru in the e-tjänst
 * Inkomstdeklaration 1 (Skatteverket, "Lämna en bilaga till deklarationen":
 * "Om du ska lämna någon av bilagorna K4, K5, K6, K7, K10, NE, NEA, N8 eller
 * N3A, kan du importera uppgifterna till e-tjänsten som du deklarerar i,
 * direkt från en fil"; the import replaces the K10 Skatteverket prepared: "När
 * du importerar uppgifter från en fil ersätts alla uppgifter i bilagan som
 * Skatteverket har skapat åt dig"), completes what the books do not hold and
 * signs; or
 * both files go through Filöverföring, open for 2026P4 from 2027-01-07
 * (Nyheter från beskattningsperiod 2026P4), where "Filöverförda bilagor
 * räknas som inlämnade även om deklarationen inte skrivits under".
 *
 * An owner or administrator only: the file carries the full personnummer,
 * read and decrypted here. INFO.SRU names the owner as uppgiftslämnare.
 */
import { requireCompanyAdmin } from '@/lib/operations/access'
import type { OperationContext, OperationOutcome } from '@/lib/operations/types'
import { swedishNumberKind, toRedovisare12 } from '@/lib/invariants/org-number'
import { buildInfoSru, sruFile, sruText } from '@/lib/reports/sru/envelope'
import { sruSubmitterAddressGap } from '@/lib/reports/sru/submitter-address'
import { sruAmount, sruDate, sruTime } from '@/lib/reports/sru/format'
import { buildSruZip } from '@/lib/reports/filing-report-service'
import { companyIdentity } from '../capital/ku31'
import { loadFullPersonnummer, loadRegisterParties } from '../people'
import type { K10Blankett } from './k10-blankett'
import { k10NotApplicableReason, k10OwnerPdfBlockedReason, k10PdfBlockedReason, loadK10Year } from './k10'

/** The company's organisationsnummer on the blankett (fältkod 4530). */
const COMPANY_FIELD = '4530'

export interface K10SruInput {
  blankett: K10Blankett
  /** The owner's personnummer, 12 digits (PersOrgNr). */
  identity12: string
  name: string
  address: { line1: string | null; postal_code: string | null; city: string | null } | null
  /** The company's organisationsnummer, 12 digits with 16 (4530). */
  company12: string
  now: Date
}

/**
 * INFO.SRU and BLANKETTER.SRU for one K10. INFO.SRU needs the uppgiftslämnare's
 * postnummer and postort (submitter-address.ts) and is left out without them,
 * as for the NE: the e-tjänst import reads BLANKETTER.SRU alone.
 */
export function buildK10Sru(input: K10SruInput): { infoSru: string | null; blanketterSru: string } {
  const lines = [
    `#BLANKETT ${input.blankett.blankett}`,
    `#IDENTITET ${input.identity12} ${sruDate(input.now)} ${sruTime(input.now)}`,
    `#NAMN ${sruText(input.name)}`,
    `#UPPGIFT ${COMPANY_FIELD} ${input.company12}`,
    ...input.blankett.fields.map((f) => `#UPPGIFT ${f.code} ${sruAmount(f.value)}`),
    '#BLANKETTSLUT',
    '#FIL_SLUT',
  ]
  const postalCode = input.address?.postal_code ?? null
  const city = input.address?.city ?? null
  return {
    infoSru: sruSubmitterAddressGap({ postalCode, city })
      ? null
      : buildInfoSru({ identity12: input.identity12, name: input.name, addressLine1: input.address?.line1 ?? null, postalCode, city }, input.now),
    blanketterSru: sruFile(lines),
  }
}

export interface K10SruFile {
  filename: string
  zip: Uint8Array
}

function notReady(messageSv: string): Extract<OperationOutcome<never>, { ok: false }> {
  return { ok: false, code: 'K10_SRU_NOT_READY', messageSv }
}

/** The K10 SRU files of one owner, zipped. */
export async function generateK10SruFile(ctx: OperationContext, year: number, partyId: string): Promise<OperationOutcome<K10SruFile>> {
  const forbidden = await requireCompanyAdmin(ctx, 'Bara ägare och administratörer kan hämta K10-filen: den innehåller personnummer.')
  if (forbidden) return forbidden
  const view = await loadK10Year(ctx, year)
  if (!view.supported) return { ok: false, code: 'K10_YEAR_UNSUPPORTED', ...(view.unsupported_reason_sv ? { messageSv: view.unsupported_reason_sv } : {}) }
  const notApplicable = k10NotApplicableReason(view)
  if (notApplicable) return { ok: false, code: 'K10_NOT_APPLICABLE', messageSv: notApplicable }
  const blocked = k10PdfBlockedReason(view)
  if (blocked) return { ok: false, code: 'K10_DIVIDENDS_UNLINKED', messageSv: blocked }
  const owner = view.owners.find((o) => o.party_id === partyId)
  if (!owner) return { ok: false, code: 'K10_OWNER_NOT_FOUND' }
  const ownerBlocked = k10OwnerPdfBlockedReason(owner)
  if (ownerBlocked || !owner.result) {
    return { ok: false, code: owner.qualified.value === null ? 'K10_QUALIFIED_UNANSWERED' : 'K10_NOT_QUALIFIED', ...(ownerBlocked ? { messageSv: ownerBlocked } : {}) }
  }
  if (!owner.blankett) {
    return notReady(`Skatteverket har inte publicerat blankett K10 för inkomstår ${year} som fil ännu. Fyll i K10 i e-tjänsten med underlaget.`)
  }
  const [personnummer, company, parties] = await Promise.all([loadFullPersonnummer(ctx.companyId, [partyId]), companyIdentity(ctx), loadRegisterParties(ctx.companyId, [partyId])])
  const pnr = personnummer.get(partyId)
  if (!pnr) return notReady(`${owner.name || 'Delägaren'} saknar ett läsbart personnummer. Ange det under Bolaget, Aktiebok.`)
  // Field 4530 is a legal person's organisationsnummer: a K10 is for shares in a company.
  const orgNumber = company.org_number
  if (!orgNumber || swedishNumberKind(orgNumber) !== 'legal_person') {
    return notReady('Bolagets organisationsnummer saknas, så fältet för företagets organisationsnummer kan inte fyllas i. Ange det under Inställningar.')
  }
  const files = buildK10Sru({
    blankett: owner.blankett,
    identity12: pnr.replace('-', ''),
    name: owner.name,
    address: parties.get(partyId)?.address ?? null,
    // A legal person's number takes 16 under every form; the shares are an aktiebolag's.
    company12: toRedovisare12(orgNumber, 'aktiebolag'),
    now: new Date(),
  })
  const name = owner.name.replace(/[^\p{L}\p{N}]+/gu, '_').replace(/^_+|_+$/g, '') || 'agare'
  return { ok: true, data: { filename: `K10_${year}_${name}.zip`, zip: await buildSruZip(files) } }
}
