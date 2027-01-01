import 'server-only'
import { z } from 'zod'
import { isoDateSchema } from '@/lib/invariants/zod'
import { normalizeIban } from '@/lib/cash-accounts/ledger-slots'
import { addDaysIso } from '@/lib/dates/iso'
import { archiveBankDocument, bankDocumentName, bankRowsSince, bookedRowIds, matchBankItems, toOre, type ArchiveContext, type BankRow } from '@/lib/bank-browser/bank-row-documents'
import { buildPaymentDetailsPdf } from './payment-details-pdf'
import { receivedFileType } from '@/lib/core/documents/file-type'

/**
 * What the Northmill sync's login read about each row (readDetails in
 * northmill-payment-session.mjs): the bank's own transaction id and type, and the executed
 * payments with their recipients. A statement line says "Anna −7 000"; this says the money
 * went to which account, and fetches the bank's receipt for the row as its underlag.
 */

const isoDate = isoDateSchema
const text = z.string().max(200).nullable()
export const northmillDetails = z.object({
  from: isoDate,
  to: isoDate,
  accounts: z.array(z.object({
    cashAccountId: z.uuid(),
    /** The bank's IBAN of the account (no spaces, upper case), null when it gave none. */
    iban: z.string().regex(/^[A-Z]{2}\d{2}[A-Z0-9]{10,30}$/).nullable().optional(),
    transactions: z.array(z.object({
      transactionId: z.uuid(), type: z.string().max(60).nullable(), title: text, date: isoDate, amount: z.number().finite(),
      /** The portal's detail view of an outgoing row ("Bankgironummer" 5050-1055, ...). */
      facts: z.array(z.object({ label: z.string().max(60), text: z.string().max(120) })).max(12).optional(),
    })).max(2000),
    completed: z.array(z.object({
      executionDate: isoDate, amount: z.number().finite(), message: text, transferMethod: z.string().max(40).nullable(),
      recipientName: text, recipientAccount: z.string().max(40).nullable(), recipientAccountType: z.string().max(40).nullable(),
    })).max(500),
  })).max(6),
})
export type NorthmillDetails = z.infer<typeof northmillDetails>
type Completed = NorthmillDetails['accounts'][number]['completed'][number]

/** Receipts asked for in one sync, the newest rows first: as many as the worker hands out. */
export const MAX_RECEIPTS_PER_SYNC = 25

export interface NorthmillDetailsSummary {
  /** Rows that now say where their money went. */
  counterparties: number
  /** Rows that got the bank's receipt as underlag. */
  receipts: number
  /** Rows that now name the other of the company's own accounts the money moved to or from. */
  transfers: number
}

export type ReceiptRequest = { cashAccountId: string; transactionId: string }
export type FetchReceipts = (asked: ReceiptRequest[]) => Promise<{ cashAccountId: string; transactionId: string; pdf: string }[]>

type Facts = NonNullable<NorthmillDetails['accounts'][number]['transactions'][number]['facts']>

/** The giro an outgoing row's detail view names, as the payment list would: the number and its type. */
export function giroOfFacts(facts: Facts | undefined): { account: string; type: 'BankGiroNumber' | 'PlusGiroNumber' } | null {
  for (const { label, text: value } of facts ?? []) {
    const name = label.trim().toLocaleLowerCase('sv-SE'), number = value.trim()
    if (name === 'bankgironummer' && /^\d{3,4}-\d{4}$/.test(number)) return { account: number, type: 'BankGiroNumber' }
    if (name === 'plusgironummer' && /^\d{1,7}-\d$/.test(number)) return { account: number, type: 'PlusGiroNumber' }
  }
  return null
}

/** The file name the sync gives the bank's plain receipt: one it may replace with the fuller underlag. */
const RECEIPT_PREFIX = 'Northmill kvittens '

/** The bank's type of a move between two accounts of the same customer. */
const OWN_ACCOUNT_TRANSFER = 'OwnAccountTransfer'

type Read = { cashAccountId: string; pairs: { row: BankRow; item: NorthmillDetails['accounts'][number]['transactions'][number] }[] }

/**
 * The bank's IBAN of each listed account, stored on its cash account when that has none and no
 * other cash account of the company carries it. Returns the accounts whose stored IBAN is the
 * bank's: only those can be named as the other side of a transfer (own-account-detector.ts
 * pairs a row by its counterparty IBAN against the cash accounts' IBANs).
 */
