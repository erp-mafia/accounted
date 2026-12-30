import { randomUUID } from 'crypto'
import type { SupabaseClient } from '@supabase/supabase-js'
import type { InvoiceItem, StoredDeductionBuyer } from '@/types'
import { createLogger } from '@/lib/logger'
import { equalOre } from '@/lib/money'
import { isKronorCurrency } from '@/lib/bookkeeping/currency-utils'
import { isMissingColumnError } from '@/lib/pending-operations/agent-reason'
import {
  decryptPersonnummer,
  encryptPersonnummer,
  expandPersonnummerTo12,
  extractLast4,
  maskPersonnummer,
  validatePersonnummer,
} from '@/lib/salary/personnummer'
import {
  DEDUCTION_BUYERS_MIN,
  DEDUCTION_BUYER_ERRORS,
  buyerSplitError,
  isCustomerName,
  parseShares,
  sharePercent,
  splitInvoiceDeduction,
  type BuyerDeduction,
  type ShareHolder,
} from './deduction-buyers'

const log = createLogger('invoices/deduction-buyers')

/**
 * invoices.deduction_buyers: the buyers who share an invoice's
 * skattereduktion, when they are two or more. A single buyer stays in
 * deduction_personnummer_encrypted / _last4, and those are null whenever the
 * list is set (CHECK invoices_deduction_buyers_shape): code that does not
 * know the list then finds no buyer and stops, never one buyer who gets
 * everything.
 *
 * Server only: the personnummer are sealed and opened here.
 */

/** A buyer as a form, the API or a staged operation gives it. */
export interface DeductionBuyerInput {
  /** A stored buyer of the same draft: its number is kept when none is given. */
  id?: string | null
  name?: string | null
  /** Plaintext, 10 or 12 digits. Never stored. */
  personnummer?: string | null
  /** Already sealed (a staged operation holds no plaintext). */
  personnummer_encrypted?: string | null
  /** Percent, at most two decimals; none on any buyer means equal parts. */
  share_percent?: number | null
}

/** The stored list, or null for an invoice with one buyer or none. */
export function storedDeductionBuyers(
  invoice: { deduction_buyers?: StoredDeductionBuyer[] | null } | null | undefined,
): StoredDeductionBuyer[] | null {
  const buyers = invoice?.deduction_buyers
  return Array.isArray(buyers) && buyers.length >= DEDUCTION_BUYERS_MIN ? buyers : null
}

/** What decides whether an invoice row can have a list that was not read with it. */
interface MaybeSharedInvoice {
  id: string
  deduction_total?: number | string | null
  deduction_personnummer_encrypted?: string | null
  deduction_personnummer_last4?: string | null
  deduction_buyers?: StoredDeductionBuyer[] | null
}

/**
 * The same row with its buyers, for a read that names its columns. The list is
 * asked for on its own, and only for an invoice with a deduction (no list is
 * saved on 0 kr) and no single buyer: the code is live some minutes before the migration that adds the
 * column, and a named column the database does not know fails the whole read.
 * Until then nothing can have a list, so a missing column is none.
 */
export async function withDeductionBuyers<T extends MaybeSharedInvoice>(
  supabase: SupabaseClient,
  companyId: string,
  invoice: T,
): Promise<T & { deduction_buyers?: StoredDeductionBuyer[] | null }> {
  if (invoice.deduction_buyers !== undefined) return invoice
  if (invoice.deduction_personnummer_encrypted || invoice.deduction_personnummer_last4) return invoice
  if (!(Number(invoice.deduction_total ?? 0) > 0)) return invoice
  const { data, error } = await supabase
    .from('invoices')
    .select('deduction_buyers')
    .eq('id', invoice.id)
    .eq('company_id', companyId)
    .maybeSingle()
  if (error && !isMissingColumnError(error)) throw error
  const buyers = (data as { deduction_buyers?: StoredDeductionBuyer[] | null } | null)?.deduction_buyers
  return { ...invoice, deduction_buyers: buyers ?? null }
}

/** The 12 digits of a sealed number, or null when it cannot be opened. */
export function openBuyerPersonnummer(sealed: string): string | null {
  try {
    const digits = decryptPersonnummer(sealed).replace(/\D/g, '')
    return digits.length === 12 ? digits : null
  } catch (err) {
    log.error('buyer personnummer decrypt failed', { reason: err instanceof Error ? err.message : String(err) })
    return null
  }
}

