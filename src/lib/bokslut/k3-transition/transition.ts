/**
 * The transition to K3 (BFNAR 2012:1 kap. 35) as data and voucher lines.
 * Pure.
 *
 * Accounted supports the mindre företag route: the transition date is the
 * first day of the first K3 year (35.7 andra stycket) and the comparatives
 * are not restated (ÅRL 3 kap. 5 § fjärde stycket; the årsredovisning notes
 * the lack of comparability). The opening balance is made a K3 balance
 * sheet by one voucher in that year, dated its first day, against equity
 * (35.11), so no locked or closed year is touched:
 *   - the opening deferred tax (K3 kap. 29 at the transition), presented
 *     net on 2240 or 1370 (29.32), unless the 35.27 relief is used;
 *   - the adjustments the company states for the other principles that
 *     differ (35.8-35.10), each a balance sheet account and an amount.
 * The component split (35.18) books nothing (assets/transition-split.ts).
 */
import { roundOre } from '@/lib/money'
import { DEFERRED_TAX_ASSET_ACCOUNT, DEFERRED_TAX_EXPENSE_ACCOUNT, DEFERRED_TAX_LIABILITY_ACCOUNT } from '@/lib/bokslut/tax-provision/deferred-tax'
import type { CreateJournalEntryLineInput } from '@/types'

/**
 * The relief rules of 35.21-35.29 and 35.34 a company may apply (35.27,
 * deferred tax, is its own choice), with the wording the 35.31 note uses.
 */
export const K3_RELIEF_RULES = [
  {
    code: '35.21',
    label: 'Finansiella tillgångar och skulder som enligt K3 skulle ha tagits bort från balansräkningen redovisas fram till avyttring eller reglering (punkt 35.21).',
  },
  { code: '35.22', label: 'Koncernbidrag som inte redovisats som bokslutsdisposition har inte klassificerats om (punkt 35.22).' },
  {
    code: '35.23',
    label: 'Indirekta tillverkningskostnader har inte räknats in i anskaffningsvärdet för tillgångar från före övergången (punkt 35.23).',
  },
  { code: '35.24', label: 'Rörelseförvärv före övergången har inte räknats om enligt kapitel 19 (punkt 35.24).' },
  {
    code: '35.25',
    label: 'Kapitel 26 har inte tillämpats på egetkapitalinstrument som tilldelats före övergången (punkt 35.25).',
  },
  { code: '35.26', label: 'Ackumulerade omräkningsdifferenser har bestämts till noll vid övergången (punkt 35.26).' },
  {
    code: '35.28',
    label: 'Finansiella leasingavtal som tidigare redovisats som operationella har värderats till det återstående värdet enligt avtalet (punkt 35.28).',
  },
  {
    code: '35.29',
    label: 'Utgifter för nedmontering, bortforsling och återställande har beräknats vid tidpunkten för övergång (punkt 35.29).',
  },
  {
    code: '35.34',
    label: 'Andelar i dotter-, intresse- och gemensamt styrda företag har tagits upp till det redovisade värdet i föregående årsredovisning (punkt 35.34).',
  },
] as const

export type K3ReliefRule = (typeof K3_RELIEF_RULES)[number]['code']

export const K3_RELIEF_RULE_CODES = K3_RELIEF_RULES.map((rule) => rule.code) as [K3ReliefRule, ...K3ReliefRule[]]

/**
 * The 35.27 relief, the transition's own choice (deferred_tax_relief), with
 * the wording the 35.31 note uses. K3 35.27: "En uppskjuten skatteskuld
 * eller en uppskjuten skattefordran som hänför sig till temporära skillnader
 * mellan skattemässigt värde och redovisat värde på tillgångar respektive
 * skulder behöver inte redovisas i ingångsbalansräkningen, om uppgifterna
 * inte kan tas fram utan oskälig kostnad."
 */
export const DEFERRED_TAX_RELIEF_RULE = {
  code: '35.27',
  label:
    'Uppskjuten skatteskuld och uppskjuten skattefordran som hänför sig till temporära skillnader mellan skattemässiga och redovisade värden på tillgångar och skulder har inte redovisats i ingångsbalansräkningen (punkt 35.27).',
} as const

/**
 * The relief rules a transition applied, in the wording of the 35.31 note
 * and in the order of the points: the rules chosen (K3_RELIEF_RULES) and
 * 35.27 when the opening balance holds no deferred tax.
 */
export function appliedReliefRules(transition: {
  relief_rules: readonly string[]
  deferred_tax_relief: boolean
}): string[] {
  return [...K3_RELIEF_RULES, DEFERRED_TAX_RELIEF_RULE]
    .filter((rule) =>
      rule.code === DEFERRED_TAX_RELIEF_RULE.code ? transition.deferred_tax_relief : transition.relief_rules.includes(rule.code),
    )
    .sort((a, b) => a.code.localeCompare(b.code))
    .map((rule) => rule.label)
}

/** The transition card's anchor on the year-end page (K3TransitionCard). */
export const K3_TRANSITION_ANCHOR = 'k3-overgang'

