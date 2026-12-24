import { createHash } from 'node:crypto'
import type { SupabaseClient } from '@supabase/supabase-js'
import { fetchEntryLines } from '@/lib/bookkeeping/entry-lines'
import { formatVoucher } from '@/lib/bookkeeping/voucher-series-resolver'
import { roundOre, sumOre, truncateToWholeKronor } from '@/lib/money'
import type { TrialBalanceRow } from '@/types'
import type { TaxAdjustmentItem } from '@/lib/reports/tax-adjustments'
import type { Ink2ConfirmedFigure } from './confirmed-figures'
import { EMPTY_INK2_INPUTS, loadInk2Inputs, type Ink2DeclarationInputs } from './inputs'
import { resolvePreviousFiscalPeriod } from '@/lib/core/bookkeeping/period-service'
import { generateTrialBalance } from '@/lib/reports/trial-balance'
import { fileInEtjanstInstead } from './filing-path'
import { isShareSaleAccount, shareSaleRow, type ShareSaleAnswer } from './share-sale-answers'

/**
 * INK2S 4.7 Avyttring av delägarrätter, and 4.8 a and c for a sold andel i
 * handelsbolag, from the books and the company's answer per sale.
 *
 * "Vid punkt 4.7 justerar du det bokförda resultatet av företagets
 * försäljning av aktier och andra delägarrätter så att det skattemässiga
 * resultatet av försäljningen blir korrekt." (SKV 294 utgåva 25, page 29.)
 * Each verifikat that books a result on a share-sale account (BAS 802x,
 * 812x, 822x, 835x; ./share-sale-answers) is one sale, and the company says
 * what it sold (ink2_declaration_inputs.share_sales):
 *
 *   - 4.7 a and b, settled by SKV 294 and filed from the books: "Om
 *     försäljningen resulterat i en bokförd vinst börjar du med att dra bort
 *     den bokförda vinsten vid punkt 4.7 a", "Om försäljningen resulterat i en
 *     förlust börjar du med att lägga till den bokförda förlusten vid punkt
 *     4.7 b", for every sale of aktier and andra delägarrätter;
 *   - 4.7 e and f, a judgement: the taxable vinst is "beräknas ... enligt
 *     reglerna för inkomstslaget kapital" (genomsnittsmetoden or
 *     schablonmetoden), which the books do not hold. So for the sales that
 *     are taxed (kapitalplacering, and näringsbetingade marknadsnoterade
 *     andelar sold within a year) the booked vinst and förlust are the
 *     proposal and the company confirms both. A confirmed amount stands for
 *     what the books held then: once another sale is taxed, one is reversed
 *     or corrected, or earlier years leave another förlust, the proposal
 *     applies again and the file waits for a new confirmation.
 *     Näringsbetingade andelar under the main rule file nothing there:
 *     "fyller sedan i 0 kr i punkt 4.7 e" (SKV 294, Exempel: Försäljning av
 *     näringsbetingade aktier);
 *   - 4.7 f is at most 4.7 e: "Avdragsbegränsningarna innebär att på
 *     blanketten får summan av punkterna 4.7 c till f inte vara negativ", and
 *     the file has no 4.7 c or d (uppskov, blankett N4). The rest of the
 *     förlust "behandlas ... det följande beskattningsåret som en ny
 *     kapitalförlust på delägarrätter" (IL 48 kap. 26 § andra stycket);
 *   - 4.8 a and c for a handelsbolagsandel: "Om det är en handelsbolagsandel
 *     som sålts ska den justeringen inte ske vid denna punkt utan vid punkt
 *     4.8" (SKV 294).
 *
 * Nothing is filed for a sale without an answer, and the file waits for the
 * answers and for 4.7 e and f: filing 4.7 a without 4.7 e would remove a
 * taxable vinst from the taxable result.
 */

