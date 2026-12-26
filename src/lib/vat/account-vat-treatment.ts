import type { VatDeclarationRutor } from '@/types'
import { isVmbNegativeMarginAccount } from './moms-box-mapping'

export const ACCOUNT_VAT_TREATMENTS = [
  'standard_25', 'reduced_12', 'reduced_6', 'exempt',
  'reverse_charge_domestic', 'reverse_charge_eu_goods',
  'reverse_charge_eu_services', 'reverse_charge_non_eu_services',
  'export_goods', 'export_services', 'vmb', 'rental_voluntary',
  'oss', 'triangulation_eu_goods', 'own_use', 'import_goods',
  'foreign_registration',
] as const

export type AccountVatTreatment = typeof ACCOUNT_VAT_TREATMENTS[number]

/**
 * The codes an account can be given directly, by a person, an import or an
 * agent. foreign_registration is not one of them: an account gets it by
 * joining a VAT registration in another country and loses it by leaving
 * (./vat-registrations.ts), so sales never leave the Swedish declaration
 * without a country to be declared in.
 */
export const ASSIGNABLE_VAT_TREATMENTS = ACCOUNT_VAT_TREATMENTS.filter(
  (treatment): treatment is Exclude<AccountVatTreatment, 'foreign_registration'> =>
    treatment !== 'foreign_registration',
)
export type AccountVatRate = 0 | 0.06 | 0.12 | 0.25 | null

export interface AccountVatRutaMapping {
  box: keyof VatDeclarationRutor
  side: 'credit' | 'debit'
}

/**
 * Revenue (class 3) treatments and the momsdeklaration box they feed. A key
 * mapped to `null` is a valid revenue treatment whose amounts are deliberately
 * kept out of every ruta: OSS sales (unionsordningen) are declared only in the
 * quarterly OSS declaration, never in the Swedish momsdeklaration
 * (Skatteverket: "Den försäljning som du redovisar i OSS ska du inte redovisa
 * i den vanliga momsdeklarationen"). A sale taxed in a country the company is
 * registered in (foreign_registration) is declared in that country, and the
 * account's row in vat_registration_accounts says which. Treatments missing
 * from the map are purchase-only.
 */
const REVENUE_RUTA: Partial<Record<AccountVatTreatment, keyof VatDeclarationRutor | null>> = {
  standard_25: 'ruta05', reduced_12: 'ruta05', reduced_6: 'ruta05',
  exempt: 'ruta42', reverse_charge_domestic: 'ruta41',
  reverse_charge_eu_goods: 'ruta35', reverse_charge_eu_services: 'ruta39',
  triangulation_eu_goods: 'ruta38',
  // Momspliktiga uttag. A separate base box from ruta 05, but the output VAT
  // is ordinary: it lands on 2612/2622/2632 and so in ruta 10/11/12 by account
  // number, exactly as a sale does. The treatment therefore only names the box.
  own_use: 'ruta06',
  export_goods: 'ruta36', export_services: 'ruta40', vmb: 'ruta07',
  rental_voluntary: 'ruta08',
  oss: null,
  foreign_registration: null,
}

/**
 * Whether a source system's momskod for `ruta` names this treatment on this
 * account: the treatment lands the account on that ruta, or the code is the
 * VMB code (ruta 07) on the negative-margin sales account, which is VMB and
 * reaches no ruta only because its margin is negative. The source-chart
 * importers read a code through this, so a VMB code on 3212 still translates.
 */
export function vatTreatmentMatchesSourceRuta(
  treatment: AccountVatTreatment,
  accountClass: number,
  accountNumber: string,
  ruta: keyof VatDeclarationRutor,
): boolean {
  if (resolveVatTreatmentRuta(treatment, accountClass, accountNumber)?.box === ruta) return true
  return treatment === 'vmb' && ruta === 'ruta07' && accountClass === 3 && isVmbNegativeMarginAccount(accountNumber)
}