type ShownItem = Pick<
  InvoiceItem,
  'line_type' | 'deduction_type' | 'work_type' | 'line_total' | 'vat_amount' | 'deduction_amount'
>
type SharedInvoice = { deduction_buyers?: StoredDeductionBuyer[] | null; deduction_total?: number | string | null }

/**
 * Each buyer's kronor, or null when they cannot be stated: the split is
 * refused, or does not add up to the deduction the invoice states (a partial
 * credit note can carry öre). A credit note's rows are negative; it credits
 * the same split.
 */
function buyerAmounts(
  buyers: readonly ShareHolder[],
  invoice: Pick<SharedInvoice, 'deduction_total'>,
  items: readonly ShownItem[],
): BuyerDeduction[] | null {
  const split = splitInvoiceDeduction(
    items.map((item) => ({
      ...item,
      line_total: Math.abs(item.line_total ?? 0),
      vat_amount: Math.abs(item.vat_amount ?? 0),
      deduction_amount: Math.abs(item.deduction_amount ?? 0),
    })),
    buyers,
  )
  if (!split.ok) return null
  const stated = Math.abs(Number(invoice.deduction_total ?? 0))
  return equalOre(split.buyers.reduce((sum, buyer) => sum + buyer.total, 0), stated) ? split.buyers : null
}

/** A buyer as people and agents see it: the number masked, never the last four digits beside it. */
export interface ShownDeductionBuyer {
  id: string
  name: string
  /** YYYYMMDD-XXXX, or null when the stored number cannot be read. */
  personnummer_masked: string | null
  /** Percent, null when the buyers share equally. */
  share_percent: number | null
  /** Whole kronor of the skattereduktion, null when it cannot be stated. */
  amount: number | null
  /** The same per kind, only on an invoice with both ROT and RUT. */
  amount_by_type?: BuyerDeduction['byKind']
}

/** The buyers of an invoice for the PDF, the invoice page, the editor and MCP; null for one buyer. */
export function shownDeductionBuyers(
  invoice: SharedInvoice,
  items: readonly ShownItem[],
): ShownDeductionBuyer[] | null {
  const buyers = storedDeductionBuyers(invoice)
  return buyers && describeBuyers(buyers, invoice, items)
}

function describeBuyers(
  buyers: readonly StoredDeductionBuyer[],
  invoice: SharedInvoice,
  items: readonly ShownItem[],
): ShownDeductionBuyer[] {
  const amounts = buyerAmounts(buyers, invoice, items)
  return buyers.map((buyer, i) => {
    const number = openBuyerPersonnummer(buyer.personnummer_encrypted)
    return {
      id: buyer.id,
      name: buyer.name,
      personnummer_masked: number ? maskPersonnummer(number) : null,
      share_percent: sharePercent(buyer),
      ...shownAmount(amounts?.[i]),
    }
  })
}

function shownAmount(part: BuyerDeduction | undefined): Pick<ShownDeductionBuyer, 'amount' | 'amount_by_type'> {
  if (!part) return { amount: null }
  return { amount: part.total, ...(Object.keys(part.byKind).length > 1 ? { amount_by_type: part.byKind } : {}) }
}

/**
 * The buyers as typed so far, for the editor's preview: nothing is refused
 * here, a number or an amount that cannot be stated yet is left out.
 * `customer.masked` is the number a buyer with the customer's name falls back to.
 */
export function typedDeductionBuyers(
  input: readonly DeductionBuyerInput[] | null | undefined,
  invoice: { deduction_total: number },
  items: readonly ShownItem[],
  customer: { name: string | null; masked: string | null },
): Omit<ShownDeductionBuyer, 'id'>[] | null {
  if (!input || input.length < DEDUCTION_BUYERS_MIN) return null
  const shares = parseShares(input.map((buyer) => buyer.share_percent))
  const amounts = shares.ok ? buyerAmounts(shares.shares.map((share_bp) => ({ share_bp })), invoice, items) : null
  return input.map((buyer, i) => {
    const typed = buyer.personnummer?.trim()
    const number = typed ? expandPersonnummerTo12(typed) : null
    return {
      name: buyer.name?.trim() ?? '',
      personnummer_masked: number
        ? maskPersonnummer(number)
        : !typed && isCustomerName(buyer.name, customer.name) ? customer.masked : null,
      // 0 stands for a share that cannot be read (buyersPayload).
      share_percent: buyer.share_percent || null,
      ...shownAmount(amounts?.[i]),
    }
  })
}