/** A verifikat that books a result on a share-sale account, as the books hold it. */
export interface BookedShareSale {
  /** The verifikat's journal entry: the key the company's answer is saved under. */
  entryId: string
  /** Series and number, e.g. "A12"; null for a verifikat without a number. */
  voucher: string | null
  date: string
  description: string
  /** The share-sale accounts the verifikat books its result on. */
  accounts: string[]
  /** The booked result on those accounts, öre, credit-positive: a vinst is above 0. */
  result: number
}

export interface BookedShareSales {
  sales: BookedShareSale[]
  /** The share-sale accounts that moved in the year. */
  accounts: string[]
  /**
   * The year's net on those accounts in the trial balance less what the
   * verifikat read add up to, öre: 0 when the sales explain the accounts.
   */
  unexplained: number
}

export const NO_BOOKED_SHARE_SALES: BookedShareSales = { sales: [], accounts: [], unexplained: 0 }

interface EntryRow {
  id: string
  voucher_series: string | null
  voucher_number: number | null
  entry_date: string
  description: string | null
  status: string
  reverses_id: string | null
}

interface SaleLine {
  account_number: string
  debit_amount: number | string | null
  credit_amount: number | string | null
  journal_entries: EntryRow
}

function moved(row: TrialBalanceRow): boolean {
  return (Number(row.period_debit) || 0) !== 0 || (Number(row.period_credit) || 0) !== 0
}

/**
 * The year's sales, read from the same verifikat as the trial balance the
 * INK2 reads its resultaträkning from (`preClosingRows`, closing mode
 * 'exclude-final'): posted and reversed verifikat of the räkenskapsår, less
 * the resultatavslut (result_closing_entry_ids) and the opening balance. A
 * storno and the verifikat it reverses, both in the year, cancel and are no
 * sale. Reads nothing when no share-sale account moved.
 */
export async function loadBookedShareSales(
  supabase: SupabaseClient,
  companyId: string,
  period: { id: string; opening_balance_entry_id?: string | null },
  preClosingRows: readonly TrialBalanceRow[],
): Promise<BookedShareSales> {
  const movedRows = preClosingRows.filter((row) => isShareSaleAccount(row.account_number) && moved(row))
  if (movedRows.length === 0) return NO_BOOKED_SHARE_SALES
  const accounts = [...new Set(movedRows.map((row) => row.account_number))].sort()
  const ledgerNet = sumOre(movedRows.map((row) => (Number(row.period_credit) || 0) - (Number(row.period_debit) || 0)))

  const { data: closingIds, error } = await supabase.rpc('result_closing_entry_ids', {
    p_company_id: companyId,
    p_fiscal_period_id: period.id,
  })
  if (error) throw new Error(`result_closing_entry_ids failed: ${error.message}`)
  const excluded = new Set<string>(Array.isArray(closingIds) ? closingIds.map(String) : [])
  if (period.opening_balance_entry_id) excluded.add(period.opening_balance_entry_id)

  const lines = await fetchEntryLines<SaleLine>({
    supabase,
    entryColumns: 'id, voucher_series, voucher_number, entry_date, description, status, reverses_id',
    lineColumns: 'account_number, debit_amount, credit_amount',
    filterEntries: (query) =>
      query.eq('company_id', companyId).eq('fiscal_period_id', period.id).in('status', ['posted', 'reversed']),
    filterLines: (query) => query.in('account_number', accounts),
  })

  const byEntry = new Map<string, { entry: EntryRow; amounts: number[]; accounts: Set<string> }>()
  for (const line of lines) {
    const entry = line.journal_entries
    if (!entry || excluded.has(entry.id)) continue
    const group = byEntry.get(entry.id) ?? { entry, amounts: [], accounts: new Set<string>() }
    group.amounts.push((Number(line.credit_amount) || 0) - (Number(line.debit_amount) || 0))
    group.accounts.add(line.account_number)
    byEntry.set(entry.id, group)
  }
  const readNet = sumOre([...byEntry.values()].flatMap((group) => group.amounts))

  // A storno mirrors every line of the verifikat it reverses (storno-service),
  // so a pair inside the year nets to nothing on these accounts.
  const cancelled = new Set<string>()
  for (const { entry } of byEntry.values()) {
    if (entry.reverses_id && byEntry.has(entry.reverses_id)) {
      cancelled.add(entry.id)
      cancelled.add(entry.reverses_id)
    }
  }

  const sales: BookedShareSale[] = []
  for (const { entry, amounts, accounts: saleAccounts } of byEntry.values()) {
    if (cancelled.has(entry.id)) continue
    const result = sumOre(amounts)
    if (result === 0) continue
    sales.push({
      entryId: entry.id,
      voucher: entry.voucher_number ? formatVoucher(entry) : null,
      date: entry.entry_date,
      description: entry.description ?? '',
      accounts: [...saleAccounts].sort(),
      result,
    })
  }
  sales.sort((a, b) => a.date.localeCompare(b.date) || (a.voucher ?? '').localeCompare(b.voucher ?? '', 'sv', { numeric: true }))
  return { sales, accounts, unexplained: roundOre(ledgerNet - readNet) }
}

