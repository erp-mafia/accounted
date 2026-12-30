/**
 * Move one supplier-invoice line to another account, the way a category
 * chip works on a transaction. One implementation behind the dashboard route
 * (PATCH /api/supplier-invoices/[id]/items/[itemId]) and the v1 operation
 * and MCP tool (lib/operations/supplier-invoice-actions.ts):
 *
 *   - only while the invoice is unsettled (registered, approved, overdue);
 *     a settled invoice's lines are history;
 *   - an unbooked invoice (no registration verifikat) only changes the item
 *     row;
 *   - a posted registration verifikat is corrected INSIDE the same verifikat
 *     through the sanctioned inline rättelse RPC (correct_entry_lines_inline,
 *     via strikeJournalEntryLines), which refuses anything outside an open,
 *     unlocked period and logs who and when (BFL 5 kap 5 §). Past a lock the
 *     refusal stands: storno is then the only lawful correction;
 *   - the item row is updated first and reverted when the correction is
 *     refused, so a refused correction leaves both sides untouched;
 *   - the moved cost keeps its kostnadsställe/projekt: the registration
 *     verifikat aggregates lines per (account, dimensions bag), so the plan
 *     only touches the lines carrying this item's bag, and every line it
 *     adds carries the bag of the lines it strikes;
 *   - the correction moves the kronor the registration booked for the line:
 *     a foreign-currency line goes through the registration's own conversion
 *     at the invoice's stored rate, and without that rate the move is
 *     refused (SI_ITEM_ACCOUNT_FX_RATE_UNKNOWN), never booked at a guess.
 *
 * A row that leaves the invoice deducting more than half the moms on leasing
 * or hiring a personbil is moved all the same, with the warning
 * (PERSONBIL_VAT_ABOVE_HALF): read off the verifikat as the rättelse leaves
 * it, or off the moved row while the invoice has none, since the payment that
 * books it does not ask (kontantmetoden).
 *
 * A dry run reads, plans the correction and replays the RPC's rules as
 * reads (the rättelse preview); it writes nothing, not even the BAS
 * account backfill.
 */
import type { OperationContext, OperationOutcome, OperationWarning } from '@/lib/operations/types'
import { previewWarnings } from '@/lib/operations/preview-warnings-note'
import { ORE_ROUNDING_ACCOUNT, roundOre } from '@/lib/money'
import { backfillStandardBASAccounts } from '@/lib/bookkeeping/account-backfill'
import { isSupplierInvoiceRoundingItem } from '@/lib/bookkeeping/supplier-invoice-rounding-item'
import {
  coerceDimensionsBag,
  dimensionsBagKey,
  mergeDimensionBags,
  normalizeLineDimensions,
  type LineDimensions,
} from '@/lib/bookkeeping/dimension-resolver'
import { isPersonbilLeaseOrHireAccount } from '@/lib/bookkeeping/personbil-accounts'
import { personbilVatAboveHalf } from '@/lib/bookkeeping/voucher-plausibility'
import { strikeJournalEntryLines } from '@/lib/core/bookkeeping/journal-entry-corrections'
import {
  SupplierInvoiceFxRateMissingError,
  toSekOrThrow,
} from '@/lib/bookkeeping/supplier-invoice-entries'
import { isUnsettledSupplierInvoiceStatus } from '@/lib/supplier-invoices/lifecycle'
import { reverseChargeAccountRefusal } from '@/lib/supplier-invoices/create'
import { payableRowAccountRefusal } from '@/lib/supplier-invoices/payable-row-account'
import { fetchChartVatTreatments } from '@/lib/bookkeeping/chart-vat-treatments'
import { fetchAllRows } from '@/lib/supabase/fetch-all'
import {
  foreignRegistrationVat,
  groupReverseChargeByRate,
  isForeignRegistrationPurchase,
  reverseChargeDeductionRowConflict,
  reverseChargeDeductionShareOf,
  reverseChargeNonDeductibleVat,
} from '@/lib/bookkeeping/supplier-invoice-registration-lines'
import { rowsAsLines } from '@/lib/supplier-invoices/rows-as-lines'
import { swedishAccountRefusal } from '@/lib/supplier-invoices/vat-registration'
import { isSelfAssessedPurchase, type RegistrationPurchase } from '@/lib/bookkeeping/registration-purchases'
import type { Currency, SupplierInvoiceItem, VatTreatment } from '@/types'

