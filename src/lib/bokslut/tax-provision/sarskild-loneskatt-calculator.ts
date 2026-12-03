import type { SupabaseClient } from '@supabase/supabase-js'
import { fetchEntryLines, type EntryLinesQuery } from '@/lib/bookkeeping/entry-lines'
import { SLP_RATE } from '@/lib/bookkeeping/slp-lines'
import { roundOre, roundToWholeKronor, sumOre } from '@/lib/money'
import { fetchAllRows } from '@/lib/supabase/fetch-all'
import {
  BOOKED_SLP_ACCOUNTS,
  BOOKED_SLP_TOLERANCE_KR,
  isBookedSlpAccount,
} from '@/lib/reports/ink2/slp-booked-accounts'
import { formatCurrency } from '@/lib/utils'
import type { CompletedDisposition, ProposedDisposition } from '../types'

// Single source for the 24.26 % rate: lib/bookkeeping/slp-lines.ts (shared
// with the supplier-invoice booking engine's per-line SLP pair). Re-exported
// so existing imports from this module keep working.
export { SLP_RATE }

export interface SlpComputation {
  /** Net pension cost during the period on accounts 7410-7419, including
   *  reversed originals so they offset their posted storno entries. */
  pensionCostsBooked: number
  /** Optional manual adjustment: e.g. avsättning till pensionsskuld on 2210
   *  bokad under perioden som inte ligger på 7410-7419 men ska SLP-belastas. */
  manualAdjustment: number
  /** Base for SLP = pensionCostsBooked + manualAdjustment. */
  base: number
  rate: number
  /** SLP already booked during the period on 7530, 7532 and 7533 (net of
   *  credits) outside the year-end verifikat: the tax booked month by month,
   *  or the 7533/2514 pair of supplier-invoice lines flagged apply_slp.
   *  Subtracted from the proposal so bokslut never books the same tax twice;
   *  a net credit is not subtracted (it would raise the proposal) and is said
   *  instead. */
  slpAlreadyPosted: number
  /** slpAlreadyPosted per account, for the words that say what was counted. */
  slpAlreadyPostedByAccount: Array<{ accountNumber: string; amount: number }>
  /** What the year-end verifikat hold on the same accounts: this step's own
   *  posting, with its storno or rättelse. Subtracted in full after the
   *  credit rule above, so once the step has posted its proposal a later run
   *  proposes nothing more. */
  slpPostedAtYearEnd: number
  slpAmount: number
}

export interface SlpAssessment {
  /** What is left to book: 24,26 % of the base less what is booked, whole kronor. Null when nothing is left, or only rounding. */
  proposal: ProposedDisposition | null
  /** The SLP booked during the year when nothing is left to propose, and in words when it is more than the base gives. */
  completed: CompletedDisposition | null
}

const LABEL = 'Särskild löneskatt på pensionskostnader (24,26 %)'

/** Whole kronor without decimals, öre with two: as the booked card shows its amount. */
function kr(amount: number): string {
  return formatCurrency(amount)
}

/**
 * Compute särskild löneskatt på pensionskostnader.
 *
 * SLP gäller arbetsgivares kostnader för avtalspension samt pensionsavsättningar
 * (men inte allmän pension som finansieras av arbetsgivaravgifterna). Räknas
 * på 7410-7419 (tjänstepensionspremier) och avsättningar till pensionsskuld.
 *
 * Caller can supply `manualAdjustment` to include pensionsavsättningar made on
 * 2210 (avsättning för pensioner) that aren't reflected in 7410-7419: common
 * when companies book direct to the avsättningskonto rather than via a cost
 * account.
 */
export async function calculateSarskildLoneskatt(
  supabase: SupabaseClient,
  companyId: string,
  fiscalPeriodId: string,
  options: { manualAdjustment?: number } = {},
): Promise<ProposedDisposition | null> {
  return (await assessSarskildLoneskatt(supabase, companyId, fiscalPeriodId, options)).proposal
}