/** A sale with the company's answer. */
export interface Ink2ShareSale extends BookedShareSale {
  answer: ShareSaleAnswer | null
}

/** The share sales part of the declaration: the INK2 page asks the questions from it. */
export interface Ink2ShareSales {
  sales: Ink2ShareSale[]
  /** 4.7 e and 4.7 f to confirm, when a sale is taxed; empty otherwise. */
  figures: Ink2ConfirmedFigure[]
  /**
   * The förlust on the taxed sales that 4.7 f does not deduct because the
   * year's vinst is used up, whole kronor: IL 48 kap. 26 § carries it to the
   * following beskattningsår.
   */
  lossNotDeducted: number
}

/** The INK2S fields the share sales file, whole kronor. */
export interface ShareSaleRutor {
  /** 4.7 a Bokförd vinst. */
  '7755': number
  /** 4.7 b Bokförd förlust. */
  '7656': number
  /** 4.7 e Kapitalvinst för beskattningsåret. */
  '7658': number
  /** 4.7 f Kapitalförlust som ska dras av, never above 4.7 e. */
  '7757': number
  /** 4.8 a Bokförd intäkt/vinst (a sold handelsbolagsandel). */
  '7758': number
  /** 4.8 c Bokförd kostnad/förlust (a sold handelsbolagsandel). */
  '7660': number
}

export const NO_SHARE_SALE_RUTOR: ShareSaleRutor = { '7755': 0, '7656': 0, '7658': 0, '7757': 0, '7758': 0, '7660': 0 }

/** What the bokslut has that a sale may already sit in, and what an answer can make taxable. */
export interface ShareSaleContext {
  /** The manual "Ytterligare ej avdragsgilla kostnader" (4.3c) and "Ej skattepliktiga intäkter" (4.5c) saved for the year, öre. */
  manualAdjustments: number
  /** The dividends filed as not taxable on 4.5b, öre. */
  dividends: number
}

/**
 * What the year's tax adjustments hold that the share sales' warnings read:
 * the manual 4.3c and 4.5c (a sale entered there counts twice) and the 4.5b
 * dividends. The declaration and the bokslut read it the same way.
 */
export function shareSaleContextFrom(adjustments: { items?: readonly TaxAdjustmentItem[]; dividends?: number }): ShareSaleContext {
  return {
    manualAdjustments: sumOre(
      (adjustments.items ?? [])
        .filter((item) => item.source === 'manual' && item.included && item.adjustmentType !== 'deficit_carryforward')
        .map((item) => item.amount),
    ),
    dividends: adjustments.dividends ?? 0,
  }
}

/**
 * How the share sales move the taxable result (4.15 less 4.16), whole
 * kronor: 4.7 a and 4.8 a minus, 4.7 b and 4.8 c plus, 4.7 e plus, 4.7 f
 * minus. The declaration and the bokslut's bolagsskatt add the same figure.
 */
export function shareSaleTaxEffect(rutor: ShareSaleRutor): number {
  return -rutor['7755'] + rutor['7656'] + rutor['7658'] - rutor['7757'] - rutor['7758'] + rutor['7660']
}

