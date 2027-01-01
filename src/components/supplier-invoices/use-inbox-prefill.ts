'use client'

import { useState, useEffect, useCallback, useMemo, useRef } from 'react'
import { useLocale, useTranslations } from 'next-intl'
import type { UseFormGetValues, UseFormReset, UseFormSetValue } from 'react-hook-form'
import { getErrorMessage, type ErrorLocale } from '@/lib/errors/get-error-message'
import { accountNameForRow } from '@/lib/bookkeeping/account-descriptions'
import {
  invoiceAmountOfRows,
  statedPeriodAccrual,
  statedServicePeriod,
  type StatedPeriodAccrual,
} from '@/lib/bookkeeping/accruals/stated-period'
import { K2_ACCRUAL_THRESHOLD_SEK } from '@/components/bookkeeping/accrual-k2-hint'
import type { SupplierInvoiceFormData, SupplierInvoiceLineItem } from '@/lib/supplier-invoices/form-payload'
import { readingAsCredit } from '@/lib/supplier-invoices/credit-reading'
import {
  accountForRowsPutAgain,
  accountOfReading,
  opensOnInvoiceLines,
  rowsFromReading,
  rowsStandAsPut,
  type ReadingRow,
  type ReadingRows,
} from '@/lib/supplier-invoices/reading-rows'
import { reverseChargeRateDefault } from '@/lib/supplier-invoices/reverse-charge-rate'
import { findSupplierByIdentity, supplierIdentityFrom } from '@/lib/suppliers/match-supplier'
import { isForeignSupplierType } from '@/lib/vat/supplier-invoice-line-checks'
import type { Supplier, InvoiceExtractionResult } from '@/types'

export interface InboxItemData {
  id: string
  extracted_data: InvoiceExtractionResult | null
  matched_supplier_id: string | null
  document_id: string | null
  /**
   * The accounts the invoice's words move, to where (the item read's
   * account_by_words, lib/categories/invoice-words-account.ts): a supplier
   * card's one account yields to what the lines name.
   */
  account_by_words?: Readonly<Record<string, string>> | null
}

/** The accounts one item's words move (its account_by_words), kept with the item that read them. */
export interface WordsAccounts {
  itemId: string
  moved: Readonly<Record<string, string>>
}

/**
 * The account a supplier or history fill puts on the rows: `given`, unless
 * the words of the item still on the form move it. A table another item
 * read (an underlag removed since, or one whose reading is still on its way)
 * moves nothing.
 */
export function accountAfterInvoiceWords(
  given: string,
  words: WordsAccounts | null,
  attachedItemId: string | null | undefined,
): string {
  return (attachedItemId && words?.itemId === attachedItemId ? words.moved[given] : undefined) ?? given
}

interface UseInboxPrefillParams {
  inboxItemId: string | null
  suppliersLoaded: boolean
  suppliers: Supplier[]
  /** Reads the supplier list again. Called when no card in it is the one a reading names. */
  refreshSuppliers?: () => Promise<unknown>
  setValue: UseFormSetValue<SupplierInvoiceFormData>
  /**
   * Replaces the kontering rows with the reading's. `filledNet` is the amount
   * of a single row the total-first fill owns (it follows Fakturabelopp, Moms
   * and the sats), null for rows that stand as read.
   */
  replace: (items: SupplierInvoiceLineItem[], filledNet: number | null) => void
  reset: UseFormReset<SupplierInvoiceFormData>
  getValues: UseFormGetValues<SupplierInvoiceFormData>
  t: ReturnType<typeof useTranslations>
  /** Called for each scalar form field the extraction filled (settle tint hosts). */
  onFieldPrefilled?: (field: string) => void
  /**
   * The total the document bills (its Att betala), for the editor's
   * Fakturabelopp: what switches öresavrundning on when the lines' total
   * rounds to it. Every arrival path gets it, the inbox item as well as the
   * upload (crm#1595).
   */
  onInvoiceTotal?: (total: number) => void
  /**
   * The moms the document states, for the editor's Moms field beside
   * Fakturabelopp; null clears a figure an earlier reading left there.
   */
  onInvoiceVat?: (vat: number | null) => void
  /**
   * The cost account a row of the reading starts on when its read lines name
   * none (the Inkorg's booking plan: the account of what was bought).
   * Without it such a row's account stays empty for the person or the
   * supplier default.
   */
  prefillAccount?: string | null
  /** The item is a credit note registered on its own: its amounts go in below zero (readingAsCredit). */
  asCredit?: boolean
  /**
   * Whether the company is momsregistrerad: one that is not books the
   * invoice's whole total as the cost (rowsFromReading). True under a VAT
   * registration in another country, where the VAT is deducted.
   */
  vatRegistered?: boolean
  /**
   * Whether the form stands under reverse charge, as watched: the reading's
   * rows are proposed for it, and again when it is switched after the
   * reading (a foreign supplier picked later switches it on). Under a VAT
   * registration in another country: whether the company owes the VAT itself.
   */
  reverseCharge?: boolean
  /** The rates of the country the purchase is reported in, as fractions; null for Sweden. Keep the array stable. */
  ratesAbroad?: readonly number[] | null
  /**
   * The kontering rows on screen, as watched: the reading's other rows are
   * offered only while these are still exactly what the reading put there.
   */
  items?: SupplierInvoiceLineItem[]
  /** The company's own chart: names a row whose read lines had no text. */
  accounts?: AccountChart
  /**
   * The accrual limit for the fiscal year an invoice date is booked in
   * (K2 7 000 kr from a year starting 2026, 5 000 kr before; null under K3,
   * which has none): an invoice below it does not open its periodisering on
   * its own.
   */
  accrualThresholdFor?: (invoiceDate: string | null) => number | null
}