/** A buyer in the v1 API, which states the last four digits as it does for a single buyer. */
export interface ApiDeductionBuyer {
  id: string
  name: string
  personnummer_last4: string
  share_percent: number | null
  amount: number | null
}

export function apiDeductionBuyers(
  invoice: SharedInvoice,
  items: readonly ShownItem[],
): ApiDeductionBuyer[] | null {
  const buyers = storedDeductionBuyers(invoice)
  if (!buyers) return null
  const amounts = buyerAmounts(buyers, invoice, items)
  return buyers.map((buyer, i) => ({
    id: buyer.id,
    name: buyer.name,
    personnummer_last4: buyer.personnummer_last4,
    share_percent: sharePercent(buyer),
    amount: amounts?.[i]?.total ?? null,
  }))
}

/** The buyers for a v1 read, which names neither them nor the rows their kronor come from. */
export async function fetchApiDeductionBuyers(
  supabase: SupabaseClient,
  companyId: string,
  invoice: MaybeSharedInvoice,
): Promise<ApiDeductionBuyer[] | null> {
  const shared = await withDeductionBuyers(supabase, companyId, invoice)
  if (!storedDeductionBuyers(shared)) return null
  const { data: items, error } = await supabase
    .from('invoice_items')
    .select('line_type, deduction_type, work_type, line_total, vat_amount, deduction_amount')
    .eq('invoice_id', invoice.id)
  if (error) throw error
  return apiDeductionBuyers(shared, (items ?? []) as ShownItem[])
}

/** Built invoice fields as a v1 preview shows them: nothing sealed goes out. */
export function withoutSealedNumbers<
  T extends SharedInvoice & { deduction_personnummer_encrypted?: string | null },
>(
  fields: T,
  items: readonly ShownItem[],
): Omit<T, 'deduction_personnummer_encrypted' | 'deduction_buyers'> & { deduction_buyers?: ApiDeductionBuyer[] } {
  const { deduction_personnummer_encrypted: _sealed, deduction_buyers: _buyers, ...shown } = fields
  const buyers = apiDeductionBuyers(fields, items)
  return buyers ? { ...shown, deduction_buyers: buyers } : shown
}

/** The invoice's customer, with the sealed number the draft or the customer card has for them. */
export interface CustomerNumber {
  name: string | null
  encrypted: string | null
}

export type ResolvedDeductionBuyers =
  | { ok: true; buyers: StoredDeductionBuyer[] }
  | { ok: false; error: string }

/**
 * The buyers to store, from what was given. Each number is the one given, or
 * the stored one of the buyer with the same id. A buyer who brings neither
 * gets the number the draft or the customer card has, when they are that
 * customer (isCustomerName): adding a second buyer to a draft must not ask for
 * the customer's number again. One buyer without a name is the customer too,
 * as when the invoice's one personnummer field is empty.
 */