type Failure = Extract<OperationOutcome<never>, { ok: false }>

interface InvoiceRow {
  id: string
  status: string
  registration_journal_entry_id: string | null
  default_dimensions?: Record<string, string> | null
  currency?: string | null
  exchange_rate?: number | string | null
  reverse_charge?: boolean | null
  vat_treatment: VatTreatment
  registration_purchase?: RegistrationPurchase | null
}

interface ItemRow {
  id: string
  account_number: string
  line_total: number | string
  vat_amount?: number | string | null
  description: string
  dimensions?: Record<string, string> | null
}

interface LineRow {
  id: string
  account_number: string
  debit_amount: number | string
  credit_amount: number | string
  line_description: string | null
  dimensions?: Record<string, string> | null
}

export interface PlannedLine {
  account_number: string
  debit_amount: number
  credit_amount: number
  line_description: string | null
  /** The bag of the struck line(s) this line replaces; absent when they carried none. */
  dimensions?: LineDimensions
}

/** A line's bag in canonical form, so two bags compare by content. */
function bagOf(line: LineRow): LineDimensions {
  return normalizeLineDimensions({ dimensions: line.dimensions ?? null })
}

/** True when `bag` carries every key of `subset` with the same code. */
function containsBag(bag: LineDimensions, subset: LineDimensions): boolean {
  return Object.entries(subset).every(([dimNo, code]) => bag[dimNo] === code)
}

/**
 * The bag the registration verifikat booked an item's cost with: the item's
 * own bag over the invoice's default_dimensions, merged exactly as
 * createSupplierInvoiceRegistrationEntry merges them.
 */
export function bookedItemDimensions(
  invoiceDefault: Record<string, string> | null | undefined,
  itemDimensions: Record<string, string> | null | undefined,
): LineDimensions {
  return mergeDimensionBags(coerceDimensionsBag(invoiceDefault), itemDimensions) ?? {}
}

/**
 * Plan the inline correction that moves one item's cost from its old account
 * to the new one. The registration verifikat carries the cost either as one
 * line per item or as one line per (account, dimensions bag); both shapes are
 * handled: an exact line is replaced one-for-one, an aggregate line is split
 * so the old account keeps the rest. Returns null when the entry holds
 * nothing that matches the item, which means it was corrected by hand
 * already, or when it cannot tell which lines are the item's.
 *
 * `itemDimensions` is the bag the item was booked with (bookedItemDimensions).
 * Only lines on the old account carrying it are touched, tried in order: the
 * same bag; a bag that contains it (an account dimension rule added keys at
 * booking); then any bag, which covers a line retagged after posting. The
 * first tier that holds lines decides, and only when those lines share one
 * bag: two bags on the old account with no way to tell which one is the
 * item's is refused rather than merged. The added lines carry the bag of the
 * lines they replace; lines with other bags stay as they are.
 */
