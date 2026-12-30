import { differenceInCalendarDays, format, isValid, parseISO } from 'date-fns'
import { foldText } from '@/lib/bookkeeping/account-search'
import { gronTeknikWorkType } from '@/lib/bookkeeping/rot-rut-rules'
import { invoiceDueDate } from '@/lib/dates/iso'
import { lineQuantityIssue } from '@/lib/invoices/line-quantity'

/**
 * Pure derivations behind the invoice editor's snabbflöde shell:
 *
 *   - deriveNextStep: the single dynamic "Nästa steg" line (the page's only
 *     ochre sentence) and the focus-routing target for an invalid submit.
 *   - planDueDateSync: keeps förfallodatum on the same payment term when the
 *     user moves fakturadatum, instead of leaving them to count days by hand.
 *   - planCustomerTermsFill: the same term, filled from the picked customer's
 *     default and counted from the invoice date on the form.
 *   - filterArticleSuggestions: the unified row entry's autocomplete filter
 *     (diacritics-folded, matches name and article number, same folding as
 *     ArticleCombobox).
 *
 * Kept in a plain module (no JSX, no hooks) so the rules are unit-testable:
 * the repo does not render components in tests.
 */

export interface NextStepItem {
  line_type?: 'product' | 'text' | null
  description?: string
  quantity?: number | null
  unit?: string
  unit_price?: number | null
  deduction_type?: string | null
  sales_order_item_id?: string | null
}

export type NextStepRowField = 'description' | 'quantity' | 'unit' | 'unit_price'

export type NextStep =
  | { kind: 'customer' }
  | { kind: 'goods_destination' }
  | { kind: 'invoice_date' }
  | { kind: 'due_date' }
  | { kind: 'rows_empty' }
  | { kind: 'row_incomplete'; index: number; field: NextStepRowField }
  | { kind: 'payment_link' }
  | { kind: 'personnummer' }
  | { kind: 'buyers' }
  | { kind: 'deduction_amount' }
  | { kind: 'housing' }
  | { kind: 'external_number' }
  | { kind: 'received_date' }
  | { kind: 'ready' }

export interface NextStepInput {
  isSelfBilled: boolean
  customerSelected: boolean
  /** The invoice carries a goods delivery abroad, and where it goes for this customer is not answered (carriedInvoiceVat). */
  goodsDestinationOpen?: boolean
  invoiceDate: string
  dueDate: string
  receivedDate: string
  externalInvoiceNumber: string
  items: NextStepItem[]
  /** True when the payment link field carries a validation error. */
  paymentLinkInvalid: boolean
  /** A deduction is claimed and neither draft last4 nor kundkort covers it. */
  requiresPersonnummer: boolean
  personnummer: string
  /** Several buyers share the deduction and their rows are not done (buyerFormState). */
  buyersOpen?: boolean
  /** The invoice's own ROT or RUT amount cannot be used as typed (ownDeductionIssue). */
  ownDeductionOpen?: boolean
  /**
   * A ROT or grön teknik line exists AND a deduction amount is claimed
   * (fastighetsbeteckning is then required). Derive via deriveRequiresHousing
   * so the gate provably matches the claim card's mount condition.
   */
  requiresHousing: boolean
  housingDesignation: string
}

/**
 * The housing (fastighetsbeteckning) requirement behind NextStepInput. ROT
 * and grön teknik both name the property (RUT does not). A flagged line
 * alone is not enough: the claim card only mounts while a deduction amount
 * is claimed (deductionTotal > 0), so a flagged line whose amount is still
 * zero (transient state while typing) must not produce a housing step, or
 * the next-step link would try to focus an unmounted field.
 */
export function deriveRequiresHousing(input: {
  hasRotLine: boolean
  /** A grön teknik line: requires the property exactly like ROT. */
  hasGronTeknikLine?: boolean
  deductionTotal: number
}): boolean {
  return (input.hasRotLine || input.hasGronTeknikLine === true) && input.deductionTotal > 0
}

/**
 * Priority order (the same order the invalid-submit focus routing walks):
 * customer -> where its goods go -> dates -> first incomplete line -> payment link -> ROT/RUT claim
 * fields -> self-billed extras -> ready.
 */
/**
 * The installation type a row starts with when it is flagged grön teknik: the
 * one the invoice's other grön teknik rows already carry (the first valid
 * one), so an installer picks "solceller" once per invoice instead of on
 * every labour and material row. Null when no other row has one: the user
 * chooses.
 */
export function defaultGronTeknikWorkType(
  items: ReadonlyArray<{ deduction_type?: string | null; work_type?: string | null } | undefined>,
  index: number,
): string | null {
  for (let i = 0; i < items.length; i++) {
    const item = items[i]
    if (i === index || item?.deduction_type !== 'gron_teknik') continue
    const type = gronTeknikWorkType(item.work_type)
    if (type) return type.code
  }
  return null
}