export function resolveVatTreatmentRuta(
  treatment: AccountVatTreatment,
  accountClass: number,
  accountNumber?: string,
): AccountVatRutaMapping | null {
  if (accountClass === 3) {
    if (treatment === 'vmb' && accountNumber !== undefined && isVmbNegativeMarginAccount(accountNumber)) {
      return null
    }
    const box = REVENUE_RUTA[treatment]
    return box ? { box, side: 'credit' } : null
  }
  if (accountClass < 4 || accountClass > 6) return null
  // Trepartshandel: the middleman declares the purchase in ruta 37 and the
  // onward sale in ruta 38, with no output or input VAT on either. One
  // treatment rather than two, resolved by account class, exactly as
  // reverse_charge_eu_goods already is.
  if (treatment === 'triangulation_eu_goods') return { box: 'ruta37', side: 'debit' }
  // Beskattningsunderlag vid import: tullvärde + tullar + bikostnader, booked
  // on its own account because it is not the invoiced amount. The output VAT
  // is on 2615/2625/2635 (ruta 60-62) and the deduction in ruta 48; both reach
  // the declaration by account number, so this names the base box only.
  if (treatment === 'import_goods') return { box: 'ruta50', side: 'debit' }
  if (treatment === 'reverse_charge_eu_goods') return { box: 'ruta20', side: 'debit' }
  if (treatment === 'reverse_charge_eu_services') return { box: 'ruta21', side: 'debit' }
  if (treatment === 'reverse_charge_non_eu_services') return { box: 'ruta22', side: 'debit' }
  if (treatment === 'reverse_charge_domestic') {
    // BAS 2026 splits group 44 by what is bought: 4410 and 4415-4417 are
    // råvaror och material (ruta 23), 4420 and 4425-4427 are tjänster (ruta
    // 24). 4420 is the tjänster account without a stated sats; leaving it out
    // of this check filed its basis as varor in ruta 23 (crm#1754).
    const isKnownServiceAccount = accountNumber != null && /^442[0567]$/.test(accountNumber)
    return { box: accountClass === 4 && !isKnownServiceAccount ? 'ruta23' : 'ruta24', side: 'debit' }
  }
  return null
}

export function isVatTreatmentAllowedForAccountClass(
  treatment: AccountVatTreatment,
  accountClass: number,
): boolean {
  if (accountClass === 3) return treatment in REVENUE_RUTA
  return resolveVatTreatmentRuta(treatment, accountClass) !== null
}

/** The codes to choose between for an account of the class. */
export function vatTreatmentsForAccountClass(accountClass: number | null): AccountVatTreatment[] {
  if (accountClass === null) return []
  return ASSIGNABLE_VAT_TREATMENTS.filter((treatment) =>
    isVatTreatmentAllowedForAccountClass(treatment, accountClass)
  )
}

export function defaultRateForVatTreatment(
  treatment: AccountVatTreatment,
  accountClass: number,
): AccountVatRate {
  if (treatment === 'standard_25') return 0.25
  if (treatment === 'reduced_12') return 0.12
  if (treatment === 'reduced_6') return 0.06
  if (treatment === 'exempt') return 0
  // VMB has no single sats; OSS accounts carry the destination country's
  // rate, which is not a Swedish sats and never drives ruta 05 arithmetic.
  // The same goes for a sale under a foreign registration.
  if (treatment === 'vmb' || treatment === 'oss' || treatment === 'foreign_registration') return null
  if (treatment === 'rental_voluntary') return 0.25
  if (treatment === 'export_goods' || treatment === 'export_services') return 0
  // Trepartshandel is zero on BOTH sides, so it cannot take the reverse-charge
  // fall-through below. The middleman does not self-assess acquisition VAT at
  // all: that is the simplification the scheme exists for, and the tax is
  // accounted for by the final buyer in the destination country. Without this
  // line a purchase account would default to 25 % and invent a rate the trade
  // does not have.
  if (treatment === 'triangulation_eu_goods') return 0
  // Both carry a real sats that the box does not fix: uttag and an import
  // basis exist at 25, 12 and 6 %. 25 % is the common case and the starting
  // point; the account label or a source chart code overrides it, which is
  // what vatRateComesFromLabel is for.
  if (treatment === 'own_use' || treatment === 'import_goods') return 0.25
  // Reverse charge on a class 4 to 6 account carries a real acquisition rate,
  // which drives the rc-basis check.
  return accountClass >= 4 && accountClass <= 6 ? 0.25 : 0
}