export function planAccountMove(
  lines: LineRow[],
  oldAccount: string,
  newAccount: string,
  itemAmount: number,
  description: string,
  itemDimensions: LineDimensions = {},
): { strike: string[]; add: PlannedLine[] } | null {
  const amount = roundOre(Math.abs(itemAmount))
  if (amount === 0) return null
  const debitSide = itemAmount > 0
  const onOld = lines.filter((l) => l.account_number === oldAccount)
  const lineFor = (account: string, signed: number, text: string | null, bag: LineDimensions): PlannedLine => ({
    account_number: account,
    debit_amount: signed > 0 ? roundOre(signed) : 0,
    credit_amount: signed < 0 ? roundOre(-signed) : 0,
    line_description: text,
    ...(Object.keys(bag).length > 0 ? { dimensions: bag } : {}),
  })
  const isExact = (l: LineRow) => roundOre(Number(debitSide ? l.debit_amount : l.credit_amount)) === amount
  const oneBag = (group: LineRow[]) => new Set(group.map((l) => dimensionsBagKey(bagOf(l)))).size === 1

  const item = normalizeLineDimensions({ dimensions: itemDimensions })
  const tiers: Array<(bag: LineDimensions) => boolean> = [
    (bag) => dimensionsBagKey(bag) === dimensionsBagKey(item),
    (bag) => containsBag(bag, item),
    () => true,
  ]
  for (const matches of tiers) {
    const hits = onOld.filter((l) => matches(bagOf(l)))
    if (hits.length === 0) continue

    const exact = hits.filter(isExact)
    if (exact.length > 0) {
      if (!oneBag(exact)) return null
      const struck = exact[0]!
      return {
        strike: [struck.id],
        add: [lineFor(newAccount, itemAmount, struck.line_description ?? description, bagOf(struck))],
      }
    }
    if (!oneBag(hits)) return null
    const bag = bagOf(hits[0]!)
    const net = roundOre(hits.reduce((s, l) => s + Number(l.debit_amount || 0) - Number(l.credit_amount || 0), 0))
    const rest = roundOre(net - itemAmount)
    const add = [lineFor(newAccount, itemAmount, description, bag)]
    if (rest !== 0) add.unshift(lineFor(oldAccount, rest, hits[0]!.line_description, bag))
    return { strike: hits.map((l) => l.id), add }
  }
  return null
}

export interface MoveItemAccountResult {
  changed: boolean
  /** Present when changed: whether the registration verifikat was corrected inline. */
  corrected?: boolean
}

function toRattelseLines(add: PlannedLine[]) {
  return add.map((l) => ({
    account_number: l.account_number,
    debit_amount: l.debit_amount,
    credit_amount: l.credit_amount,
    ...(l.line_description != null ? { line_description: l.line_description } : {}),
    dimensions: l.dimensions ?? {},
  }))
}