type AccountChart = NonNullable<Parameters<typeof accountNameForRow>[1]>

const NO_ROWS: SupplierInvoiceLineItem[] = []
const NO_ACCOUNTS: AccountChart = []

/** How the editor treats the invoice a reading describes: decides its rows (rowsFromReading). */
interface ReadingTreatment {
  vatRegistered: boolean
  reverseCharge: boolean
  /** Under a VAT registration in another country: its rates. */
  ratesAbroad?: readonly number[] | null
}

const sameTreatment = (a: ReadingTreatment, b: ReadingTreatment) =>
  a.vatRegistered === b.vatRegistered &&
  a.reverseCharge === b.reverseCharge &&
  (a.ratesAbroad ?? []).join() === (b.ratesAbroad ?? []).join()

/**
 * Whether the declaration reads the cost lines themselves, so none of them
 * can be spread: Swedish omvänd betalningsskyldighet. Another country's
 * return is read off the registration's VAT accounts.
 */
const costIsVatBasis = (treatment: ReadingTreatment) => treatment.reverseCharge && !treatment.ratesAbroad

interface ReadingRowsOptions {
  /** The accrual limit for an invoice date (UseInboxPrefillParams.accrualThresholdFor). */
  thresholdFor: UseInboxPrefillParams['accrualThresholdFor']
  /** The account each row starts on. */
  accountFor: (row: ReadingRow, index: number) => string
  /** The company's own chart, for the text of a row whose read lines had none. */
  chart: AccountChart
}

/**
 * The form rows for the rows a reading proposes: each on its account, a row
 * whose read lines had no text named after that account, and the
 * periodisering the document's stated service period gives it
 * (lib/bookkeeping/accruals/stated-period.ts, the rule every door suggests
 * it by): the user sees the panel and can remove it before booking. The
 * limit is measured on the invoice, the rows together, so the rows carry it
 * alike whether the reading opens summed per sats or on its own lines. The
 * accounting method is the editor's own to gate (canUseAccrual).
 * Under reverse charge each row carries its default reverse-charge sats
 * (reverseChargeRateDefault), the one the editor gives a row on screen when
 * reverse charge is switched on: the same sats whichever came first.
 */