export function deriveNextStep(input: NextStepInput): NextStep {
  if (!input.customerSelected) return { kind: 'customer' }
  if (input.goodsDestinationOpen) return { kind: 'goods_destination' }
  if (!input.invoiceDate) return { kind: 'invoice_date' }
  if (!input.dueDate) return { kind: 'due_date' }

  const productRows = input.items
    .map((item, index) => ({ item, index }))
    .filter(({ item }) => item?.line_type !== 'text')
  if (productRows.length === 0) return { kind: 'rows_empty' }
  for (const { item, index } of productRows) {
    if (!item.description?.trim()) return { kind: 'row_incomplete', index, field: 'description' }
    // The schema's rule: any number, but positive on a skattereduktion row
    // and not negative on a sales order row (lib/invoices/line-quantity.ts).
    if (lineQuantityIssue(item)) return { kind: 'row_incomplete', index, field: 'quantity' }
    if (!item.unit?.trim()) return { kind: 'row_incomplete', index, field: 'unit' }
    // Negative prices are lawful discount lines; only a non-number blocks.
    if (!Number.isFinite(item.unit_price ?? 0)) {
      return { kind: 'row_incomplete', index, field: 'unit_price' }
    }
  }

  if (input.paymentLinkInvalid) return { kind: 'payment_link' }
  if (input.requiresPersonnummer && !input.personnummer.trim()) return { kind: 'personnummer' }
  if (input.buyersOpen) return { kind: 'buyers' }
  if (input.ownDeductionOpen) return { kind: 'deduction_amount' }
  if (input.requiresHousing && !input.housingDesignation.trim()) return { kind: 'housing' }

  if (input.isSelfBilled) {
    if (!input.externalInvoiceNumber.trim()) return { kind: 'external_number' }
    if (!input.receivedDate) return { kind: 'received_date' }
  }
  return { kind: 'ready' }
}

function dueDays(invoiceDate: string, dueDate: string): number | null {
  if (!invoiceDate || !dueDate) return null
  const from = parseISO(invoiceDate)
  const to = parseISO(dueDate)
  if (!isValid(from) || !isValid(to)) return null
  return differenceInCalendarDays(to, from)
}

export interface DueDateSyncInput {
  /** Fakturadatum as the form holds it now (yyyy-MM-dd, may be empty). */
  invoiceDate: string
  /** Förfallodatum as the form holds it now (yyyy-MM-dd, may be empty). */
  dueDate: string
  /** The invoice date the previous sync settled on; null before the first. */
  previousInvoiceDate: string | null
  /** Payment term in days carried over from the previous sync. */
  terms: number
}

export interface DueDateSyncResult {
  /** The due date to write, or null to leave the field alone. */
  dueDate: string | null
  /** Term to carry into the next sync. */
  terms: number
  /** Invoice date to carry into the next sync. */
  previousInvoiceDate: string | null
}

/**
 * Betalningsvillkoret, not the due DATE, is what the user actually decided:
 * moving fakturadatum to the end of the month must carry "30 dagar netto"
 * with it rather than leave förfallodatum stranded four days out (issue: the
 * user had to count 30 days by hand).
 *
 * The term is never stored on the draft, so it is read back off the current
 * date pair: whatever the customer default, the loaded draft or the user's own
 * hand-picked due date put there. That makes a manual due date a NEW term
 * instead of something the next invoice-date edit would clobber.
 *
 * Only a change of fakturadatum moves förfallodatum; a due date the user edits
 * on its own is authoritative. A half-typed or cleared invoice date holds the
 * previous baseline: `<input type="date">` reports empty mid-edit, and treating
 * that as a change would rewrite the due date off a garbage anchor.
 */
export function planDueDateSync(input: DueDateSyncInput): DueDateSyncResult {
  const { invoiceDate, dueDate, previousInvoiceDate, terms } = input
  const anchor = parseISO(invoiceDate)
  if (!invoiceDate || !isValid(anchor)) {
    return { dueDate: null, terms, previousInvoiceDate }
  }
  if (previousInvoiceDate === null || previousInvoiceDate === invoiceDate) {
    // Same anchor: the pair on screen defines the term. A due date BEFORE the
    // invoice date is not a term at all (the chip line treats it as a fixed
    // date too), so it is ignored rather than carried forward as negative.
    const observed = dueDays(invoiceDate, dueDate)
    return {
      dueDate: null,
      terms: observed !== null && observed >= 0 ? observed : terms,
      previousInvoiceDate: invoiceDate,
    }
  }
  return {
    dueDate: invoiceDueDate(format(anchor, 'yyyy-MM-dd'), terms),
    terms,
    previousInvoiceDate: invoiceDate,
  }
}

export interface CustomerTermsFillInput {
  /** Fakturadatum as the form holds it now (yyyy-MM-dd, may be empty). */
  invoiceDate: string
  /** The picked customer's default_payment_terms, in days. */
  terms: number
  /** Today as yyyy-MM-dd: the anchor of last resort. */
  today: string
}