export async function moveSupplierInvoiceItemAccount(
  ctx: OperationContext,
  supplierInvoiceId: string,
  itemId: string,
  accountNumber: string,
  options: { dryRun?: boolean } = {},
): Promise<OperationOutcome<MoveItemAccountResult>> {
  const { supabase, companyId, userId, log } = ctx

  const { data: invoice, error: invoiceError } = await supabase
    .from('supplier_invoices')
    .select('id, status, registration_journal_entry_id, default_dimensions, currency, exchange_rate, reverse_charge, vat_treatment, registration_purchase')
    .eq('id', supplierInvoiceId)
    .eq('company_id', companyId)
    .maybeSingle()
  if (invoiceError) return { ok: false, code: 'SI_ITEM_ACCOUNT_UPDATE_FAILED', error: invoiceError }
  if (!invoice) return { ok: false, code: 'SI_NOT_FOUND' }
  const inv = invoice as InvoiceRow
  if (!isUnsettledSupplierInvoiceStatus(inv.status)) {
    return { ok: false, code: 'SI_ITEM_ACCOUNT_SETTLED', details: { currentStatus: inv.status } }
  }

  // The invoice was checked against the company above; the item is scoped
  // to that invoice, so a foreign item id never matches.
  const { data: item, error: itemError } = await supabase
    .from('supplier_invoice_items')
    .select('id, account_number, line_total, vat_amount, description, dimensions')
    .eq('id', itemId)
    .eq('supplier_invoice_id', supplierInvoiceId)
    .maybeSingle()
  if (itemError) return { ok: false, code: 'SI_ITEM_ACCOUNT_UPDATE_FAILED', error: itemError }
  if (!item) return { ok: false, code: 'SI_ITEM_NOT_FOUND' }
  const row = item as ItemRow
  if (row.account_number === accountNumber) {
    if (options.dryRun) {
      return {
        ok: true,
        dryRun: true,
        preview: {
          supplier_invoice_id: supplierInvoiceId,
          supplier_invoice_item_id: itemId,
          old_account: row.account_number,
          new_account: accountNumber,
          changed: false,
          will: 'change nothing: the line is already on that account',
        },
      }
    }
    return { ok: true, data: { changed: false } }
  }

  const payableAccount = payableRowAccountRefusal([{ account_number: accountNumber }])
  if (payableAccount) {
    return { ...payableAccount, details: { ...payableAccount.details, field: 'account_number', supplier_invoice_item_id: itemId } }
  }

  // A reverse-charge line cannot move to an account that declares the
  // purchase in a box of its own: the basis pair would declare it twice. The
  // same refusal as at registration (reverseChargeAccountRefusal).
  const chart = inv.reverse_charge === true ? await fetchChartVatTreatments(supabase, companyId) : null
  const accountRefusal = reverseChargeAccountRefusal(inv.reverse_charge === true, [{ account_number: accountNumber }], chart)
  if (accountRefusal) {
    return {
      ok: false,
      code: accountRefusal.code,
      details: { ...accountRefusal.details, field: 'account_number', supplier_invoice_item_id: itemId },
    }
  }
  // A purchase reported in another country cannot move to an account the
  // Swedish momsdeklaration reads: the same refusal as at registration.
  const foreignPurchase = isForeignRegistrationPurchase(inv)
  const swedishAccount = foreignPurchase
    ? await swedishAccountRefusal(supabase, companyId, [{ account_number: accountNumber }])
    : null
  if (swedishAccount) {
    return {
      ...swedishAccount,
      details: { ...swedishAccount.details, field: 'account_number', supplier_invoice_item_id: itemId },
    }
  }

  const selfAssessedAbroad = foreignPurchase && inv.registration_purchase != null && isSelfAssessedPurchase(inv.registration_purchase)
  // There the öresavrundning is the one row without VAT of its own, and which
  // rows have it was settled when the invoice was saved: a row that moved onto
  // or off its account would be credited otherwise than it was booked.
  const isRounding = (account: string) =>
    isSupplierInvoiceRoundingItem({ account_number: account, vat_rate: 0 }, Number(row.line_total), inv.currency ?? 'SEK')
  if (selfAssessedAbroad && isRounding(row.account_number) !== isRounding(accountNumber)) {
    return {
      ok: false,
      code: 'SI_VAT_REGISTRATION_ROW_VAT',
      details: { field: 'account_number', reason: 'rounding_row', account_number: accountNumber, supplier_invoice_item_id: itemId },
      messageSv: `Öresavrundningen har ingen moms, men det har fakturans andra rader. Raden kan därför inte flyttas ${isRounding(accountNumber) ? 'till' : 'från'} konto ${ORE_ROUNDING_ACCOUNT}.`,
      messageEn: `The rounding line carries no VAT and the invoice's other lines do, so this line cannot move ${isRounding(accountNumber) ? 'to' : 'from'} account ${ORE_ROUNDING_ACCOUNT}.`,
    }
  }

  // A line that deducts only part of the moms the company assesses itself
  // booked the rest on its cost line (reverseChargeNonDeductibleVat): the move
  // takes it along, and under Swedish reverse charge an account that reports
  // ruta 20-24 itself cannot carry it, the same refusal as at registration
  // (reverseChargeDeductionRefusal).
  const selfAssessed = chart !== null || selfAssessedAbroad
  const invoiceItems = selfAssessed ? await selfAssessedInvoiceItems(ctx, supplierInvoiceId) : null
  const deducting = invoiceItems?.find((item) => item.id === itemId)
  // The row read above must be among them: a move that cannot see its own
  // row's share would move the net alone and leave the rest behind.
  if (selfAssessed && (!invoiceItems || !deducting)) return { ok: false, code: 'SI_ITEM_ACCOUNT_UPDATE_FAILED' }
  if (
    chart &&
    deducting &&
    reverseChargeDeductionShareOf(deducting) !== null &&
    reverseChargeDeductionRowConflict({ ...deducting, account_number: accountNumber }, chart, inv.currency ?? 'SEK') !== null
  ) {
    return {
      ok: false,
      code: 'SI_CREATE_INVALID_INPUT',
      details: {
        reason: 'reverse_charge_deduction_share_row',
        why: 'box_account',
        field: 'account_number',
        account_number: accountNumber,
        supplier_invoice_item_id: itemId,
      },
    }
  }

  const entryId = inv.registration_journal_entry_id
  const itemDimensions = bookedItemDimensions(inv.default_dimensions, row.dimensions)

  // What the correction strikes and adds is the SEK amount the registration
  // verifikat booked for this line: the registration's own conversion at the
  // invoice's stored rate, rounding included, never a fresh rate, with the
  // fiktiv moms it does not deduct. A foreign invoice without a usable rate
  // cannot be matched against the verifikat and is refused before anything
  // is written.
  let bookedSek = Number(row.line_total)
  if (entryId) {
    try {
      const exchangeRate = inv.exchange_rate == null ? null : Number(inv.exchange_rate)
      bookedSek = toSekOrThrow(Number(row.line_total), inv.currency ?? 'SEK', exchangeRate)
      if (invoiceItems && deducting) {
        const nonDeductible = chart
          ? reverseChargeNonDeductibleVat(
              groupReverseChargeByRate(invoiceItems, chart, (item) => item.account_number, inv.currency ?? 'SEK', exchangeRate),
            ).byItem
          : foreignRegistrationVat(
              { currency: (inv.currency ?? 'SEK') as Currency, registration_purchase: inv.registration_purchase },
              invoiceItems,
              exchangeRate,
              '',
            ).nonDeductible
        bookedSek = roundOre(bookedSek + (nonDeductible.get(deducting) ?? 0))
      }
    } catch (err) {
      if (!(err instanceof SupplierInvoiceFxRateMissingError)) throw err
      return {
        ok: false,
        code: 'SI_ITEM_ACCOUNT_FX_RATE_UNKNOWN',
        details: { journal_entry_id: entryId, currency: inv.currency ?? null },
      }
    }
  }

  if (options.dryRun) {
    const base = {
      supplier_invoice_id: supplierInvoiceId,
      supplier_invoice_item_id: itemId,
      old_account: row.account_number,
      new_account: accountNumber,
      amount: roundOre(Number(row.line_total)),
      // The currency amount is in: without it the review reads a foreign
      // line's amount as kronor.
      currency: inv.currency ?? 'SEK',
      changed: true,
    }
    if (!entryId) {
      return {
        ok: true,
        dryRun: true,
        preview: {
          ...base,
          corrects_verifikat: false,
          will: 'move the line; the invoice has no verifikat yet',
          ...unbookedRowWarnings(inv, row, accountNumber, foreignPurchase),
        },
      }
    }
    const planned = await planForEntry(ctx, entryId, row, accountNumber, itemDimensions, bookedSek)
    if (!planned.ok) return planned
    const rattelseLines = toRattelseLines(planned.plan.add)
    const rattelse = await strikeJournalEntryLines(
      ctx,
      entryId,
      { strike_line_ids: planned.plan.strike, lines: rattelseLines },
      { dryRun: true },
    )
    if (!rattelse.ok) return rattelse
    const warnings = rattelse.dryRun ? previewWarnings(rattelse.preview) : []
    return {
      ok: true,
      dryRun: true,
      preview: {
        ...base,
        corrects_verifikat: true,
        journal_entry_id: entryId,
        // The kronor the correction moves (amount is in the invoice currency).
        amount_sek: roundOre(bookedSek),
        // The kostnadsställe/projekt the moved cost keeps: the bag of the
        // line it is struck from (the rättelse's added_lines carry it too).
        dimensions: rattelseLines[rattelseLines.length - 1]?.dimensions ?? {},
        rattelse: rattelse.dryRun ? rattelse.preview : null,
        will: 'move the line and correct the registration verifikat inside the same verifikat (inline rättelse, logged with who and when)',
        ...(warnings.length > 0 ? { warnings } : {}),
      },
    }
  }

  await backfillStandardBASAccounts(supabase, companyId, userId, [accountNumber])

  const { data: updated, error: updateError } = await supabase
    .from('supplier_invoice_items')
    .update({ account_number: accountNumber })
    .eq('id', itemId)
    .eq('supplier_invoice_id', supplierInvoiceId)
    .select('id')
  if (updateError || !updated?.length) {
    log.warn('supplier invoice item account update refused', { itemId, message: updateError?.message })
    return { ok: false, code: 'SI_ITEM_ACCOUNT_UPDATE_FAILED' }
  }

  if (!entryId) {
    return { ok: true, data: { changed: true, corrected: false }, ...unbookedRowWarnings(inv, row, accountNumber, foreignPurchase) }
  }

  const revert = async () => {
    await supabase
      .from('supplier_invoice_items')
      .update({ account_number: row.account_number })
      .eq('id', itemId)
      .eq('supplier_invoice_id', supplierInvoiceId)
  }

  const planned = await planForEntry(ctx, entryId, row, accountNumber, itemDimensions, bookedSek)
  if (!planned.ok) {
    await revert()
    return planned
  }

  const corrected = await strikeJournalEntryLines(ctx, entryId, {
    strike_line_ids: planned.plan.strike,
    lines: toRattelseLines(planned.plan.add),
  })
  if (!corrected.ok) {
    await revert()
    // Not "nothing was written": if the revert failed too, the row holds the
    // new account, and the same approval given again would find nothing to do.
    return { ...corrected, returnToPending: false }
  }
  return { ok: true, data: { changed: true, corrected: true }, ...(corrected.warnings?.length ? { warnings: corrected.warnings } : {}) }
}