function formRowsOf(
  rows: ReadingRow[],
  extracted: InvoiceExtractionResult,
  treatment: ReadingTreatment,
  { thresholdFor, accountFor, chart }: ReadingRowsOptions,
): SupplierInvoiceLineItem[] {
  // AI-extracted values are untrusted input: only two ISO dates in order
  // reach form state (and later the API).
  const period = statedServicePeriod(extracted.invoice?.servicePeriodStart, extracted.invoice?.servicePeriodEnd)
  const terms = {
    reverseCharge: costIsVatBasis(treatment),
    accountingMethod: null,
    thresholdSek: thresholdFor ? thresholdFor(extracted.invoice?.invoiceDate ?? null) : K2_ACCRUAL_THRESHOLD_SEK,
    invoiceAmount: invoiceAmountOfRows(rows.map((row) => row.amount)),
    invoiceDate: extracted.invoice?.invoiceDate,
    currency: extracted.invoice?.currency,
  }
  return rows.map((row, index) => {
    const { amount } = row
    const account = accountFor(row, index)
    // No account yet: generic 1790, or 2990 when the stated period lies
    // wholly before the invoice month (upplupen kostnad).
    const accrual = statedPeriodAccrual(period, terms, { amount, account })
    return {
      description: row.description || accountNameForRow(account, chart),
      amount,
      // The AI extraction never suggests an account (nulled at parse
      // time) and a silent default misbooks: the account the read lines
      // name (a person's or an agent's, ReadingRow.account), else the
      // account of what was bought in the Inkorg's plan, else empty so the
      // person (or the supplier default) makes the call.
      account_number: account,
      // The sats as the reading proposes it. For icke momsregistrerade
      // the rows arrive with their moms already in the cost, at 0 %,
      // except under reverse charge: there they keep the sats they were
      // read with, and the editor's zeroing effect grosses them up by it,
      // as it does on main.
      vat_rate: row.vat_rate,
      accrual_period_start: accrual?.accrual_period_start,
      accrual_period_end: accrual?.accrual_period_end,
      accrual_balance_account: accrual?.accrual_balance_account,
      ...(treatment.reverseCharge
        ? { reverse_charge_rate: reverseChargeRateDefault(row.vat_rate, treatment.ratesAbroad) }
        : {}),
    }
  })
}

/**
 * The form rows a reading puts in the editor under a treatment: its own
 * lines when `split` is asked for and the reading offers them, else the rows
 * it opens with. `lineCount` is null when the reading offers no split.
 * `proposed` is rowsFromReading for this reading and treatment, for a caller
 * that already holds it.
 */
export function readingFormRows(
  extracted: InvoiceExtractionResult,
  treatment: ReadingTreatment,
  split: boolean,
  options: ReadingRowsOptions,
  proposed: ReadingRows = rowsFromReading(extracted, treatment),
) {
  const lines = split ? proposed.invoiceRows : null
  return {
    rows: formRowsOf(lines ?? proposed.rows, extracted, treatment, options),
    filledNet: lines ? null : proposed.filledNet,
    split: lines != null,
    lineCount: proposed.invoiceRows?.length ?? null,
  }
}

/**
 * The periodisering the editor's own first row takes from a reading that
 * proposes no rows (an invoice read without lines): that row is the whole
 * invoice, on the net the total-first fill gives it, so the stated period
 * goes on it by the rule the reading's own rows get theirs by
 * (lib/bookkeeping/accruals/stated-period.ts), measured as the form stands:
 * its invoice date, its currency and its rate. Null where the reading
 * proposes rows of its own (they carry theirs) and where the rule gives
 * none. The accounting method is the editor's own to gate (canUseAccrual).
 */
export function ownRowAccrual(
  extracted: InvoiceExtractionResult | null | undefined,
  treatment: ReadingTreatment,
  row: { amount: number; account: string },
  form: {
    invoiceDate: string | null | undefined
    currency: string | null | undefined
    /** SEK per unit of `currency`, when the form has one. */
    exchangeRate?: number | null
    /** The accrual limit for the form's invoice date; null under K3. */
    thresholdSek: number | null
  },
): StatedPeriodAccrual | null {
  if (!extracted || rowsFromReading(extracted, treatment).rows.length > 0) return null
  const period = statedServicePeriod(extracted.invoice?.servicePeriodStart, extracted.invoice?.servicePeriodEnd)
  const terms = {
    reverseCharge: costIsVatBasis(treatment),
    accountingMethod: null,
    thresholdSek: form.thresholdSek,
    invoiceAmount: invoiceAmountOfRows([row.amount]),
    invoiceDate: form.invoiceDate,
    currency: form.currency,
    exchangeRate: form.exchangeRate,
  }
  return statedPeriodAccrual(period, terms, row)
}

/**
 * The rows a reading last put in the form: whether they are its own lines,
 * whether their accounts are the reading's own (accountOfReading) and not
 * carried from the screen, and whether they are the reading as it opens,
 * with no swap by the person since. An absent flag is false.
 */
interface PutRows {
  rows: SupplierInvoiceLineItem[]
  split: boolean
  accountsOfReading?: boolean
  opened?: boolean
}