export function isAccountVatTreatment(value: unknown): value is AccountVatTreatment {
  return typeof value === 'string' &&
    (ACCOUNT_VAT_TREATMENTS as readonly string[]).includes(value)
}

/**
 * The union's name as it appears in Swedish account labels. "EG" (Europeiska
 * gemenskapen) is the pre-Lisbon term; charts created before the 2009 rename
 * kept it, and a single chart routinely carries both spellings, because
 * accounts added later picked up current BAS names while the older ones were
 * never renamed. Both spellings mean the same rutor, so the vocabulary is
 * defined once here instead of being spelled out at each of the six places
 * that test for it: a term added to one branch and forgotten in another is
 * exactly how the EG labels came to be read as momsfri.
 *
 * OUTSIDE_UNION must be tested before UNION everywhere, since "utanför EU"
 * also satisfies UNION. Its trailing \b keeps "utanför Europa" from reading
 * as a sale outside the union.
 *
 * A negated union name says the same thing as "utanför": "IT-tjänster
 * utlandet (ej EU)", "icke-EU", "exkl. EG" (crm#1146). Such a label used to
 * miss OUTSIDE_UNION, hit UNION on the bare word and file a purchase from
 * outside the union in ruta 21 instead of ruta 22. The negation has to sit
 * directly in front of the union word, separated only by a space or a hyphen:
 * "Inköp tjänster EU, ej avdragsgill moms" negates the deduction, not the
 * union, and stays an EU label. So does "exkl. EU-moms", where the union
 * word is half of a compound and it is the moms that is excluded. The
 * lookbehind is the word boundary on the left, spelled with the Swedish
 * letters \b does not know, so "Canon EU" does not read as "non EU".
 */
const UNION = /\b(?:eu|eg)\b/
const OUTSIDE_UNION =
  /utanför\s+(?:eu|eg)\b|(?<![a-zåäö])(?:(?:ej|inte|icke|utom|non|exklusive|exkl)[\s-]+|exkl\.\s*)(?:eu|eg)\b(?!-moms)/

export interface SuggestedVatTreatment {
  treatment: AccountVatTreatment
  rate: number | null
}

/**
 * A Swedish sats as account labels spell it: "12%", "12 %", "12 procent",
 * with or without "moms" after it. The lookbehind keeps a decimal ("0,6 %",
 * "1.25%") from reading as 6 or 25 percent.
 */
const LABEL_RATE = /(?<![\d,.])\b(25|12|6)\s*(?:%|procent\b)/g

/**
 * The momssats an account label spells out ("Inköp varor EU 12%", "Försäljning
 * 6 % moms"), or null when it names none. Shared by the label suggestion and
 * the provider-code prefill: a source system's reverse-charge code says
 * which ruta the basis feeds but not the acquisition rate, and Fortnox ships
 * 4516/4517-style 12% and 6% accounts under the same IVEU code as 4515.
 */
export function vatRateFromLabel(label: string): 0.25 | 0.12 | 0.06 | null {
  const named = new Set(
    [...label.toLocaleLowerCase('sv-SE').matchAll(LABEL_RATE)].map((match) => match[1]),
  )
  // Two different rates in one label ("Livsmedel 12% / övrigt 25%") name no
  // single sats, so the label decides nothing.
  if (named.size !== 1) return null
  const [only] = named
  return only === '25' ? 0.25 : only === '12' ? 0.12 : 0.06
}

/**
 * The words a kontoplan names a contra account with. Labels are typed by hand,
 * so the word also comes misspelled ("Mottkonto"), shortened ("Motkto") and
 * split ("Mot konto"). Split, it counts only where the label begins with it:
 * "mot" is also a preposition ("Inköp varor EU mot kontokort").
 */