/** The moms on a personbil in a row that no verifikat books yet, on its new account. */
function unbookedRowWarnings(
  invoice: InvoiceRow,
  row: ItemRow,
  accountNumber: string,
  foreignPurchase: boolean,
): { warnings?: OperationWarning[] } {
  if (foreignPurchase) return {}
  const lines = rowsAsLines(
    { ...invoice, exchange_rate: invoice.exchange_rate == null ? null : Number(invoice.exchange_rate) },
    [{ account_number: accountNumber, line_total: Number(row.line_total), vat_amount: Number(row.vat_amount) }],
  )
  const warning = personbilVatAboveHalf(lines, isPersonbilLeaseOrHireAccount)
  return warning ? { warnings: [warning] } : {}
}

/**
 * Every row of an invoice whose moms the company assesses itself, as the
 * registration booked them: the share of one row's moms it does not deduct is
 * computed with its rate group (reverseChargeNonDeductibleVat). Read whole (all columns, past
 * PostgREST's row cap), so a release whose migration is still on its way
 * reads what the table has. Null when the read fails: the caller then
 * refuses rather than move a line short.
 */
async function selfAssessedInvoiceItems(
  ctx: OperationContext,
  supplierInvoiceId: string,
): Promise<SupplierInvoiceItem[] | null> {
  try {
    return await fetchAllRows<SupplierInvoiceItem>(({ from, to }) =>
      ctx.supabase
        .from('supplier_invoice_items')
        .select('*')
        .eq('supplier_invoice_id', supplierInvoiceId)
        .order('sort_order', { ascending: true })
        .order('id', { ascending: true })
        .range(from, to),
    )
  } catch (error) {
    ctx.log.error('supplier invoice item move: reading the invoice rows failed', error as Error, { supplierInvoiceId })
    return null
  }
}

async function planForEntry(
  ctx: OperationContext,
  entryId: string,
  row: ItemRow,
  accountNumber: string,
  itemDimensions: LineDimensions,
  /** The line's amount as the registration booked it, in SEK. */
  bookedSek: number,
): Promise<{ ok: true; plan: { strike: string[]; add: PlannedLine[] } } | Failure> {
  const { data: lines, error: linesError } = await ctx.supabase
    .from('journal_entry_lines')
    .select('id, account_number, debit_amount, credit_amount, line_description, dimensions')
    .eq('journal_entry_id', entryId)
  if (linesError) {
    ctx.log.error('supplier invoice item move: reading the verifikat lines failed', new Error(linesError.message), {
      entryId,
    })
    return { ok: false, code: 'SI_ITEM_ACCOUNT_UPDATE_FAILED' }
  }
  const plan = planAccountMove(
    (lines ?? []) as LineRow[],
    row.account_number,
    accountNumber,
    bookedSek,
    row.description,
    itemDimensions,
  )
  if (!plan) {
    return {
      ok: false,
      code: 'SI_ITEM_ACCOUNT_NO_MATCHING_LINE',
      details: { journal_entry_id: entryId, account_number: row.account_number },
    }
  }
  return { ok: true, plan }
}