export interface CustomerTermsFillResult {
  /** The due date to write. */
  dueDate: string
  /** The term planDueDateSync must carry from here on. */
  terms: number
}

/**
 * Picking a customer fills förfallodatum from that customer's payment term,
 * counted from the invoice date the form is actually on: choosing a customer
 * after setting fakturadatum to the 31st must give the 31st + terms, not
 * today + terms. Today is the anchor only while fakturadatum is empty or
 * half-typed, which is also why the term comes back out of here: the sync
 * baseline reads a term off the date pair on screen, and with no valid invoice
 * date there is no pair to read, so this fill is the only thing that knows it.
 * Without that, a 14 day customer picked on a cleared fakturadatum would be
 * overwritten by the previous 30 day term on the next date the user types.
 */
export function planCustomerTermsFill(input: CustomerTermsFillInput): CustomerTermsFillResult {
  const { invoiceDate, terms, today } = input
  const anchor = parseISO(invoiceDate)
  const base = invoiceDate && isValid(anchor) ? anchor : parseISO(today)
  return { dueDate: invoiceDueDate(format(base, 'yyyy-MM-dd'), terms), terms }
}

export interface ArticleSuggestion {
  id: string
  article_number: string | null
  name: string
}

/**
 * Filter for the unified row entry: empty query browses everything, a query
 * matches name and article number, diacritics-folded (same folding as
 * ArticleCombobox so the two article surfaces agree on what matches).
 */
export function filterArticleSuggestions<T extends ArticleSuggestion>(
  articles: T[],
  query: string,
): T[] {
  const q = foldText(query.trim())
  if (!q) return articles
  return articles.filter((a) => foldText(`${a.article_number ?? ''} ${a.name}`).includes(q))
}

/** The cells of a committed product row that the entry row's ghost cells stand in for. */
export type EntryGhostCell = 'quantity' | 'unit' | 'unit_price' | 'vat_rate'

export interface EntryKeyInput {
  key: string
  /** Shift held: Shift+Tab navigates backwards and never commits. */
  shiftKey?: boolean
  /**
   * An IME composition is open (issue #2447). Android keyboards (Gboard
   * autocorrecting a free-text description) report every keydown during a
   * composition as keyCode 229 / key 'Unidentified', including the action
   * key: acting on one would commit the row with the pre-correction text.
   * Derive it with isComposingKey so every caller reads the event the same
   * way.
   */
  composing?: boolean
  query: string
  /** The suggestion popover is open. */
  open: boolean
  /** Index of the highlighted suggestion, -1 for none. */
  activeIdx: number
  matchCount: number
}

export type EntryKeyAction =
  /**
   * focus: where the caret goes once the article row is added. 'entry' keeps
   * it in the entry row for the next article (the line keeps quantity 1);
   * 'quantity' puts it in the new row's Antal, for a line whose quantity
   * differs.
   */
  | { kind: 'article'; index: number; focus: 'entry' | 'quantity' }
  | { kind: 'free_text'; text: string }
  | { kind: 'none' }

/**
 * Whether a key event is an IME composition artefact rather than a real key
 * press. `isComposing` is the standard signal; `keyCode === 229` is the
 * legacy one Android/Chrome still sends (and the only one some Gboard
 * versions send), and a key of 'Unidentified' is what comes with it.
 */
export function isComposingKey(event: {
  isComposing?: boolean
  keyCode?: number
  key?: string
}): boolean {
  return Boolean(event.isComposing) || event.keyCode === 229 || event.key === 'Unidentified'
}

/**
 * What Enter and Tab do in the unified entry row. Both commit: a highlighted
 * article wins, otherwise the typed text becomes a free-text row. On an
 * article Enter stays in the entry row for the next one and Tab goes on to
 * the new row's quantity, so a line whose quantity is not 1 costs no click
 * (a rental invoice with a number of days on every row). With nothing
 * typed neither commits: Enter is swallowed by the caller (never submits the
 * form) and Tab passes through so the row is not a focus trap.
 *
 * A composing key never commits. Touch keyboards have no Tab at all, so the
 * keyboard is only one way into a row: the ghost cells, the suggestion list
 * and the "Lägg till rad" button commit without one (issue #2447).
 */
export function resolveEntryKey(input: EntryKeyInput): EntryKeyAction {
  if (input.composing) return { kind: 'none' }
  if (input.key !== 'Enter' && input.key !== 'Tab') return { kind: 'none' }
  if (input.key === 'Tab' && input.shiftKey) return { kind: 'none' }
  if (input.open && input.activeIdx >= 0 && input.activeIdx < input.matchCount) {
    return { kind: 'article', index: input.activeIdx, focus: input.key === 'Tab' ? 'quantity' : 'entry' }
  }
  const text = input.query.trim()
  if (text) return { kind: 'free_text', text }
  return { kind: 'none' }
}