const CONTRA_ACCOUNT = /mott?(?:konto|kto|post)|^mott?[\s-]+konto(?![a-zåäö])/

/**
 * Words that say a class 3 account is NOT a domestic taxable sale even when
 * its label names a Swedish rate: exempt, zero-rated export, a supply taxed
 * elsewhere in the union or by the buyer, or a margin scheme. The specific
 * rules in suggestVatTreatment run first and give most of these their own
 * treatment; this only stops a leftover from being filed in ruta 05 on the
 * strength of its percentage. The one veto of the import suggestion and of
 * the declaration's inference (inferDomesticSalesRate).
 */
export const NOT_DOMESTIC_SALE =
  /momsfri|utan moms|\bej moms|undantag|momsbefri|omvänd|\bvmb\b|vinstmarginal|export|utanför|eu-land|unionsintern|\boss\b|(?<![\d,.])\b0\s*%/i

/**
 * Renting out premises or a dwelling is exempt; it carries moms only under
 * frivillig skattskyldighet (ML 12 kap), which files ruta 08, not ruta 05
 * (swedish-vat skill, section 6). The frivillig rule in suggestVatTreatment
 * handles a label that says so; any other premises rental with a rate stays
 * for review rather than being suggested as an ordinary ruta 05 sale.
 */
function isPremisesRental(name: string): boolean {
  return /hyr/.test(name) && /lokal|fastighet|bostad/.test(name)
}

/**
 * Suggest a VAT treatment from a SIE account label. SIE #SRU and #KTYP are
 * deliberately excluded: neither record carries a momsdeklaration treatment.
 * Suggestions are persisted only after the user reviews the import mapping.
 */
