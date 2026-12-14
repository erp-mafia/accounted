/**
 * Förenklad vinstmarginalbeskattning: a period's VMB purchases above its VMB
 * sales are added to the next period's purchases, per momssats, for a company
 * that has said it applies förenklad vinstmarginalbeskattning
 * (company_settings.vat_vmb_forenklad, read by readVmbForenklad in
 * lib/company/vat-vmb-forenklad.ts). computeVatDeclaration
 * (lib/reports/vat-declaration.ts) reads the books' margin of each period and
 * hands them here; a company that has not answered, or answered no, keeps ruta
 * 07 as declareVinstmarginal leaves it (0 for a negative margin, the amount
 * shown).
 *
 * ML 2023:200 20 kap., read on riksdagen.se 2026-12-14:
 *   14 § första stycket: "När flera varor köps eller säljs samtidigt utan att
 *   de enskilda varornas pris är känt, utgörs beskattningsunderlaget av den
 *   sammanlagda vinstmarginalen för sådana varor, minskad med den
 *   mervärdesskatt som hänför sig till vinstmarginalen, under
 *   redovisningsperioden enligt 26 kap. 10-16 §§ skatteförfarandelagen
 *   (2011:1244), om inte annat följer av tredje stycket. Om olika skattesatser
 *   är tillämpliga, ska beskattningsunderlaget fördelas efter skattesats."
 *   15 §: "Om värdet av inköp av varor som avses i 14 § under en
 *   redovisningsperiod överstiger värdet av försäljningar av sådana varor
 *   under perioden, får det överskjutande beloppet läggas till värdet av
 *   inköpen under en efterföljande period, om beskattningsunderlaget bestäms
 *   enligt 14 § första eller andra stycket och inköpen är hänförliga till
 *   samma skattesats."
 *   13 §, every other VMB sale: "Om inköpspriset för en vara överstiger
 *   försäljningspriset för varan, får skillnaden räknas av mot vinst som
 *   uppkommit vid försäljning av andra varor bara i det fall som avses i 14 §."
 *
 * Skatteverket, Vinstmarginalbeskattning av begagnade varor med mera (read
 * 2026-12-14): "Alla varor som beräknas sammantaget måste ha samma momssats."
 * and "Om värdet av en viss redovisningsperiods inköp överstiger värdet av
 * försäljningar för samma period får det underskott som uppkommer läggas till
 * inköpen under en efterföljande period." Handledning för mervärdesskatt 2014,
 * avsnitt 42.3.3: "Underskott får överföras till följande redovisningsperiod.
 * Det föreligger inte någon begränsning av rätten att rulla underskott framåt
 * i tiden."
 *
 * So, per momssats: the period's margin less the excess carried into it is
 * what ruta 07 takes when above 0; when below, ruta 07 takes nothing of it and
 * the rest is carried into the next period, and on until a margin uses it. A
 * margin is set off only within its momssats. Which momssats an account's
 * margin counts at is vmbMarginGroups (./vat-revenue-accounts.ts, with the
 * company's other account classification): a VMB account that states no
 * momssats (BAS's 3211 is named 25 %) is carried on its own, so no excess
 * crosses into another momssats.
 *
 * The margin is what the accounts add to ruta 07 (3211 less 4211, and the
 * company's own VMB accounts): sales less purchases and the moms booked on the
 * margin. An excess booked on a transfer account the way the Handledning shows
 * it (avsnitt 42.3.3, exempel 3, "Inköpsöverskott") is in the books already:
 * the period's margin is then 0 and nothing is carried twice.
 */
import { roundOre } from '@/lib/money'
import { formatCurrency } from '@/lib/utils'
import type { VatVmbForenkladGroup } from '@/types'

/** A momssats a VMB margin is computed at. */
export type VmbRate = 0.25 | 0.12 | 0.06

/** Whether `rate` is a momssats a VMB margin is computed at. */
export function isVmbRate(rate: unknown): rate is VmbRate {
  return rate === 0.25 || rate === 0.12 || rate === 0.06
}

/** The margin a ruta 07 account is summed into: one per momssats, or the account's own (vmbMarginGroups). */
export interface VmbMarginGroup {
  key: string
  rate: VmbRate | null
}

/** What one account adds to a ruta, as vatRutaContributions (lib/reports/vat-declaration.ts) gives it. */
export interface VmbRutaContribution {
  account_number: string
  box: string
  amount: number
}