/**
 * The year's SLP against what the books already hold. The tax is
 * "beräknas och kostnadsförs för det beskattningsår som den hänförs till"
 * (Skatteverket, Särskild löneskatt), and it may be booked month by month: so
 * the SLP booked during the year counts, and only the difference is proposed.
 * A difference within BOOKED_SLP_TOLERANCE_KR is rounding and is not
 * proposed. More booked than the base gives is never proposed back as a
 * negative amount, and a net credit never raises the proposal: the card says
 * either instead. What the year-end verifikat hold (this step's own posting)
 * is counted apart from the credit rule, so a run after the step has posted
 * proposes nothing more.
 */
export async function assessSarskildLoneskatt(
  supabase: SupabaseClient,
  companyId: string,
  fiscalPeriodId: string,
  options: { manualAdjustment?: number } = {},
): Promise<SlpAssessment> {
  type Row = {
    account_number: string | null
    debit_amount: number | string | null
    credit_amount: number | string | null
    journal_entry_id: string
  }
  // Two-step entry-lines fetch (see lib/bookkeeping/entry-lines.ts). One
  // query covers both the SLP base (7410-7419) and the SLP already booked
  // during the year (BOOKED_SLP_ACCOUNTS); the rows are partitioned below.
  // Match ledger reports: a reversed original still contributes alongside
  // its posted storno, for both pension costs and previously booked SLP.
  // Beside it: the verifikat a year-end chain runs through, whatever accounts
  // they book, and whether the year is closed.
  const PENSION_ACCOUNTS = Array.from({ length: 10 }, (_, i) => `741${i}`)
  const [data, chainEntries, closingEntryId] = await Promise.all([
    fetchEntryLines<Row>({
      supabase,
      lineColumns: 'account_number, debit_amount, credit_amount',
      filterEntries: (q: EntryLinesQuery) =>
        q
          .eq('company_id', companyId)
          .eq('fiscal_period_id', fiscalPeriodId)
          .in('status', ['posted', 'reversed']),
      filterLines: (q: EntryLinesQuery) =>
        q.in('account_number', [...PENSION_ACCOUNTS, ...BOOKED_SLP_ACCOUNTS]),
      attachEntriesAs: null,
    }),
    fetchAllRows<VerifikatLink>(
      ({ from, to }) =>
        supabase
          .from('journal_entries')
          .select('id, source_type, reverses_id, correction_of_id')
          .eq('company_id', companyId)
          .eq('fiscal_period_id', fiscalPeriodId)
          .in('status', ['posted', 'reversed'])
          .in('source_type', YEAR_END_CHAIN_SOURCE_TYPES)
          .order('id', { ascending: true })
          .range(from, to),
      { dedupeBy: (entry) => entry.id },
    ),
    supabase
      .from('fiscal_periods')
      .select('closing_entry_id')
      .eq('id', fiscalPeriodId)
      .eq('company_id', companyId)
      .maybeSingle()
      .then(({ data: period, error }) => {
        if (error) throw new Error(error.message)
        return (period as { closing_entry_id: string | null } | null)?.closing_entry_id ?? null
      }),
  ]).catch((err: unknown) => {
    throw new Error(
      `Failed to fetch pension costs: ${err instanceof Error ? err.message : String(err)}`,
    )
  })

  // A closed year is past this step (the POST refuses it): its resultatavslut
  // has taken the year's accounts back to zero, so nothing is proposed or
  // shown, as before.
  if (closingEntryId) return { proposal: null, completed: null }

  // Net = debit − credit (cost accounts have normal debit balance).
  const netDebit = (rows: Row[]) =>
    rows.reduce(
      (sum, row) => sum + ((Number(row.debit_amount) || 0) - (Number(row.credit_amount) || 0)),
      0,
    )
  const pensionCostsBooked = roundOre(
    netDebit(data.filter((row) => row.account_number != null && !isBookedSlpAccount(row.account_number))),
  )
  // Double-count guard: the SLP booked during the year sits on these accounts
  // in this same fiscal period, so subtracting it leaves exactly the
  // unprovisioned remainder. The year-end verifikat are kept apart: this
  // step's own posting is the year's tax whatever else the accounts hold.
  const yearEnd = yearEndVerifikat(chainEntries)
  const slpRows = data.filter((row) => row.account_number != null && isBookedSlpAccount(row.account_number))
  const byAccount = (rows: Row[]) => BOOKED_SLP_ACCOUNTS
    .map((accountNumber) => ({
      accountNumber,
      amount: roundOre(netDebit(rows.filter((row) => row.account_number === accountNumber))),
    }))
    .filter((row) => row.amount !== 0)
  const slpAlreadyPostedByAccount = byAccount(slpRows.filter((row) => !yearEnd.has(row.journal_entry_id)))
  const slpAlreadyPosted = sumOre(slpAlreadyPostedByAccount.map((row) => row.amount))
  const postedAtYearEndByAccount = byAccount(slpRows.filter((row) => yearEnd.has(row.journal_entry_id)))
  const slpPostedAtYearEnd = sumOre(postedAtYearEndByAccount.map((row) => row.amount))
  // A net credit (a correction of last year's tax booked this year, say) is
  // not this year's tax booked: it never raises the proposal. The year-end
  // verifikat count after that rule, so a credit never eats the step's own
  // posting and has it proposed again.
  const counted = roundOre(Math.max(0, Math.max(0, slpAlreadyPosted) + slpPostedAtYearEnd))

  const manualAdjustment = options.manualAdjustment ?? 0
  const base = roundOre(Math.max(0, pensionCostsBooked + manualAdjustment))
  const slpOnBase = roundOre(base * SLP_RATE)
  // Signed: below zero, more is booked than the base gives.
  const gap = roundOre(slpOnBase - counted)
  // Booked month by month, the tax drifts by rounding: within the tolerance
  // it is the year's tax, and nothing is proposed for the remainder.
  const withinRounding = counted > 0 && Math.abs(gap) <= BOOKED_SLP_TOLERANCE_KR
  const slpAmount = withinRounding ? 0 : Math.max(0, roundToWholeKronor(gap))

  const computation: SlpComputation = {
    pensionCostsBooked,
    manualAdjustment,
    base,
    rate: SLP_RATE,
    slpAlreadyPosted,
    slpAlreadyPostedByAccount,
    slpPostedAtYearEnd,
    slpAmount,
  }

  const baseText = `pensionskostnaderna på konto 7410-7419${manualAdjustment !== 0 ? ` och justeringen på ${kr(manualAdjustment)}` : ''} (${kr(base)})`
  const countedText = `24,26 % av ${baseText} är ${kr(slpOnBase)}.`
    + (slpAlreadyPostedByAccount.length > 0
      ? ` Bokfört under året: ${bookedText(slpAlreadyPostedByAccount, slpAlreadyPosted)}.`
      : '')
    + (slpPostedAtYearEnd !== 0
      ? ` Bokfört i bokslutet: ${bookedText(postedAtYearEndByAccount, slpPostedAtYearEnd)}.`
      : '')
  // The credit not counted, said wherever the step shows the tax.
  const creditWarnings = slpAlreadyPosted < 0
    ? [
      `Särskild löneskatt bokförd under året är ett kreditsaldo: ${bookedText(slpAlreadyPostedByAccount, slpAlreadyPosted)}, `
        + 'till exempel en rättelse av förra årets skatt. '
        + (counted === 0 ? 'Det räknas inte av, så förslaget är 24,26 % av årets pensionskostnader.' : 'Det räknas inte av.'),
    ]
    : []

  if (slpAmount === 0) {
    if (counted === 0) return { proposal: null, completed: null }
    return {
      proposal: null,
      completed: {
        kind: 'sarskild_loneskatt',
        label: LABEL,
        description: withinRounding && gap !== 0
          ? `${countedText} Skillnaden, ${kr(Math.abs(gap))}, är avrundning och föreslås inte.`
          : countedText,
        amount: counted,
        status: 'booked',
        warnings: [
          ...(withinRounding
            ? []
            : [
              `Det bokförda är ${kr(-gap)} mer än 24,26 % av pensionskostnaderna, så inget belopp föreslås. `
                + 'Ingår pensionskostnader från andra konton än 7410-7419 i underlaget kan det stämma, annars behöver den bokförda skatten rättas.',
            ]),
          ...creditWarnings,
        ],
      },
    }
  }

  return {
    proposal: {
      kind: 'sarskild_loneskatt',
      label: LABEL,
      description: counted > 0
        ? `${countedText} Förslaget är skillnaden: debet 7533, kredit 2514.`
        : 'Debet 7533, kredit 2514.',
      amount: slpAmount,
      lines: [
        {
          account_number: '7533',
          debit_amount: slpAmount,
          credit_amount: 0,
          line_description:
            counted > 0
              ? `SLP 24,26 % på ${kr(base)} pensionskostnader, minus ${kr(counted)} redan bokförd SLP`
              : `SLP 24,26 % på ${kr(base)} pensionskostnader`,
        },
        {
          account_number: '2514',
          debit_amount: 0,
          credit_amount: slpAmount,
          line_description: 'Beräknad särskild löneskatt på pensionskostnader',
        },
      ],
      warnings: creditWarnings,
      computation: computation as unknown as Record<string, unknown>,
    },
    completed: null,
  }
}