export function suggestVatTreatment(
  accountNumber: string,
  accountName: string,
): SuggestedVatTreatment | null {
  const accountClass = Number(accountNumber.charAt(0))
  if (accountClass < 3 || accountClass > 6) return null
  const name = accountName.toLocaleLowerCase('sv-SE')
  // A motkonto is the technical credit side of a basis booking, never the
  // basis. It carries no ruta by construction: BAS says so about 4598
  // "Motkonto beräknad omvänd moms", which nets the basis out of the income
  // statement while the 45xx accounts show it to ruta 20-24. Checked first
  // because such a name repeats the basis account's own words: "Motkonto
  // beskattningsunderlag import" would otherwise read as the ruta 50 account
  // and subtract its own credit from the box it was meant to fill.
  if (CONTRA_ACCOUNT.test(name)) return null
  const percent = vatRateFromLabel(name)
  const rate = percent ?? 0.25

  if (accountClass === 3) {
    if (/\boss\b|one stop shop|unionsordning/.test(name)) return { treatment: 'oss', rate: null }
    if (/vmb|vinstmarginal/.test(name)) return { treatment: 'vmb', rate: null }
    if (/hyra|uthyrning/.test(name) && /frivillig/.test(name)) return { treatment: 'rental_voluntary', rate }
    if (/omvänd/.test(name)) return { treatment: 'reverse_charge_domestic', rate: 0 }
    if ((/export/.test(name) || OUTSIDE_UNION.test(name)) && /var/.test(name)) return { treatment: 'export_goods', rate: 0 }
    if ((/export/.test(name) || OUTSIDE_UNION.test(name)) && /tjänst|tjanst/.test(name)) return { treatment: 'export_services', rate: 0 }
    // Before the plain EU-goods rule, which would otherwise swallow it: a
    // trepartshandel label names EU and varor too, but files ruta 38, not 35.
    if (/trepart/.test(name) && /var/.test(name)) {
      return { treatment: 'triangulation_eu_goods', rate: 0 }
    }
    if (UNION.test(name) && /var/.test(name)) {
      // BAS 3106 "Försäljning varor till annat EU-land, momspliktig" carries
      // Swedish moms below the OSS threshold and destination-country moms
      // (OSS) above it. The label cannot tell which, so leave the row for
      // review instead of suggesting the momsfri ruta 35 treatment.
      if (/momspliktig/.test(name)) return null
      return { treatment: 'reverse_charge_eu_goods', rate: 0 }
    }
    if (UNION.test(name) && /tjänst|tjanst/.test(name)) return { treatment: 'reverse_charge_eu_services', rate: 0 }
    if (/momsfri|utan moms/.test(name)) return { treatment: 'exempt', rate: 0 }
    // After the momsfri rule on purpose: BAS 3404 "Momsfria uttag" is ruta 42,
    // not ruta 06, and it names uttag too.
    if (/uttag/.test(name)) return { treatment: 'own_use', rate }
    // A label that states a Swedish sats is a domestic taxable supply at that
    // sats, whatever the income is called. It used to also need försäljning
    // or intäkt in the name, which left "Faktureringsavgift 12%" and
    // "Fakturerade frakter 25%" without a suggestion: those are momspliktiga
    // (the swedish-invoice-compliance reference books a faktureringsavgift on
    // 3540 with moms), and a 35xx account the company numbered itself is in
    // no static ruta map, so unconfigured it reaches no ruta at all while its
    // moms still lands in ruta 10-12 through 2611/2621/2631. The rate is the
    // one signal the label gives and the only one needed: ruta 05 is the same
    // box for all three rates. A union or exempt marker that no rule above
    // resolved means the label is not a domestic sale, so it stays for review.
    if (percent && !UNION.test(name) && !NOT_DOMESTIC_SALE.test(name) && !isPremisesRental(name)) {
      return {
        treatment: percent === 0.12 ? 'reduced_12' : percent === 0.06 ? 'reduced_6' : 'standard_25',
        rate: percent,
      }
    }
    return null
  }

  // Classes 4 to 6 get no suggestion from a rate alone. A domestic purchase
  // has no base box in the momsdeklaration: its input VAT reaches ruta 48
  // through 2641 by account number, so the treatment model deliberately has
  // no domestic purchase treatment to propose, and "Inköp varor 12%" stays on
  // the BAS default. Only the special purchases below own a base ruta.
  if (/omvänd/.test(name) && /sverige|svensk|inrikes/.test(name)) return { treatment: 'reverse_charge_domestic', rate }
  // Before the rule that declines import: an account whose name says
  // beskattningsunderlag IS the ruta 50 account, and nothing else is. A plain
  // "Inköp varor import" carries what the supplier invoiced, while ruta 50 is
  // tullvärde + tullar + bikostnader, so reading one as the other would
  // overstate the basis. That is why the decline below stays.
  if (/beskattningsunderlag/.test(name) && /import/.test(name)) {
    return { treatment: 'import_goods', rate }
  }
  if ((OUTSIDE_UNION.test(name) || /import/.test(name)) && /var/.test(name)) return null
  if (OUTSIDE_UNION.test(name) && /tjänst|tjanst/.test(name)) {
    return { treatment: 'reverse_charge_non_eu_services', rate }
  }
  if (/trepart/.test(name) && /var/.test(name)) return { treatment: 'triangulation_eu_goods', rate: 0 }
  // An exempt intra-EU acquisition is not self-assessed, so there is nothing
  // to declare and no rate to carry. This is not a new judgement: BAS lists
  // 4518 "Inköp av råvaror och material från annat EU-land momsfri" beside
  // 4515 to 4517 and only the latter three are in ACCOUNT_RUTA, and Visma
  // eEkonomi leaves the VAT code blank on its equivalent account while filling
  // in the 25/12/6 ones. Without this the label reads EU and varor, answers
  // reverse charge, finds no percentage in the name and defaults to 25 %:
  // wrong box and an invented rate.
  //
  // Purchases only. On the sales side a momsfri EU supply IS ruta 35, which is
  // what the rule below correctly gives it.
  if (/momsfri|utan moms/.test(name) && UNION.test(name)) return null
  if (UNION.test(name) && /var/.test(name)) return { treatment: 'reverse_charge_eu_goods', rate }
  if (UNION.test(name) && /tjänst|tjanst/.test(name)) return { treatment: 'reverse_charge_eu_services', rate }
  return null
}