export function resolveDeductionBuyers(
  input: readonly DeductionBuyerInput[],
  context: {
    currency: string | null | undefined
    existing: readonly StoredDeductionBuyer[] | null
    customer: CustomerNumber
  },
): ResolvedDeductionBuyers {
  const refuse = (error: string): ResolvedDeductionBuyers => ({ ok: false, error })
  const alone = input.length < DEDUCTION_BUYERS_MIN
  if (!alone && !isKronorCurrency(context.currency)) {
    return refuse(DEDUCTION_BUYER_ERRORS.currency)
  }
  const shares = parseShares(input.map((buyer) => buyer.share_percent))
  if (!shares.ok) return refuse(shares.error)

  const storedById = new Map((context.existing ?? []).map((buyer) => [buyer.id, buyer]))
  const buyers: StoredDeductionBuyer[] = []
  const numbers = new Set<string>()
  for (const [index, given] of input.entries()) {
    const name = given.name?.trim() ?? ''
    if (!name && !alone) return refuse(DEDUCTION_BUYER_ERRORS.nameMissing)
    const who = name || 'köparen'
    const stored = given.id ? storedById.get(given.id) : undefined

    const typed = given.personnummer?.trim() ?? ''
    let number: string | null
    let sealed: string | null = null
    if (typed) {
      const expanded = expandPersonnummerTo12(typed)
      number = expanded && validatePersonnummer(expanded).valid ? expanded : null
      if (!number) return refuse(DEDUCTION_BUYER_ERRORS.personnummerInvalid(who))
    } else {
      sealed =
        given.personnummer_encrypted ??
        stored?.personnummer_encrypted ??
        (!name || isCustomerName(name, context.customer.name) ? context.customer.encrypted : null)
      if (!sealed) return refuse(DEDUCTION_BUYER_ERRORS.personnummerMissing(who))
      number = openBuyerPersonnummer(sealed)
      if (!number || !validatePersonnummer(number).valid) return refuse(DEDUCTION_BUYER_ERRORS.personnummerInvalid(who))
    }
    if (numbers.has(number)) return refuse(DEDUCTION_BUYER_ERRORS.personnummerRepeated)
    numbers.add(number)

    buyers.push({
      id: stored?.id ?? randomUUID(),
      name,
      personnummer_encrypted: sealed ?? encryptPersonnummer(number),
      personnummer_last4: extractLast4(number),
      share_bp: shares.shares[index],
    })
  }
  return { ok: true, buyers }
}

/**
 * The buyers a draft would have after an edit, as the approver sees them:
 * refused where the builder would refuse them at approval. `given` is the
 * edit's list (sealed), or undefined when it leaves the stored buyers as they
 * are; `lines` are the rows the draft would have.
 */
export function editedDeductionBuyers(
  given: readonly DeductionBuyerInput[] | undefined,
  draft: {
    currency: string | null | undefined
    existing: readonly StoredDeductionBuyer[] | null
    customer: CustomerNumber
    lines: readonly ShownItem[]
  },
): { ok: true; buyers: ShownDeductionBuyer[] } | { ok: false; error: string } {
  const claimed = draft.lines.filter((line) => line.deduction_type)
  if (claimed.length === 0) {
    return given ? { ok: false, error: DEDUCTION_BUYER_ERRORS.noDeduction } : { ok: true, buyers: [] }
  }
  let buyers: readonly StoredDeductionBuyer[] = draft.existing ?? []
  if (given) {
    const resolved = resolveDeductionBuyers(given, draft)
    if (!resolved.ok) return resolved
    buyers = resolved.buyers
  }
  if (buyers.length === 0) return { ok: true, buyers: [] }
  const split = splitInvoiceDeduction(claimed, buyers)
  if (!split.ok && buyers.length >= DEDUCTION_BUYERS_MIN) {
    return { ok: false, error: buyerSplitError(split, buyers.map((buyer) => buyer.name)) }
  }
  const deduction_total = claimed.reduce((sum, line) => sum + (line.deduction_amount ?? 0), 0)
  if (buyers.length >= DEDUCTION_BUYERS_MIN && !(deduction_total > 0)) {
    return { ok: false, error: DEDUCTION_BUYER_ERRORS.noAmount }
  }
  return { ok: true, buyers: describeBuyers(buyers, { deduction_total }, claimed) }
}

/**
 * Seal the numbers a caller gives before they are kept anywhere: a staged
 * operation is stored and shown to the approver, so it carries the ciphertext
 * and never the digits. An invalid number is refused here, where the caller
 * can correct it.
 */
export function sealDeductionBuyers(
  input: readonly DeductionBuyerInput[],
): { ok: true; buyers: DeductionBuyerInput[] } | { ok: false; error: string } {
  const sealed: DeductionBuyerInput[] = []
  for (const { personnummer, personnummer_encrypted: _never, ...buyer } of input) {
    const typed = personnummer?.trim() ?? ''
    if (!typed) {
      sealed.push(buyer)
      continue
    }
    const expanded = expandPersonnummerTo12(typed)
    if (!expanded || !validatePersonnummer(expanded).valid) {
      return { ok: false, error: DEDUCTION_BUYER_ERRORS.personnummerInvalid(buyer.name?.trim() || 'köparen') }
    }
    sealed.push({ ...buyer, personnummer_encrypted: encryptPersonnummer(expanded) })
  }
  return { ok: true, buyers: sealed }
}