async function ownAccountIbans(ctx: ArchiveContext, accounts: NorthmillDetails['accounts']): Promise<Map<string, string>> {
  const known = new Map<string, string>()
  const listed = accounts.filter((a) => a.iban)
  if (listed.length === 0) return known
  const { data, error } = await ctx.supabase.from('cash_accounts').select('id, iban').eq('company_id', ctx.companyId)
  if (error) { ctx.log.warn('northmill account ibans not read', { code: error.code }); return known }
  const rows = (data ?? []) as { id: string; iban: string | null }[]
  for (const account of listed) {
    const iban = account.iban as string
    const own = rows.find((row) => row.id === account.cashAccountId)
    if (!own) continue
    const stored = normalizeIban(own.iban)
    if (stored === iban) { known.set(account.cashAccountId, iban); continue }
    // Another IBAN on the account, or this one on another account: a person's or a bank link's choice, left as it is.
    if (stored || rows.some((row) => row.id !== own.id && normalizeIban(row.iban) === iban)) continue
    const { error: storeError } = await ctx.supabase.from('cash_accounts').update({ iban }).eq('company_id', ctx.companyId).eq('id', own.id).is('iban', null)
    if (storeError) { ctx.log.warn('northmill account iban not stored', { code: storeError.code }); continue }
    known.set(account.cashAccountId, iban)
  }
  return known
}

/**
 * Rows that are one leg of a move between two of the company's listed accounts: the bank calls
 * both legs an own-account transfer, on the same day, for the opposite amount. Exactly one such
 * leg on the other accounts, or the row is left as it is.
 */
async function nameOwnTransfers(ctx: ArchiveContext, read: Read[], ibans: Map<string, string>): Promise<number> {
  let named = 0
  for (const account of read) {
    for (const { row, item } of account.pairs) {
      if (item.type !== OWN_ACCOUNT_TRANSFER || row.counterparty_iban || row.journal_entry_id || !ibans.has(account.cashAccountId)) continue
      const legs = read.filter((other) => other.cashAccountId !== account.cashAccountId && ibans.has(other.cashAccountId)).flatMap((other) =>
        other.pairs.filter(({ item: leg }) => leg.type === OWN_ACCOUNT_TRANSFER && leg.date === item.date && toOre(leg.amount) === -toOre(item.amount))
          .map(() => other.cashAccountId))
      if (legs.length !== 1) continue
      const { error } = await ctx.supabase.from('transactions').update({ counterparty_iban: ibans.get(legs[0]) })
        .eq('company_id', ctx.companyId).eq('id', row.id).is('counterparty_iban', null)
      if (error) ctx.log.warn('northmill transfer not named', { code: error.code })
      else named++
    }
  }
  return named
}

const same = (a: string | null, b: string | null) => (a ?? '').trim().toLocaleLowerCase('sv-SE') === (b ?? '').trim().toLocaleLowerCase('sv-SE')

/**
 * How many days before its bank row a payment may have been executed: a bankgiro payment executed
 * on a Monday is on the account on the Tuesday, and one before a weekend or holiday later still.
 */
export const SETTLEMENT_DAYS = 4

/** The executed payment an outgoing row is, when exactly one has its amount and message and was executed up to SETTLEMENT_DAYS before it. */
export function paymentOfRow(row: Pick<BankRow, 'date' | 'amount' | 'description'>, completed: readonly Completed[]): Completed | null {
  if (Number(row.amount) >= 0) return null
  const earliest = addDaysIso(row.date, -SETTLEMENT_DAYS)
  const found = completed.filter((p) => p.executionDate <= row.date && p.executionDate >= earliest && toOre(p.amount) === -toOre(Number(row.amount)) && same(p.message, row.description))
  return found.length === 1 ? found[0] : null
}

/** The rows' documents that are a plain Northmill receipt an earlier sync archived. */
async function syncReceipts(ctx: ArchiveContext, rows: readonly BankRow[]): Promise<Set<string>> {
  const ids = [...new Set(rows.map((row) => row.document_id).filter((id): id is string => Boolean(id)))]
  if (ids.length === 0) return new Set()
  const { data, error } = await ctx.supabase.from('document_attachments').select('id, file_name, upload_source').eq('company_id', ctx.companyId).in('id', ids)
  if (error) { ctx.log.warn('northmill receipts on rows not read', { code: error.code }); return new Set() }
  return new Set(((data ?? []) as { id: string; file_name: string; upload_source: string | null }[])
    .filter((d) => d.upload_source === 'system' && d.file_name.startsWith(RECEIPT_PREFIX)).map((d) => d.id))
}