/**
 * Where the transition is made: the year's bokslut, step Kontroll, at the
 * transition card. Where the årsredovisning's AR-K3-TRANSITION-MISSING and
 * the bokslut's reminder of it both lead.
 */
export function k3TransitionHref(fiscalPeriodId: string): string {
  return `/bookkeeping/year-end?period=${encodeURIComponent(fiscalPeriodId)}#${K3_TRANSITION_ANCHOR}`
}

/** An adjustment of the opening balance: a balance sheet account, + debit / - credit. */
export interface TransitionAdjustment {
  account_number: string
  amount: number
  description: string
}

export const TRANSITION_DESCRIPTION = 'Övergång till K3 (BFNAR 2012:1 kap. 35)'

/**
 * Whether a verifikat is one the transition booked (commitK3TransitionPosting):
 * the one the transition records (k3_transitions.journal_entry_id), or one
 * booked before it and reversed since. A storno of the transition voucher
 * opens the transition again, and committing it again records the new
 * voucher in place of the old one (commit_k3_transition), so the old voucher
 * is known only by what the transition writes on every voucher it books: the
 * source type 'system', which the other vouchers the system books share, and
 * TRANSITION_DESCRIPTION. A storno takes the kind of the verifikat it
 * reverses (equity-specification.ts), so the pair nets to nothing. A
 * description changed since by an inline rättelse is not recognised: that
 * voucher is left for the person to classify (AR-K3-EQUITY-UNCLASSIFIED).
 *
 * Only on the transition date: the differences go against equity in the
 * opening balance (35.11), as of the first day of the first K3 year (35.7
 * andra stycket), the day the transition books them on. A voucher dated
 * another day since (an inline rättelse of its date) is not read as the
 * transition, and the year waits for it to be reversed and the transition
 * booked again (eligibility.ts, k3TransitionIssue).
 */
export function isK3TransitionVoucher(
  entry: { id: string; source_type: string | null; description: string | null; entry_date: string },
  transition: { journal_entry_id: string | null; transition_date: string | null },
): boolean {
  if (entry.entry_date !== transition.transition_date) return false
  return entry.id === transition.journal_entry_id
    || (entry.source_type === 'system' && entry.description === TRANSITION_DESCRIPTION)
}

/** Why an adjustment cannot be booked, one Swedish sentence each. */
export function adjustmentErrors(adjustments: readonly TransitionAdjustment[]): string[] {
  const errors: string[] = []
  for (const adjustment of adjustments) {
    const account = adjustment.account_number
    if (!/^[12]\d{3}$/.test(account)) {
      errors.push(`Konto ${account}: en övergångsjustering bokförs på balansräkningens konton (klass 1 och 2).`)
    } else if (account.startsWith('20')) {
      errors.push(`Konto ${account}: eget kapital är motkontot. Ange tillgången eller skulden som ändras.`)
    } else if (account === DEFERRED_TAX_LIABILITY_ACCOUNT || account === DEFERRED_TAX_ASSET_ACCOUNT) {
      errors.push(`Konto ${account}: den uppskjutna skatten vid övergången beräknas här och bokförs av sig själv.`)
    } else if (/^101\d$/.test(account)) {
      // K3 35.16: development expensed in earlier financial reports may never
      // be capitalised at the transition. A K2 company has nothing on 101x
      // (BFNAR 2016:10 punkt 10.4), so any adjustment there is that.
      errors.push(
        `Konto ${account}: utgifter för internt upparbetade immateriella anläggningstillgångar som kostnadsförts i tidigare finansiella rapporter får inte tas upp som tillgång vid övergången (K3 punkt 35.16).`,
      )
    }
    if (roundOre(adjustment.amount) === 0) {
      errors.push(`Konto ${account}: ange ett belopp.`)
    }
    if (!adjustment.description.trim()) {
      errors.push(`Konto ${account}: beskriv justeringen.`)
    }
  }
  return errors
}

/**
 * The transition voucher's lines: each adjustment against the equity
 * account, and the opening deferred tax lines (deferredTaxPosting, whose
 * result line is taken against equity instead: 35.11, not 29.22).
 */
export function transitionLines(args: {
  equityAccount: string
  adjustments: readonly TransitionAdjustment[]
  deferredTaxLines: readonly CreateJournalEntryLineInput[]
}): CreateJournalEntryLineInput[] {
  const lines: CreateJournalEntryLineInput[] = []
  for (const line of args.deferredTaxLines) {
    lines.push(
      line.account_number === DEFERRED_TAX_EXPENSE_ACCOUNT
        ? { ...line, account_number: args.equityAccount, line_description: 'Uppskjuten skatt vid övergången till K3' }
        : line,
    )
  }
  for (const adjustment of args.adjustments) {
    const amount = roundOre(adjustment.amount)
    const description = adjustment.description.trim()
    lines.push({
      account_number: adjustment.account_number,
      debit_amount: amount > 0 ? amount : 0,
      credit_amount: amount < 0 ? -amount : 0,
      line_description: description,
    })
    lines.push({
      account_number: args.equityAccount,
      debit_amount: amount < 0 ? -amount : 0,
      credit_amount: amount > 0 ? amount : 0,
      line_description: description,
    })
  }
  return lines
}