/** Whether the rows on screen are still what the reading put there (rowsStandAsPut). */
function standAsPut(
  onScreen: SupplierInvoiceLineItem[],
  put: PutRows,
  chart: AccountChart,
  { vatRegistered, ratesAbroad }: Pick<ReadingTreatment, 'vatRegistered' | 'ratesAbroad'>,
): boolean {
  return rowsStandAsPut(onScreen, put.rows, (account) => accountNameForRow(account, chart), vatRegistered, ratesAbroad)
}

/**
 * Whether the rows are still the reading's when the treatment changes from
 * `was`. The editor's own zeroing for a company that deducts no moms is no
 * change, whether it was done under `was` or at once under the new treatment.
 * The rates on screen are still those of `was`: the form gives the rows the
 * new country's after this, so one that only the new country lacks is the
 * person's own.
 */
export function readingRowsStand(
  onScreen: SupplierInvoiceLineItem[],
  put: PutRows,
  chart: AccountChart,
  treatment: ReadingTreatment,
  was: ReadingTreatment = treatment,
): boolean {
  return standAsPut(onScreen, put, chart, {
    vatRegistered: treatment.vatRegistered && was.vatRegistered,
    ratesAbroad: was.ratesAbroad,
  })
}

/**
 * The rows to put when the treatment changes after a reading (a foreign
 * supplier picked later switches reverse charge on): the reading proposed
 * again for the new treatment, so the form shows the same rows whichever
 * came first. Rows that are still the reading as it opens, on its own
 * accounts, are put as it opens under the new treatment: on the invoice's
 * lines only where they name accounts a row per sats cannot carry
 * (opensOnInvoiceLines). A swap the person made stands, and an account that
 * has changed travels (accountForRowsPutAgain). Null when the person has
 * changed the rows (readingRowsStand), or when an account chosen on one of
 * them would be on none of the new (two rates abroad are one row in Sweden):
 * they stand as they are.
 */
export function readingRowsForNewTreatment(
  extracted: InvoiceExtractionResult,
  treatment: ReadingTreatment,
  put: PutRows,
  onScreen: SupplierInvoiceLineItem[],
  { prefillAccount, was, ...options }: Omit<ReadingRowsOptions, 'accountFor'> & { prefillAccount: string | null; was?: ReadingTreatment },
) {
  if (!readingRowsStand(onScreen, put, options.chart, treatment, was)) return null
  const proposed = rowsFromReading(extracted, treatment)
  // A reading whose lines have no amounts gives rows from its moms only where
  // the seller charged it: with nothing to put in their place, the rows stay.
  if (proposed.rows.length === 0) return null
  const { accountFor, ownAccounts } = accountForRowsPutAgain(onScreen, put, prefillAccount)
  const split = put.opened && ownAccounts ? opensOnInvoiceLines(proposed) : put.split
  const next = readingFormRows(extracted, treatment, split, { ...options, accountFor }, proposed)
  const carried = new Set(next.rows.map((row) => row.account_number))
  if (!ownAccounts && onScreen.some((row) => row.account_number && !carried.has(row.account_number))) return null
  return { ...next, accountsOfReading: ownAccounts, opened: !!put.opened }
}

/**
 * The card a reading names, of the active ones: the match stored when the
 * document was read or, for one read before its supplier had a card or whose
 * card has been archived since, the match made again. So the document after
 * the one that created the card opens on it.
 */
export function supplierOfReading(item: InboxItemData, cards: readonly Supplier[]): Supplier | undefined {
  return (
    cards.find((card) => card.id === item.matched_supplier_id) ??
    findSupplierByIdentity(cards, supplierIdentityFrom(item.extracted_data?.supplier))
  )
}

/**
 * The AI-extraction prefill for the supplier-invoice editor. Owns the
 * extraction state (extractedData/originalExtracted, matched supplier flag,
 * loading + one-shot guards) and the effect that loads an inbox item when the
 * form is opened with ?inbox_item_id. `applyInboxItem` is the reusable core:
 * the dokument-först upload flow feeds the same function, so both arrival
 * paths share one prefill semantics (incl. the reset(getValues()) baseline
 * that keeps the unsaved-changes prompt quiet).
 */