/**
 * Why a 4.7 f above 4.7 e is refused; null when it is not. A förlust is
 * deducted against the year's vinst and no further (IL 48 kap. 26 §), so the
 * form counts 4.7 e until the figure is changed, and so does everything that
 * reads it: the bokslut's tax, the estimate of what is left to pay, next
 * year's underskott. Only a returned uppskov (4.7 d), which Accounted does not
 * hold, makes room for more; it and the förlust against it take each other
 * out in the tax. The confirmed figure still says what was deducted, so
 * `saved` is what next year gets while it stands.
 */
function lossAboveGain(e: number, f: number, saved: number): string | null {
  if (f <= e) return null
  return `Punkt 4.7 f (${f} kr) är större än punkt 4.7 e (${e} kr). "Avdragsbegränsningarna innebär att på blanketten får summan av punkterna 4.7 c till f inte vara negativ" (SKV 294), och Accounted har inga belopp vid punkt 4.7 c och d. Deklarationen och bolagsskatten räknar därför med ${e} kr vid punkt 4.7 f. Ändra beloppet till högst ${e} kr under Försäljning av aktier och andelar, så sparas förlusten som inte dras av till nästa år: med ${f} kr sparas ${saved} kr. Har företaget ett återfört uppskov (punkt 4.7 d) som resten av förlusten dras av mot, låt beloppet stå: resten och lika mycket av uppskovet tar ut varandra i skatten. Är uppskovet större beskattas skillnaden, och den skatten räknar Accounted inte med. ${fileInEtjanstInstead(`uppskovet i punkt 4.7 d och ${f} kr i punkt 4.7 f`)}`
}

const VOUCHERS_NAMED = 5

/** An öre amount in a Swedish sentence: 125,50. */
const KRONOR_WITH_ORE = new Intl.NumberFormat('sv-SE', { minimumFractionDigits: 2, maximumFractionDigits: 2 })

/** "A12, A14 och 3 till": the vouchers a message names. */
function voucherList(sales: readonly BookedShareSale[]): string {
  const names = sales.map((sale) => sale.voucher ?? sale.date)
  if (names.length <= VOUCHERS_NAMED) return new Intl.ListFormat('sv', { type: 'conjunction' }).format(names)
  return `${names.slice(0, VOUCHERS_NAMED).join(', ')} och ${names.length - VOUCHERS_NAMED} till`
}

/**
 * What 4.7 e and f are confirmed for, as a text to compare: which sales are
 * taxed, what each of them booked, and the förlust earlier years left.
 */
export function taxedSalesBasis(taxedSales: readonly BookedShareSale[], lossBroughtForward: number): string {
  const sales = taxedSales.map((sale) => `${sale.entryId} ${sale.result}`).sort()
  return createHash('sha256').update([lossBroughtForward, ...sales].join('\n')).digest('hex')
}

/** The amount the company confirmed at 4.7 e or f, or null: none is, or it was confirmed for another `basis`. */
function confirmedAmount(
  { fieldValues, confirmedAgainst }: Pick<Ink2DeclarationInputs, 'fieldValues' | 'confirmedAgainst'>,
  code: '7658' | '7757',
  basis: string,
): number | null {
  const value = fieldValues[code]
  return typeof value === 'number' && confirmedAgainst[code] === basis ? value : null
}

/** The booked vinst (above 0) or förlust (below 0) of the sales whose answer files on `row`, öre. */
function bookedOn(sales: readonly Ink2ShareSale[], row: ReturnType<typeof shareSaleRow>, sign: 1 | -1): number {
  return sumOre(
    sales
      .filter((sale) => sale.answer !== null && shareSaleRow(sale.answer) === row && Math.sign(sale.result) === sign)
      .map((sale) => sign * sale.result),
  )
}