/** A period's margin per group: what the group's accounts add to ruta 07, in öre. */
export function vmbMarginsByGroup(
  contributions: readonly VmbRutaContribution[],
  groups: ReadonlyMap<string, VmbMarginGroup>,
): Map<string, number> {
  const margins = new Map<string, number>()
  for (const contribution of contributions) {
    if (contribution.box !== 'ruta07') continue
    const group = groups.get(contribution.account_number)
    if (!group) continue
    margins.set(group.key, roundOre((margins.get(group.key) ?? 0) + contribution.amount))
  }
  return margins
}

/**
 * The excess carried into the period after `history`, each earlier period's
 * margins per group, oldest first. A period's margin less what was carried
 * into it leaves an excess when below 0, carried on to the next period with no
 * limit in time; a margin above it uses it up.
 */
export function carryVmbForward(history: ReadonlyArray<ReadonlyMap<string, number>>): Map<string, number> {
  const carried = new Map<string, number>()
  for (const margins of history) {
    for (const key of new Set([...carried.keys(), ...margins.keys()])) {
      const left = roundOre((carried.get(key) ?? 0) - (margins.get(key) ?? 0))
      if (left > 0) carried.set(key, left)
      else carried.delete(key)
    }
  }
  return carried
}

/**
 * The period under förenklad vinstmarginalbeskattning: per group, the margin
 * less the excess carried in. Above 0 it is what ruta 07 takes; below 0 ruta
 * 07 takes nothing of it and it is carried to the next period. `ruta07` is
 * what the groups declare together; `groups` lists those with a margin or an
 * excess, highest momssats first.
 */
export function declareForenkladVmb(
  margins: ReadonlyMap<string, number>,
  carriedIn: ReadonlyMap<string, number>,
  groups: ReadonlyMap<string, VmbMarginGroup>,
): { ruta07: number; groups: VatVmbForenkladGroup[] } {
  const byKey = new Map<string, VatVmbForenkladGroup>()
  for (const [account, group] of groups) {
    const entry = byKey.get(group.key) ?? {
      key: group.key, rate: group.rate, accounts: [], margin: 0, carriedIn: 0, declared: 0, carriedOut: 0,
    }
    entry.accounts.push(account)
    byKey.set(group.key, entry)
  }
  let ruta07 = 0
  for (const entry of byKey.values()) {
    entry.accounts.sort()
    entry.margin = margins.get(entry.key) ?? 0
    entry.carriedIn = carriedIn.get(entry.key) ?? 0
    const rest = roundOre(entry.margin - entry.carriedIn)
    entry.declared = rest > 0 ? rest : 0
    entry.carriedOut = rest < 0 ? -rest : 0
    ruta07 = roundOre(ruta07 + entry.declared)
  }
  const shown = [...byKey.values()]
    .filter((group) => group.margin !== 0 || group.carriedIn !== 0 || group.carriedOut !== 0)
    .sort((a, b) => (b.rate ?? -1) - (a.rate ?? -1) || a.key.localeCompare(b.key))
  return { ruta07, groups: shown }
}

/** A group named for a sentence: its momssats, or the account that states none. */
function groupLabel(group: VatVmbForenkladGroup): string {
  return group.rate !== null ? `${Math.round(group.rate * 100)} %` : `konto ${group.accounts.join(' och ')}`
}

/**
 * What förenklad vinstmarginalbeskattning carried into and out of the period,
 * as the Moms page says it, for the agent's VAT report; null when nothing was
 * carried either way.
 */
export function vmbForenkladNote(groups: readonly VatVmbForenkladGroup[]): string | null {
  const parts: string[] = []
  for (const group of groups) {
    if (group.carriedIn > 0) {
      parts.push(`${formatCurrency(group.carriedIn)} som tidigare perioders inköp översteg försäljningen läggs till periodens inköp (${groupLabel(group)})`)
    }
    if (group.carriedOut > 0) {
      parts.push(`${formatCurrency(group.carriedOut)} som periodens inköp överstiger försäljningen läggs till nästa periods inköp (${groupLabel(group)})`)
    }
  }
  if (parts.length === 0) return null
  return (
    `Förenklad vinstmarginalbeskattning: ${parts.join('; ')}. ML 20 kap. 15 §: "Om värdet av inköp av varor som ` +
    'avses i 14 § under en redovisningsperiod överstiger värdet av försäljningar av sådana varor under perioden, ' +
    'får det överskjutande beloppet läggas till värdet av inköpen under en efterföljande period, om ' +
    'beskattningsunderlaget bestäms enligt 14 § första eller andra stycket och inköpen är hänförliga till samma ' +
    'skattesats."'
  )
}