/** A verifikat as {@link yearEndVerifikat} reads it. */
interface VerifikatLink {
  id: string
  source_type: string | null
  reverses_id: string | null
  correction_of_id: string | null
}

/**
 * The source types a year-end chain runs through: the year_end verifikat, a
 * storno ('storno', linked by reverses_id) and a rättelse ('correction',
 * linked by correction_of_id), as lib/core/bookkeeping/correction-chain.ts
 * reads a chain.
 */
const YEAR_END_CHAIN_SOURCE_TYPES = ['year_end', 'storno', 'correction']

/**
 * The year-end verifikat among `entries`: source_type 'year_end', which this
 * step books its disposition as and which no rättelse changes, unlike the
 * verifikat's text; and the storno or rättelse of one, link by link, whatever
 * accounts each link books. A stornoed posting of this step's counts as
 * nothing and is proposed again; a corrected one counts as what it became.
 */
function yearEndVerifikat(entries: VerifikatLink[]): Set<string> {
  const unique = [...new Map(entries.map((entry) => [entry.id, entry])).values()]
  const chain = new Set(unique.filter((entry) => entry.source_type === 'year_end').map((entry) => entry.id))
  for (let grew = true; grew;) {
    grew = false
    for (const entry of unique) {
      if (chain.has(entry.id)) continue
      if ([entry.reverses_id, entry.correction_of_id].some((id) => id != null && chain.has(id))) {
        chain.add(entry.id)
        grew = true
      }
    }
  }
  return chain
}

/** "3 500 kr (konto 7530: 2 000 kr och konto 7533: 1 500 kr)", or "5 822 kr på konto 7530" for one account. */
function bookedText(byAccount: SlpComputation['slpAlreadyPostedByAccount'], total: number): string {
  if (byAccount.length === 0) return kr(total)
  if (byAccount.length === 1) return `${kr(total)} på konto ${byAccount[0].accountNumber}`
  const parts = byAccount.map((row) => `konto ${row.accountNumber}: ${kr(row.amount)}`)
  return `${kr(total)} (${new Intl.ListFormat('sv', { type: 'conjunction' }).format(parts)})`
}