const E_GUIDANCE =
  'Här tar företaget upp så stor del av vinsten som är skattepliktig enligt de regler som beskrivs på sidan 10-11. (SKV 294, punkt 4.7 e.) Det skattemässiga resultatet beräknas emellertid enligt reglerna för inkomstslaget kapital. Det innebär att det beräknas antingen enligt genomsnittsmetoden, d.v.s. som skillnaden mellan försäljningspriset och det genomsnittliga omkostnadsbeloppet, eller enligt schablonmetoden. Schablonmetoden kan endast användas för marknadsnoterade aktier. (SKV 294.) Förslaget är den bokförda vinsten på de försäljningar som beskattas.'

const F_GUIDANCE =
  'Den förlust som är skattemässigt avdragsgill dras av vid punkt 4.7 f. Avdragsbegränsningarna innebär att på blanketten får summan av punkterna 4.7 c till f inte vara negativ. Den del av förlusten som inte får dras av i år sparas och kan utnyttjas mot vinster som uppstått vid försäljning av aktier och andra delägarrätter kommande år. (SKV 294, punkt 4.7 f.) En förlust som ett annat företag i koncernen har överlåtit dras också av här: "En sådan övertagen förlust dras av vid punkt 4.7 f" (SKV 294). Förslaget är den bokförda förlusten på de försäljningar som beskattas och den förlust tidigare räkenskapsår i Accounted inte drog av, högst punkt 4.7 e: SRU-filen har inga belopp vid punkt 4.7 c och d (uppskov enligt blankett N4).'

/**
 * The share sales with their answers, the INK2S fields they file, and why the
 * file waits (blockers) or what the company should know (warnings).
 */
