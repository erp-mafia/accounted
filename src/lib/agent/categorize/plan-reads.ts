import type { SupabaseClient } from '@supabase/supabase-js'
import { isEntityType } from '@/lib/company/entity-type'
import { addDaysIso, todayIsoStockholm } from '@/lib/dates/iso'
import { getCompanyIdsWithCapability } from '@/lib/entitlements/has-capability'
import { CAPABILITY } from '@/lib/entitlements/keys'
import { fetchAllRows } from '@/lib/supabase/fetch-all'
import { readInSlices } from '@/lib/supabase/read-in-slices'
import { rowsWithOwnSuggestion } from '@/lib/transactions/own-suggestion'
import type { EntityType, Transaction } from '@/types'
import {
  assistantReadCap,
  assistantReadCompanyCap,
  type AssistantReadBudget,
  type AssistantReadKind,
} from './read-budget'
import { readIsFresh } from './read-shape'

/**
 * Which unbooked bank rows the assistant reads next, before anyone opens them.
 *
 * Two groups, newest first in each:
 *   1. rows whose document has been read, and that have no read made with it
 *      (none at all, or one from before the receipt was there);
 *   2. money out with no fresh read, where neither a rule of the company's own
 *      nor a learned counterpart already answers.
 * Money in without a read document is left to the person: the bank's text
 * seldom says what it is. Only rows dated today or earlier, in companies that
 * are live, not sandboxes, and have the AI capability.
 *
 * This chooses; it grants nothing. Each read is reserved against the day's
 * ceiling when it is made (./read-budget.ts).
 *
 * Both queries cross companies and are served by idx_transactions_date: the
 * second walks it from today backwards and stops at a full page, the first
 * meets it with idx_transactions_document_id.
 */

export interface PlannedRead {
  companyId: string
  entityType: EntityType
  vatRegistered: boolean
  kind: AssistantReadKind
  tx: Transaction
}

export interface PlanOptions {
  /** Reads per run, fleet-wide. */
  perRun: number
  /** Reads per company per run, so one backlog cannot starve the rest. */
  perCompany: number
  /** How far back an unbooked transaction is still worth a read. */
  windowDays: number
  /** What the day has already spent (loadAssistantReadBudget). */
  budget: AssistantReadBudget
  now?: Date
}

const TX_COLUMNS =
  'id, company_id, document_id, merchant_name, description, original_description, amount, amount_sek, date, currency, category, is_business, is_ignored, mcc_code, cash_account_id, journal_entry_id'

/** The most documents one run looks through; the window holds a few hundred. */
const MAX_DOCUMENT_ROWS = 1000
/** Rows per page of the walk over money out, and how many pages a run turns at most. */
const PAGE_ROWS = 200
const MAX_PAGES = 10
/** How many times a run reads a company's own rules and counterparts at most (a few small queries each). */
const MAX_COMPANIES_ASKED = 60

interface ReadableCompany {
  entityType: EntityType
  vatRegistered: boolean
}

type StoredRead = { transaction_id: string; underlag_key: string | null; has_underlag: boolean }

/** Service-role client: this crosses companies. A failed read is a failed run, never an empty plan. */
export async function planAssistantReads(supabase: SupabaseClient, opts: PlanOptions): Promise<PlannedRead[]> {
  const now = opts.now ?? new Date()
  const today = todayIsoStockholm(now)
  const { budget } = opts
  const planned: PlannedRead[] = []
  const companies = readableCompanies(supabase)
  const plannedPerCompany = new Map<string, number>()

  const hasRoom = (companyId: string): boolean => {
    const inRun = plannedPerCompany.get(companyId) ?? 0
    return inRun < opts.perCompany && (budget.usedByCompany.get(companyId) ?? 0) + inRun < assistantReadCompanyCap()
  }
  /** Whether the run and the day still have room for one more read of this kind. */
  const isOpen = (kind: AssistantReadKind): boolean =>
    planned.length < opts.perRun && budget.used + planned.length < assistantReadCap(kind, now)
  const plan = (tx: Transaction, company: ReadableCompany, kind: AssistantReadKind): void => {
    planned.push({ companyId: tx.company_id, ...company, kind, tx })
    plannedPerCompany.set(tx.company_id, (plannedPerCompany.get(tx.company_id) ?? 0) + 1)
  }

  if (!isOpen('document')) return []

  const openRows = () =>
    supabase
      .from('transactions')
      .select(TX_COLUMNS)
      .is('is_business', null)
      .is('journal_entry_id', null)
      .eq('is_ignored', false)
      .gte('date', addDaysIso(today, -opts.windowDays))
      .lte('date', today)
      .order('date', { ascending: false })
      .order('id')

  // 1. Rows with a document that has been read.
  const attached = await fetchAllRows<Transaction>(
    ({ from, to }) =>
      openRows().not('document_id', 'is', null).range(from, to) as unknown as PromiseLike<{
        data: Transaction[] | null
        error: { message: string } | null
      }>,
    { maxRows: MAX_DOCUMENT_ROWS },
  )
  const attachedReads = await storedReads(supabase, attached)
  const withoutUnderlag = attached.filter((tx) => {
    const read = attachedReads.get(tx.id)
    // A read made while the document was still waiting to be read carries its key and none of its text.
    return tx.amount !== 0 && !(read && readIsFresh(read, tx) && read.has_underlag)
  })
  const documentRows = await rowsWithReadDocument(supabase, withoutUnderlag)
  await companies.load(documentRows.map((tx) => tx.company_id))
  for (const tx of documentRows) {
    if (!isOpen('document')) break
    const company = companies.get(tx.company_id)
    if (company && hasRoom(tx.company_id)) plan(tx, company, 'document')
  }

  // 2. Money out that nothing of the company's own answers.
  const taken = new Set(documentRows.map((tx) => tx.id))
  let asked = 0
  for (let page = 0; page < MAX_PAGES && asked < MAX_COMPANIES_ASKED && isOpen('bank_line'); page++) {
    const { data, error } = await openRows()
      .lt('amount', 0)
      .range(page * PAGE_ROWS, (page + 1) * PAGE_ROWS - 1)
    if (error) throw new Error(`assistant read candidates failed: ${error.message}`)
    const rows = (data ?? []) as unknown as Transaction[]
    const reads = await storedReads(supabase, rows)
    const unread = rows.filter((tx) => {
      const read = reads.get(tx.id)
      return !taken.has(tx.id) && !(read && readIsFresh(read, tx))
    })
    // A row that came in since the last page pushes one already seen onto this one.
    for (const tx of unread) taken.add(tx.id)
    await companies.load(unread.map((tx) => tx.company_id))

    /** The rows of this page each company's own memory answers, asked when its first row comes up. */
    const answered = new Map<string, Set<string>>()
    for (const tx of unread) {
      if (!isOpen('bank_line')) break
      const company = companies.get(tx.company_id)
      if (!company || !hasRoom(tx.company_id)) continue
      let own = answered.get(tx.company_id)
      if (!own) {
        if (asked >= MAX_COMPANIES_ASKED) continue
        asked++
        const companyRows = unread.filter((row) => row.company_id === tx.company_id)
        own = await rowsWithOwnSuggestion(supabase, tx.company_id, company.entityType, companyRows)
        answered.set(tx.company_id, own)
      }
      if (!own.has(tx.id)) plan(tx, company, 'bank_line')
    }
    if (rows.length < PAGE_ROWS) break
  }
  return planned
}