export function useInboxPrefill({
  inboxItemId,
  suppliersLoaded,
  suppliers,
  refreshSuppliers,
  setValue,
  replace,
  reset,
  getValues,
  t,
  onFieldPrefilled,
  onInvoiceTotal,
  onInvoiceVat,
  prefillAccount = null,
  asCredit = false,
  vatRegistered = true,
  reverseCharge = false,
  ratesAbroad = null,
  items = NO_ROWS,
  accounts = NO_ACCOUNTS,
  accrualThresholdFor,
}: UseInboxPrefillParams) {
  const locale = useLocale() as ErrorLocale
  const [extractedData, setExtractedData] = useState<InvoiceExtractionResult | null>(null)
  const [accountByWords, setAccountByWords] = useState<WordsAccounts | null>(null)
  const [originalExtracted, setOriginalExtracted] = useState<InvoiceExtractionResult | null>(null)
  const [hasMatchedSupplier, setHasMatchedSupplier] = useState(false)
  const [isLoadingInbox, setIsLoadingInbox] = useState(!!inboxItemId)
  const [inboxLoadFailure, setInboxLoadFailure] = useState<string | null>(null)
  const [hasPrefilled, setHasPrefilled] = useState(false)
  // Bumped once per applied extraction, and whenever a reading's rows are put
  // in the form again (a split, a changed treatment). Effects that must
  // re-run after every apply (not just the first: a remove + re-upload
  // applies again) depend on this instead of the one-shot `hasPrefilled` flag.
  const [applyCount, setApplyCount] = useState(0)
  // The rows the applied reading last put in the form, and whether they are
  // its own lines (split) or the rows it opens with; null while none are.
  const [put, setPut] = useState<PutRows | null>(null)
  // The treatment those rows were proposed under, for the effect that
  // proposes them again when it changes.
  const putTreatmentRef = useRef<ReadingTreatment | null>(null)

  // The dokument-forst upload path calls applyInboxItem from long-lived
  // closures (the 90 s extraction poll captures the starting render), so the
  // supplier list is read through a ref: otherwise an extraction that lands
  // after the suppliers finished loading resolves against a stale [] and the
  // matched supplier is silently dropped.
  const suppliersRef = useRef(suppliers)
  useEffect(() => {
    suppliersRef.current = suppliers
  }, [suppliers])
  // Read the same way: the limit depends on the fiscal periods, which load on their own.
  const accrualThresholdRef = useRef(accrualThresholdFor)
  useEffect(() => {
    accrualThresholdRef.current = accrualThresholdFor
  }, [accrualThresholdFor])
  // And the same way: the settings row can revalidate while a reading is on its way.
  const vatRegisteredRef = useRef(vatRegistered)
  useEffect(() => {
    vatRegisteredRef.current = vatRegistered
  }, [vatRegistered])
  // And the country the person has put the purchase in, with who owes the VAT there.
  const abroadRef = useRef<Pick<ReadingTreatment, 'reverseCharge' | 'ratesAbroad'> | null>(null)
  useEffect(() => {
    abroadRef.current = ratesAbroad ? { reverseCharge, ratesAbroad } : null
  }, [ratesAbroad, reverseCharge])
  // And the chart, which loads on its own.
  const accountsRef = useRef(accounts)
  useEffect(() => {
    accountsRef.current = accounts
  }, [accounts])

  // The reading whose supplier had no card in the list it was read against.
  const unmatchedRef = useRef<InboxItemData | null>(null)
  const takeSupplierOfReading = useCallback(
    (item: InboxItemData, cards: readonly Supplier[]): Supplier | undefined => {
      const matched = supplierOfReading(item, cards)
      unmatchedRef.current = matched ? null : item
      if (matched) {
        setValue('supplier_id', matched.id)
        setHasMatchedSupplier(true)
        onFieldPrefilled?.('supplier_id')
      }
      return matched
    },
    [setValue, onFieldPrefilled],
  )
  // The list is kept for the session, so it can lack a card made elsewhere
  // since (one click in the Inkorg, an approved proposal). applyInboxItem has
  // it read again then, and the reading is matched when it comes, unless the
  // person has chosen a supplier meanwhile.
  useEffect(() => {
    const item = unmatchedRef.current
    if (!item || hasMatchedSupplier || getValues('supplier_id')) return
    takeSupplierOfReading(item, suppliers)
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [suppliers])

  // The one way a reading's rows reach the form: replaces the rows and
  // remembers them, so a later swap can tell whether the person changed any.
  const putRows = useCallback(
    (next: ReturnType<typeof readingFormRows> & Omit<PutRows, 'rows' | 'split'>, treatment: ReadingTreatment) => {
      putTreatmentRef.current = treatment
      replace(next.rows, next.filledNet)
      setPut({ rows: next.rows, split: next.split, accountsOfReading: next.accountsOfReading, opened: next.opened })
      // The rows are the reading's again: effects that follow every apply re-run.
      setApplyCount((c) => c + 1)
    },
    [replace],
  )

  const applyInboxItem = useCallback(
    (item: InboxItemData): boolean => {
      const read = item.extracted_data
      if (!read) return false
      const extracted = asCredit ? readingAsCredit(read) : read

      setExtractedData(extracted)
      setOriginalExtracted(extracted)
      setAccountByWords({ itemId: item.id, moved: item.account_by_words ?? {} })

      // Supplier
      const supplierBefore = getValues('supplier_id')
      const matched = takeSupplierOfReading(item, suppliersRef.current)
      if (!matched) void refreshSuppliers?.()

      // Scalar invoice fields
      if (extracted.invoice?.invoiceNumber) {
        setValue('supplier_invoice_number', extracted.invoice.invoiceNumber)
        onFieldPrefilled?.('supplier_invoice_number')
      }
      if (extracted.invoice?.invoiceDate) {
        setValue('invoice_date', extracted.invoice.invoiceDate)
        onFieldPrefilled?.('invoice_date')
      }
      if (extracted.invoice?.dueDate) {
        setValue('due_date', extracted.invoice.dueDate)
        onFieldPrefilled?.('due_date')
      }
      if (extracted.invoice?.paymentReference) {
        setValue('payment_reference', extracted.invoice.paymentReference)
        onFieldPrefilled?.('payment_reference')
      }
      if (extracted.invoice?.currency) {
        setValue('currency', extracted.invoice.currency)
        onFieldPrefilled?.('currency')
      }

      // Rows: keep what the form has if the reading proposes none, otherwise
      // replace it with the reading's rows, one per moms sats
      // (rowsFromReading), or its own lines where they name accounts a row
      // per sats cannot carry (opensOnInvoiceLines), and hand Fakturabelopp
      // and Moms the invoice's own figures. The treatment is the one the
      // form stands under once this reading is in: reverse charge is on
      // already, or the supplier the reading selects is foreign and the form
      // switches it on a render later. Proposed for anything else, the row
      // would be the total-first fill's, and reverse charge would rewrite it
      // to the whole Fakturabelopp. Under a VAT registration in another
      // country the kind of purchase says it, whoever the supplier is.
      const treatment: ReadingTreatment = {
        vatRegistered: vatRegisteredRef.current,
        reverseCharge:
          getValues('reverse_charge') === true ||
          (!!matched && matched.id !== supplierBefore && isForeignSupplierType(matched.supplier_type)),
        ...abroadRef.current,
      }
      const proposed = rowsFromReading(extracted, treatment)
      const opening = readingFormRows(
        extracted,
        treatment,
        opensOnInvoiceLines(proposed),
        { thresholdFor: accrualThresholdRef.current, accountFor: accountOfReading(prefillAccount), chart: accountsRef.current },
        proposed,
      )
      if (opening.rows.length > 0) {
        putRows({ ...opening, accountsOfReading: true, opened: true }, treatment)
        onFieldPrefilled?.('items')
      } else {
        setPut(null)
      }
      if (proposed.invoiceTotal != null) onInvoiceTotal?.(proposed.invoiceTotal)
      if (proposed.invoiceTotal != null || proposed.invoiceVat != null) onInvoiceVat?.(proposed.invoiceVat)

      // Treat the AI prefill as the new baseline: otherwise the unsaved-
      // changes prompt fires the moment the user navigates away, even if
      // they didn't touch anything.
      reset(getValues())
      setHasPrefilled(true)
      setApplyCount((c) => c + 1)
      return true
    },
    [setValue, putRows, reset, getValues, onFieldPrefilled, onInvoiceTotal, onInvoiceVat, prefillAccount, asCredit, takeSupplierOfReading, refreshSuppliers],
  )

  // The invoice's own lines are a choice beside the rows the reading opens
  // with only where the reading offers them under the treatment the form
  // stands in, and only while nothing on screen would be lost by the swap:
  // the rows are still what the reading put there (rowsStandAsPut).
  const lineCount = useMemo(
    () =>
      extractedData
        ? rowsFromReading(extractedData, { vatRegistered, reverseCharge, ratesAbroad }).invoiceRows?.length ?? null
        : null,
    [extractedData, vatRegistered, reverseCharge, ratesAbroad],
  )
  const readingRowsChoice =
    put && lineCount != null && standAsPut(items, put, accounts, { vatRegistered, ratesAbroad })
      ? { split: put.split, lineCount }
      : null

  // The reading's rows in their other form: the invoice's own lines, or back
  // to the rows it opens with, on the accounts already chosen.
  const toggleReadingRows = () => {
    if (!extractedData || !put) return
    const treatment = { vatRegistered, reverseCharge, ratesAbroad }
    const { accountFor, ownAccounts } = accountForRowsPutAgain(getValues('items') ?? [], put, prefillAccount)
    putRows(
      {
        ...readingFormRows(extractedData, treatment, !put.split, { thresholdFor: accrualThresholdRef.current, accountFor, chart: accounts }),
        accountsOfReading: ownAccounts,
        opened: false,
      },
      treatment,
    )
  }

  // The treatment changed after the reading: the rows are proposed again
  // for it unless the person has changed them (readingRowsForNewTreatment).
  // The purchase moved to another country's VAT, or back, is such a change.
  useEffect(() => {
    const was = putTreatmentRef.current
    if (!was || !extractedData || !put) return
    const treatment = { vatRegistered, reverseCharge, ratesAbroad }
    if (sameTreatment(was, treatment)) return
    putTreatmentRef.current = treatment
    const onScreen = getValues('items') ?? []
    // Changed by the person they are theirs until a reading is put again: the
    // rates of the next country can make them look like the reading's.
    if (!readingRowsStand(onScreen, put, accounts, treatment, was)) {
      setPut(null)
      return
    }
    const next = readingRowsForNewTreatment(extractedData, treatment, put, onScreen, {
      thresholdFor: accrualThresholdRef.current,
      chart: accounts,
      prefillAccount,
      was,
    })
    if (next) putRows(next, treatment)
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [reverseCharge, vatRegistered, ratesAbroad])

  // One-shot: load inbox item and prefill form. Runs after suppliers are
  // loaded so we can resolve matched_supplier_id to a real picker value.
  // Gate on `suppliersLoaded`, not `suppliers.length > 0`: otherwise the
  // effect never fires for users who haven't booked a supplier yet and
  // the "Laddar uppgifter från inkorgen…" spinner sticks forever.
  useEffect(() => {
    if (!inboxItemId || hasPrefilled || !suppliersLoaded) return
    let cancelled = false

    ;(async () => {
      try {
        const res = await fetch(`/api/extensions/ext/invoice-inbox/items/${inboxItemId}`)
        const json = await res.json()
        if (cancelled) return
        if (!res.ok) {
          setInboxLoadFailure(`${t('inbox_load_failed_title')}: ${getErrorMessage(json, { fallback: t('inbox_load_failed_description'), locale })}`)
          setIsLoadingInbox(false)
          return
        }

        const item = json.data as InboxItemData
        if (!item.extracted_data) {
          setIsLoadingInbox(false)
          setHasPrefilled(true)
          return
        }

        applyInboxItem(item)
      } catch (err) {
        if (cancelled) return
        setInboxLoadFailure(`${t('inbox_load_failed_title')}: ${err instanceof Error ? getErrorMessage(err, { locale }) : t('unknown_error')}`)
      } finally {
        if (!cancelled) setIsLoadingInbox(false)
      }
    })()

    return () => {
      cancelled = true
    }
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [inboxItemId, suppliersLoaded, suppliers])

  return {
    /** Why the inbox item could not be read (the form still works by hand): the page says it in its attention line, never a toast. */
    inboxLoadFailure,
    extractedData,
    accountByWords,
    originalExtracted,
    hasMatchedSupplier,
    setHasMatchedSupplier,
    isLoadingInbox,
    hasPrefilled,
    applyCount,
    applyInboxItem,
    /**
     * Set while the invoice's own lines are a choice beside the rows the
     * reading opens with: which of the two is on screen, and how many lines
     * the invoice has.
     */
    readingRowsChoice,
    toggleReadingRows,
  }
}