export function ink2ShareSales(
  booked: BookedShareSales,
  inputs: Ink2DeclarationInputs,
  context: ShareSaleContext,
  /**
   * The förlust on delägarrätter earlier years did not deduct, whole kronor:
   * "behandlas den det följande beskattningsåret som en ny kapitalförlust på
   * delägarrätter" (IL 48 kap. 26 § andra stycket), so it joins the year's
   * 4.7 f proposal (loadShareLossBroughtForward).
   */
  lossBroughtForward = 0,
): {
  shareSales: Ink2ShareSales
  rutor: ShareSaleRutor
  blockers: string[]
  /** The blocker the bokslut says too (lossAboveGain): its tax counts the same 4.7 f. */
  refusedLoss: string | null
  warnings: string[]
} {
  const sales: Ink2ShareSale[] = booked.sales.map((sale) => ({ ...sale, answer: inputs.shareSales[sale.entryId] ?? null }))
  const blockers: string[] = []
  const warnings: string[] = []
  const accounts = booked.accounts.join(', ')

  if (booked.unexplained !== 0) {
    blockers.push(
      `Verifikaten på konto ${accounts} summerar inte till kontonas resultat för året (skillnad ${KRONOR_WITH_ORE.format(booked.unexplained)} kr), så punkt 4.7 Avyttring av delägarrätter kan inte räknas fram ur bokföringen. Kontrollera bokföringen på kontona innan deklarationen lämnas.`,
    )
  }

  const unanswered = sales.filter((sale) => sale.answer === null)
  if (unanswered.length > 0) {
    blockers.push(
      `Punkt 4.7 Avyttring av delägarrätter: bokföringen visar ${unanswered.length === 1 ? 'en försäljning' : `${unanswered.length} försäljningar`} på konto ${accounts} där det inte är angivet vad som såldes (verifikat ${voucherList(unanswered)}). Skatteverket beskattar försäljningen efter vad som sålts: vinster på näringsbetingade aktier tas inte upp och förluster dras inte av, vinster på kapitalplaceringsaktier tas upp och förluster dras bara av mot vinster på delägarrätter (SKV 294). Ange vad som såldes för varje försäljning under Försäljning av aktier och andelar, så kan SRU-filen skapas.`,
    )
  }

  const rutor: ShareSaleRutor = {
    '7755': truncateToWholeKronor(roundOre(bookedOn(sales, '4.7', 1) + bookedOn(sales, '4.7-taxed', 1))),
    '7656': truncateToWholeKronor(roundOre(bookedOn(sales, '4.7', -1) + bookedOn(sales, '4.7-taxed', -1))),
    '7658': 0,
    '7757': 0,
    '7758': truncateToWholeKronor(bookedOn(sales, '4.8', 1)),
    '7660': truncateToWholeKronor(bookedOn(sales, '4.8', -1)),
  }

  const taxedSales = sales.filter((sale) => sale.answer !== null && shareSaleRow(sale.answer) === '4.7-taxed')
  const figures: Ink2ConfirmedFigure[] = []
  // Without a taxed sale nothing is deducted at 4.7 f, so what came in goes on.
  let lossNotDeducted = lossBroughtForward
  let refusedLoss: string | null = null
  if (taxedSales.length > 0) {
    const taxedAccounts = [...new Set(taxedSales.flatMap((sale) => sale.accounts))].sort()
    const bookedGain = truncateToWholeKronor(bookedOn(sales, '4.7-taxed', 1))
    const bookedLoss = truncateToWholeKronor(bookedOn(sales, '4.7-taxed', -1))
    // The sales as booked, and not the proposals: 4.7 f's follows a typed
    // 4.7 e, and is capped by it.
    const basis = taxedSalesBasis(taxedSales, lossBroughtForward)
    const eConfirmed = confirmedAmount(inputs, '7658', basis)
    const fConfirmed = confirmedAmount(inputs, '7757', basis)
    const e = eConfirmed ?? bookedGain
    const fProposal = Math.min(bookedLoss + lossBroughtForward, e)
    const f = fConfirmed ?? fProposal
    rutor['7658'] = e
    rutor['7757'] = Math.min(f, e)
    figures.push(
      {
        code: '7658',
        blankett: 'INK2S',
        ruta: '4.7 e',
        label: 'Kapitalvinst för beskattningsåret',
        guidance: E_GUIDANCE,
        proposal: bookedGain,
        accounts: taxedAccounts,
        assets: [],
        withoutPlan: [],
        confirmed: eConfirmed,
        basis,
      },
      {
        code: '7757',
        blankett: 'INK2S',
        ruta: '4.7 f',
        label: 'Kapitalförlust som ska dras av',
        guidance: F_GUIDANCE,
        proposal: fProposal,
        accounts: taxedAccounts,
        assets: [],
        withoutPlan: [],
        confirmed: fConfirmed,
        basis,
      },
    )
    if (eConfirmed === null || fConfirmed === null) {
      blockers.push(
        `Punkt 4.7 e Kapitalvinst för beskattningsåret och 4.7 f Kapitalförlust som ska dras av är inte bekräftade. Bokföringen ger ${bookedGain} kr och ${fProposal} kr för de försäljningar som beskattas, men det skattemässiga resultatet beräknas enligt reglerna för inkomstslaget kapital (SKV 294). Bekräfta eller ändra beloppen under Försäljning av aktier och andelar, så kan SRU-filen skapas.`,
      )
    }
    // A 4.7 f below 4.7 e is all there was to deduct: the vinst had room for
    // more, so nothing is left that could not be deducted.
    lossNotDeducted = f < e ? 0 : Math.max(0, bookedLoss + lossBroughtForward - f)
    refusedLoss = lossAboveGain(e, f, lossNotDeducted)
    if (refusedLoss) blockers.push(refusedLoss)
    if (lossBroughtForward > 0) {
      warnings.push(
        `Förslaget till punkt 4.7 f räknar med ${lossBroughtForward} kr förlust på delägarrätter som tidigare räkenskapsår i Accounted inte drog av: den "behandlas ... det följande beskattningsåret som en ny kapitalförlust på delägarrätter" (IL 48 kap. 26 §) och kan utnyttjas mot vinster på delägarrätter kommande år (SKV 294). Stämmer beloppet inte med företagets sparade förlust, ändra punkt 4.7 f.`,
      )
    }
    if (f < fProposal) {
      warnings.push(
        `Punkt 4.7 f är ${f} kr, men ${fProposal} kr av förlusten på delägarrätter ryms mot punkt 4.7 e. Då räknas ${f} kr som hela den avdragsgilla förlusten, och inget sparas till nästa år: det gör bara det som "inte kan dras av" mot årets vinster (IL 48 kap. 26 §). Är den avdragsgilla förlusten större, ändra punkt 4.7 f. Har företaget begärt uppskov med en del av vinsten (punkt 4.7 c) ryms mindre, men uppskovet räknar Accounted inte med, varken i skatten eller i förlusten som sparas: för själv in resten av förlusten vid punkt 4.7 f ett år när företaget har en vinst att dra av den mot. ${fileInEtjanstInstead('uppskovet i punkt 4.7 c')}`,
      )
    }
    if (lossNotDeducted > 0) {
      warnings.push(
        `${lossNotDeducted} kr av förlusten på delägarrätter dras inte av i år. "Till den del en förlust inte kan dras av enligt första stycket behandlas den det följande beskattningsåret som en ny kapitalförlust på delägarrätter hos den juridiska person som haft förlusten" (IL 48 kap. 26 §): spara beloppet till nästa års deklaration.`,
      )
    }
  }

  const partnershipSales = sales.filter((sale) => sale.answer === 'handelsbolagsandel')
  if (partnershipSales.length > 0) {
    warnings.push(
      `Verifikat ${voucherList(partnershipSales)} är en såld andel i ett handelsbolag: den bokförda vinsten läggs tillbaka vid punkt 4.8 a och en bokförd förlust vid punkt 4.8 c (SKV 294). Handelsbolagets resultat tas upp vid punkt 4.8 b eller d från bilaga N3B, som SRU-filen inte har. ${fileInEtjanstInstead('bilaga N3B')}`,
    )
  }

  const withinAYear = sales.filter((sale) => sale.answer === 'naringsbetingad_inom_ett_ar')
  if (withinAYear.length > 0 && context.dividends > 0) {
    warnings.push(
      `Verifikat ${voucherList(withinAYear)} är näringsbetingade, marknadsnoterade andelar sålda inom ett år, och utdelning tas upp som ej skattepliktig vid punkt 4.5b. "Utdelning på en marknadsnoterad andel ska tas upp, om andelen avyttras eller upphör att vara näringsbetingad inom ett år från det att andelen blivit näringsbetingad hos innehavaren" (IL 24 kap. 40 §): kontrollera utdelningen på de sålda andelarna i bokslutets skattemässiga justeringar.`,
    )
  }

  const adjusted = sales.some((sale) => sale.answer !== null && shareSaleRow(sale.answer) !== null)
  if (adjusted && context.manualAdjustments > 0) {
    warnings.push(
      'Bokslutets skattemässiga justeringar har belopp under Ytterligare ej avdragsgilla kostnader eller Ej skattepliktiga intäkter (punkt 4.3c och 4.5c). Är en försäljning av aktier eller andelar medräknad där, ta bort den: punkterna 4.7 och 4.8 justerar nu den bokförda vinsten och förlusten, så annars räknas den två gånger.',
    )
  }

  return { shareSales: { sales, figures, lossNotDeducted }, rutor, blockers, refusedLoss, warnings }
}