/** The stored reads of these rows, as far as freshness goes, by transaction id. */
async function storedReads(supabase: SupabaseClient, txs: Transaction[]): Promise<Map<string, StoredRead>> {
  const { data, error } = await readInSlices<StoredRead>(txs.map((tx) => tx.id), (slice) =>
    supabase.from('transaction_assistant_reads').select('transaction_id, underlag_key, has_underlag').in('transaction_id', slice),
  )
  if (error) throw new Error(`assistant read freshness failed: ${error.message}`)
  return new Map(data.map((read) => [read.transaction_id, read]))
}

/**
 * The rows whose document has been read, in the order given: the document's
 * own reading, or else the one of the inbox item that holds the document and
 * is matched to the row. Both are what gatherUnderlag (./underlag.ts) gives
 * the model.
 */
async function rowsWithReadDocument(supabase: SupabaseClient, txs: Transaction[]): Promise<Transaction[]> {
  const documentIds = [...new Set(txs.flatMap((tx) => tx.document_id ?? []))]
  const documents = await readInSlices<{ id: string }>(documentIds, (slice) =>
    supabase.from('document_attachments').select('id').in('id', slice).not('extracted_data', 'is', null),
  )
  const read = new Set(documents.data.map((row) => row.id))
  const items = await readInSlices<{ matched_transaction_id: string | null }>(
    documentIds.filter((id) => !read.has(id)),
    (slice) =>
      supabase
        .from('invoice_inbox_items')
        .select('matched_transaction_id')
        .in('document_id', slice)
        .not('extracted_data', 'is', null),
  )
  const error = documents.error ?? items.error
  if (error) throw new Error(`assistant read documents failed: ${error.message}`)
  const matched = new Set(items.data.map((row) => row.matched_transaction_id))
  return txs.filter((tx) => matched.has(tx.id) || (tx.document_id != null && read.has(tx.document_id)))
}

/**
 * The companies a read may be made for, asked in bulk and once per run:
 * live, with the AI capability, not a sandbox, and with a legal form that
 * can be read. The form and the VAT status decide the answer, so neither is
 * ever guessed.
 */
function readableCompanies(supabase: SupabaseClient) {
  const known = new Map<string, ReadableCompany | null>()
  return {
    get: (companyId: string): ReadableCompany | null => known.get(companyId) ?? null,
    async load(companyIds: string[]): Promise<void> {
      const ids = [...new Set(companyIds)].filter((id) => !known.has(id))
      if (ids.length === 0) return
      const capable = [...(await getCompanyIdsWithCapability(supabase, ids, CAPABILITY.ai))]
      const [companies, settings] = await Promise.all([
        readInSlices<{ id: string; entity_type: unknown }>(capable, (slice) =>
          supabase.from('companies').select('id, entity_type').in('id', slice),
        ),
        readInSlices<{ company_id: string; vat_registered: boolean | null; is_sandbox: boolean | null }>(capable, (slice) =>
          supabase.from('company_settings').select('company_id, vat_registered, is_sandbox').in('company_id', slice),
        ),
      ])
      const error = companies.error ?? settings.error
      if (error) throw new Error(`assistant read companies failed: ${error.message}`)
      const settingsOf = new Map(settings.data.map((row) => [row.company_id, row]))
      for (const id of ids) known.set(id, null)
      for (const { id, entity_type } of companies.data) {
        const own = settingsOf.get(id)
        if (own?.is_sandbox || !isEntityType(entity_type)) continue
        known.set(id, { entityType: entity_type, vatRegistered: own?.vat_registered ?? false })
      }
    },
  }
}