export async function applyNorthmillDetails(ctx: ArchiveContext, report: unknown, fetchReceipts: FetchReceipts): Promise<NorthmillDetailsSummary> {
  const summary: NorthmillDetailsSummary = { counterparties: 0, receipts: 0, transfers: 0 }
  const parsed = northmillDetails.safeParse(report)
  if (!parsed.success) { ctx.log.warn('northmill details unreadable'); return summary }
  type Wanted = ReceiptRequest & { row: BankRow; title: string | null; payment: Completed | null; facts: Facts; details: boolean }
  const wanted: Wanted[] = []
  const read: Read[] = []
  const readAt = new Date().toISOString()
  for (const account of parsed.data.accounts) {
    const rows = await bankRowsSince(ctx.supabase, ctx.companyId, account.cashAccountId, parsed.data.from)
    const plainReceipts = await syncReceipts(ctx, rows)
    const matched = matchBankItems(rows, account.transactions.map((t) => ({ ...t, amountOre: toOre(t.amount), text: t.title })))
    // Underlag for what is still to be reviewed and booked: a booked row is the person's.
    const booked = await bookedRowIds(ctx.supabase, rows.filter((row) => matched.has(row.id)))
    const pairs: Read['pairs'] = []
    read.push({ cashAccountId: account.cashAccountId, pairs })
    for (const row of rows) {
      const item = matched.get(row.id)
      if (!item) continue
      pairs.push({ row, item })
      // Where the money went, on a row nobody has named yet. A booked row is left as booked.
      const payment = row.journal_entry_id ? null : paymentOfRow(row, account.completed)
      const giro = row.journal_entry_id || Number(row.amount) >= 0 ? null : giroOfFacts(item.facts)
      const name = row.merchant_name ? null : (payment?.recipientName ?? null)
      const paidTo = row.counterparty_account ? null : (payment?.recipientAccount ?? giro?.account ?? null)
      if (name || paidTo) {
        const { error } = await ctx.supabase
          .from('transactions')
          .update({ merchant_name: name ?? row.merchant_name, counterparty_account: paidTo ?? row.counterparty_account })
          .eq('company_id', ctx.companyId)
          .eq('id', row.id)
        if (error) ctx.log.warn('northmill counterparty not stored', { code: error.code })
        else summary.counterparties++
      }
      // The underlag: an open outgoing row with something to say where the money went gets the
      // details page and the receipt, also in place of the plain receipt an earlier sync gave it.
      const facts = item.facts ?? []
      const details = !row.journal_entry_id && Number(row.amount) < 0 && (Boolean(payment) || facts.length > 0)
      if (!booked.has(row.id) && (!row.document_id || (details && plainReceipts.has(row.document_id)))) {
        wanted.push({ cashAccountId: account.cashAccountId, transactionId: item.transactionId, row, title: item.title, payment, facts, details })
      }
    }
  }
  summary.transfers = await nameOwnTransfers(ctx, read, await ownAccountIbans(ctx, parsed.data.accounts))
  const asked = wanted.sort((a, b) => (a.row.date < b.row.date ? 1 : a.row.date > b.row.date ? -1 : 0)).slice(0, MAX_RECEIPTS_PER_SYNC)
  if (asked.length === 0) return summary
  const receipts = await fetchReceipts(asked.map(({ cashAccountId, transactionId }) => ({ cashAccountId, transactionId })))
    .catch((error: unknown) => { ctx.log.warn('northmill receipts not read', { error: error instanceof Error ? error.name : 'unknown' }); return [] })
  for (const receipt of receipts) {
    const target = asked.find((a) => a.transactionId === receipt.transactionId && a.cashAccountId === receipt.cashAccountId)
    if (!target) continue
    const pdf = Buffer.from(receipt.pdf, 'base64')
    if (receivedFileType(pdf, '') !== 'application/pdf') continue
    const combined = target.details
      ? await buildPaymentDetailsPdf({ row: target.row, payment: target.payment, facts: target.facts, readAt }, pdf)
        .catch((error: unknown) => { ctx.log.warn('northmill payment details page not built', { error: error instanceof Error ? error.name : 'unknown' }); return null })
      : null
    if (target.details && !combined) continue
    const archived = await archiveBankDocument(ctx, target.row, combined
      ? { key: `northmill-payment:${receipt.transactionId}`, name: bankDocumentName('Northmill', 'betalning', target.row.date, target.title), pdf: combined }
      : { key: `northmill-receipt:${receipt.transactionId}`, name: bankDocumentName('Northmill', 'kvittens', target.row.date, target.title), pdf })
    if (archived) summary.receipts++
  }
  return summary
}