/**
 * The share sales as the bokslut's tax reads them, before the declaration
 * exists: the same sales, answers and 4.7 e and f (a proposal where none is
 * confirmed) the declaration files, so the bolagsskatt booked on 8910 is the
 * tax on the 1.1 the declaration will carry. Reads nothing more when no
 * share-sale account moved in `preClosingRows` (the 'exclude-final' trial
 * balance).
 */
export async function loadShareSalesForTax(
  supabase: SupabaseClient,
  companyId: string,
  period: { id: string; period_start: string; previous_period_id?: string | null; opening_balance_entry_id?: string | null },
  preClosingRows: readonly TrialBalanceRow[],
  context: ShareSaleContext,
): Promise<{ taxEffect: number; shareSales: Ink2ShareSales; unanswered: number; warnings: string[] }> {
  const booked = await loadBookedShareSales(supabase, companyId, period, preClosingRows)
  if (booked.sales.length === 0) {
    return { taxEffect: 0, shareSales: { sales: [], figures: [], lossNotDeducted: 0 }, unanswered: 0, warnings: [] }
  }
  const inputs = await loadInk2Inputs(supabase, companyId, period.id)
  const lossBroughtForward = hasTaxedShareSale(booked, inputs.shareSales)
    ? await loadShareLossBroughtForward(supabase, companyId, period)
    : 0
  const result = ink2ShareSales(booked, inputs, context, lossBroughtForward)
  return {
    taxEffect: shareSaleTaxEffect(result.rutor),
    shareSales: result.shareSales,
    unanswered: result.shareSales.sales.filter((sale) => sale.answer === null).length,
    warnings: result.refusedLoss ? [result.refusedLoss, ...result.warnings] : result.warnings,
  }
}

/** Whether a sale is taxed (kapitalplacering, or a listed näringsbetingad andel within a year): only then is 4.7 f asked. */
export function hasTaxedShareSale(booked: BookedShareSales, answers: Readonly<Record<string, ShareSaleAnswer>>): boolean {
  return booked.sales.some((sale) => {
    const answer = answers[sale.entryId]
    return answer !== undefined && shareSaleRow(answer) === '4.7-taxed'
  })
}

const NO_CONTEXT: ShareSaleContext = { manualAdjustments: 0, dividends: 0 }

/**
 * The förlust on delägarrätter carried through `years`, oldest first: each
 * year deducts at 4.7 f what its taxed vinst allows, and the rest is the next
 * year's "ny kapitalförlust på delägarrätter" (IL 48 kap. 26 § andra
 * stycket). A year with no taxed sale passes on what it received. Whole
 * kronor.
 */
export function carryShareLossForward(
  years: ReadonlyArray<{ booked: BookedShareSales; inputs: Ink2DeclarationInputs }>,
): number {
  let carried = 0
  for (const { booked, inputs } of years) {
    carried = ink2ShareSales(booked, inputs, NO_CONTEXT, carried).shareSales.lossNotDeducted
  }
  return carried
}

/** How many earlier räkenskapsår the brought-forward förlust is read through. */
const LOSS_YEARS_READ = 10

/**
 * The förlust on delägarrätter brought into the year from the earlier
 * räkenskapsår in Accounted (adjacent years, at most LOSS_YEARS_READ):
 * each year's sales, answers and 4.7 f (its proposal where none is
 * confirmed), carried forward with carryShareLossForward. A year before the
 * books came to Accounted ends the walk; one that cannot be read fails it: a
 * förlust left out would book too high a bolagsskatt and ask for a confirmed
 * 4.7 f again.
 */
export async function loadShareLossBroughtForward(
  supabase: SupabaseClient,
  companyId: string,
  period: { period_start: string; previous_period_id?: string | null },
): Promise<number> {
  type EarlierYear = { id: string; period_start: string; period_end: string; previous_period_id: string | null; opening_balance_entry_id: string | null }
  const years: Array<{ booked: BookedShareSales; inputs: Ink2DeclarationInputs }> = []
  let anchor = { period_start: period.period_start, previous_period_id: period.previous_period_id ?? null }
  for (let read = 0; read < LOSS_YEARS_READ; read++) {
    const earlier = await resolvePreviousFiscalPeriod<EarlierYear>(
      supabase,
      companyId,
      anchor,
      'id, period_start, period_end, previous_period_id, opening_balance_entry_id',
    )
    if (!earlier) break
    const { rows } = await generateTrialBalance(supabase, companyId, earlier.id, { closingEntry: 'exclude-final' })
    const booked = await loadBookedShareSales(supabase, companyId, earlier, rows)
    const inputs = booked.sales.length > 0 ? await loadInk2Inputs(supabase, companyId, earlier.id) : EMPTY_INK2_INPUTS
    years.push({ booked, inputs })
    anchor = { period_start: earlier.period_start, previous_period_id: earlier.previous_period_id }
  }
  return carryShareLossForward(years.reverse())
}
