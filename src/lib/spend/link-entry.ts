import type { SupabaseClient } from '@supabase/supabase-js'
import { createServiceClientNoCookies } from '@/lib/auth/api-keys'
import { checkDocumentLink, linkDocumentToVoucher } from '@/lib/documents/link-document'
import { linkBasisColumns } from '@/lib/links/stamp'
import type { Logger } from '@/lib/logger'
import type { OperationContext, OperationOutcome, OperationWarning } from '@/lib/operations/types'
import { toNumber } from './types'

/**
 * A card expense closed by the verifikat a person booked by hand.
 *
 * Some expenses are never booked from Kortköp: representation with Swedish
 * VAT (SPEND_ITEM_REPRESENTATION_VAT: the deduction is capped per person and
 * occasion, which the expense does not say), reverse charge whose receipt
 * has not arrived (SPEND_ITEM_REVERSE_CHARGE_HELD), and an expense whose
 * Kortköp verifikat a plain storno reversed. A person books those by hand
 * and links the verifikat here; the expense then reads booked, as one
 * booked from Kortköp does (normalizeItemSummary: booked is having a
 * verifikat).
 *
 * Nothing in the books changes (BFL 5 kap 5 §): the link is a pointer on the
 * expense, written with who and when by link_spend_item_to_entry, which also
 * holds the rules (spend_item_link_verdict, migration 20261214113517, the
 * one place they are written). The receipts that came with the expense
 * become the verifikat's underlag through the document link path every door
 * uses (lib/documents/link-document.ts): a receipt nothing holds is linked;
 * one the reversed Kortköp verifikat holds gets a byte-identical copy and
 * stays where it is; nothing is moved or deleted. A receipt another
 * verifikat holds, or one struck from this verifikat, refuses the link: the
 * verifikat would rest on a receipt that is someone else's underlag.
 *
 * Nothing here reads a tax rule: the person decided how the expense books
 * when they booked the verifikat. The link only checks that the verifikat
 * carries the expense's amount, and asks the person to confirm when it does
 * not.
 */

export interface LinkSpendItemInput {
  item_id: string
  /** The verifikat the person booked by hand. */
  journal_entry_id: string
  /** raw_sha256 of the expense the person looked at; refused if it changed since. */
  expected_raw_sha256?: string
  /** The verifikat the expense was linked to when the person looked (null: none); refused if that changed since. */
  expected_current_entry_id?: string | null
  /** Link a verifikat that books no line of the expense's amount; a person compared them. */
  confirm_amount_difference?: boolean
}

export interface LinkSpendItemResult {
  item_id: string
  journal_entry_id: string
  voucher_series: string | null
  voucher_number: number | null
  entry_date: string
  /** Receipts linked as underlag of the verifikat. */
  linked_documents: number
  /** Receipts the reversed verifikat keeps, copied onto this one. */
  copied_documents: number
  /** The Kortköp verifikat a plain storno reversed, when the expense was linked to it. */
  released_entry_id: string | null
}

/** What spend_item_link_verdict answers. */
interface LinkVerdict {
  verdict: string
  /** The verifikat the expense's link names now (none when it named a cancelled draft). */
  current_entry_id: string | null
  /** The verifikat a plain storno reversed that released the expense: the one its link names, else the latest. */
  released_entry_id: string | null
  storno_entry_id: string | null
  /** Every verifikat of the expense a plain storno released; the receipts they hold are copied, never moved. */
  released_entry_ids: string[] | null
  amount_matches: boolean | null
}

/** The structured error of each refusal the rules give. */
const VERDICT_CODES: Record<string, string> = {
  item_not_found: 'SPEND_ITEM_NOT_FOUND',
  not_bookable: 'SPEND_ITEM_NOT_BOOKABLE',
  not_received: 'SPEND_ITEM_NOT_RECEIVED',
  already_booked: 'SPEND_ITEM_ALREADY_BOOKED',
  entry_not_found: 'SPEND_LINK_ENTRY_NOT_FOUND',
  entry_not_posted: 'SPEND_LINK_ENTRY_NOT_POSTED',
  entry_not_hand_booked: 'SPEND_LINK_ENTRY_NOT_HAND_BOOKED',
  entry_corrected: 'SPEND_LINK_ENTRY_CORRECTED',
  entry_taken: 'SPEND_LINK_ENTRY_TAKEN',
  entry_before_storno: 'SPEND_LINK_ENTRY_BEFORE_STORNO',
  changed: 'SPEND_ITEM_CHANGED',
}

function refusal(verdict: string, details: Record<string, unknown>): { ok: false; code: string; details: Record<string, unknown> } {
  return { ok: false, code: VERDICT_CODES[verdict] ?? 'SPEND_LINK_FAILED', details: { ...details, verdict } }
}

async function readVerdict(
  supabase: SupabaseClient,
  companyId: string,
  itemId: string,
  entryId: string | null,
  log?: Logger,
): Promise<LinkVerdict | 'failed'> {
  const { data, error } = await supabase.rpc('spend_item_link_verdict', {
    p_company_id: companyId,
    p_item_id: itemId,
    p_entry_id: entryId,
  })
  // A failed read is no refusal: the caller answers SPEND_READ_FAILED.
  if (error) {
    log?.error('spend link rules could not be read', error, { itemId, entryId })
    return 'failed'
  }
  const row = (Array.isArray(data) ? data[0] : data) as LinkVerdict | null | undefined
  return row && typeof row.verdict === 'string' ? row : 'failed'
}

interface StoredItem {
  id: string
  raw_sha256: string
  journal_entry_id: string | null
  document_ids: string[]
  amount: number
  currency: string
}

async function readItem(ctx: OperationContext, itemId: string): Promise<StoredItem | null | 'failed'> {
  const { data, error } = await ctx.supabase
    .from('spend_items')
    .select('id, raw_sha256, journal_entry_id, document_ids, amount, currency')
    .eq('id', itemId)
    .eq('company_id', ctx.companyId)
    .maybeSingle()
  // A failed read is not a missing expense.
  if (error) {
    ctx.log.error('spend item read for a link failed', error, { itemId })
    return 'failed'
  }
  if (!data) return null
  const row = data as unknown as StoredItem
  return {
    ...row,
    amount: toNumber(row.amount),
    document_ids: Array.isArray(row.document_ids) ? row.document_ids : [],
  }
}

type ReceiptStep = 'link' | 'copy' | 'present' | 'missing'

interface ReceiptPlan {
  document_id: string
  step: ReceiptStep
}

interface DocumentRow {
  id: string
  journal_entry_id: string | null
  sha256_hash: string | null
  link_struck_at: string | null
}

/**
 * What happens to each receipt: linked, copied off the reversed verifikat,
 * already the verifikat's underlag, or gone. A receipt that is another
 * verifikat's underlag, or was struck from this one, refuses the link.
 */
async function planReceipts(
  ctx: OperationContext,
  item: StoredItem,
  entryId: string,
  releasedEntryIds: readonly string[],
): Promise<{ ok: true; plan: ReceiptPlan[] } | { ok: false; code: string; details?: Record<string, unknown> }> {
  if (item.document_ids.length === 0) return { ok: true, plan: [] }
  const [docsRes, presentRes] = await Promise.all([
    ctx.supabase
      .from('document_attachments')
      .select('id, journal_entry_id, sha256_hash, link_struck_at')
      .eq('company_id', ctx.companyId)
      .in('id', item.document_ids),
    ctx.supabase
      .from('document_attachments')
      .select('sha256_hash')
      .eq('company_id', ctx.companyId)
      .eq('journal_entry_id', entryId)
      .eq('is_current_version', true)
      .is('link_struck_at', null),
  ])
  if (docsRes.error || presentRes.error) {
    ctx.log.error('spend receipt read for a link failed', (docsRes.error ?? presentRes.error) as Error, { itemId: item.id })
    return { ok: false, code: 'SPEND_READ_FAILED' }
  }
  const docs = new Map(((docsRes.data ?? []) as DocumentRow[]).map((doc) => [doc.id, doc]))
  // The same bytes already on the verifikat: the person attached the receipt when booking it.
  const present = new Set(((presentRes.data ?? []) as Array<{ sha256_hash: string | null }>).map((row) => row.sha256_hash).filter(Boolean))

  const plan: ReceiptPlan[] = []
  for (const documentId of item.document_ids) {
    const doc = docs.get(documentId)
    if (!doc) {
      plan.push({ document_id: documentId, step: 'missing' })
      continue
    }
    if (doc.journal_entry_id === entryId) {
      if (doc.link_struck_at) {
        return { ok: false, code: 'SPEND_LINK_RECEIPT_CONFLICT', details: { document_id: documentId, journal_entry_id: entryId, struck: true } }
      }
      plan.push({ document_id: documentId, step: 'present' })
      continue
    }
    const held = doc.journal_entry_id !== null
    if (held && !releasedEntryIds.includes(doc.journal_entry_id!)) {
      return { ok: false, code: 'SPEND_LINK_RECEIPT_CONFLICT', details: { document_id: documentId, journal_entry_id: doc.journal_entry_id, struck: false } }
    }
    if (doc.sha256_hash && present.has(doc.sha256_hash)) {
      plan.push({ document_id: documentId, step: 'present' })
      continue
    }
    plan.push({ document_id: documentId, step: held ? 'copy' : 'link' })
  }

  // Every rule the document link path holds, before anything is written: a
  // verifikat in a closed or locked period takes no underlag, so the link
  // waits rather than leave the verifikat without its receipt.
  for (const receipt of plan) {
    if (receipt.step !== 'link' && receipt.step !== 'copy') continue
    let check: Awaited<ReturnType<typeof checkDocumentLink>>
    try {
      check = await checkDocumentLink(
        ctx.supabase,
        ctx.companyId,
        { document_id: receipt.document_id, journal_entry_id: entryId },
        { asCopy: receipt.step === 'copy' },
      )
    } catch (err) {
      ctx.log.error('spend receipt link check failed', err as Error, { itemId: item.id, documentId: receipt.document_id })
      return { ok: false, code: 'SPEND_READ_FAILED' }
    }
    if (check.ok) continue
    if (check.code === 'PERIOD_LOCKED') {
      return { ok: false, code: 'PERIOD_LOCKED', details: { journal_entry_id: entryId, period_start: check.details.period.period_start } }
    }
    if (check.code === 'DOC_LINK_ALREADY_LINKED') {
      return {
        ok: false,
        code: 'SPEND_LINK_RECEIPT_CONFLICT',
        details: { document_id: receipt.document_id, journal_entry_id: check.details.current_journal_entry_id, struck: false },
      }
    }
    receipt.step = 'missing'
  }
  return { ok: true, plan }
}

interface EntryLabel {
  id: string
  voucher_series: string | null
  voucher_number: number | null
  entry_date: string
  description: string | null
}

async function readEntry(ctx: OperationContext, entryId: string): Promise<EntryLabel | null | 'failed'> {
  const { data, error } = await ctx.supabase
    .from('journal_entries')
    .select('id, voucher_series, voucher_number, entry_date, description')
    .eq('id', entryId)
    .eq('company_id', ctx.companyId)
    .maybeSingle()
  if (error) {
    ctx.log.error('spend link verifikat read failed', error, { entryId })
    return 'failed'
  }
  if (!data) return null
  const row = data as EntryLabel
  return { id: row.id, voucher_series: row.voucher_series, voucher_number: row.voucher_number, entry_date: row.entry_date, description: row.description }
}

const count = (plan: ReceiptPlan[], step: ReceiptStep) => plan.filter((receipt) => receipt.step === step).length

export async function linkSpendItemToVoucher(
  ctx: OperationContext,
  input: LinkSpendItemInput,
  options: { dryRun?: boolean } = {},
): Promise<OperationOutcome<LinkSpendItemResult>> {
  const { companyId, log } = ctx
  const item = await readItem(ctx, input.item_id)
  if (item === 'failed') return { ok: false, code: 'SPEND_READ_FAILED' }
  if (!item) return { ok: false, code: 'SPEND_ITEM_NOT_FOUND', details: { item_id: input.item_id } }
  if (input.expected_raw_sha256 && input.expected_raw_sha256 !== item.raw_sha256) {
    return { ok: false, code: 'SPEND_ITEM_CHANGED', details: { raw_sha256: item.raw_sha256 } }
  }
  // The link the person saw. Unpinned, the one read now: the write still
  // refuses if it moves before the lock is taken.
  const currentEntryId = input.expected_current_entry_id !== undefined ? input.expected_current_entry_id : item.journal_entry_id
  if (currentEntryId !== item.journal_entry_id) {
    return { ok: false, code: 'SPEND_ITEM_CHANGED', details: { raw_sha256: item.raw_sha256, current_entry_id: item.journal_entry_id } }
  }

  const verdict = await readVerdict(ctx.supabase, companyId, item.id, input.journal_entry_id, log)
  if (verdict === 'failed') return { ok: false, code: 'SPEND_READ_FAILED' }
  if (verdict.verdict !== 'ok') {
    return refusal(verdict.verdict, { item_id: item.id, journal_entry_id: input.journal_entry_id, current_entry_id: verdict.current_entry_id })
  }
  // Released by a plain storno: the reversed verifikat, which keeps its receipts.
  const releasedEntryId = verdict.released_entry_id
  const releasedEntryIds = verdict.released_entry_ids ?? []
  if (verdict.amount_matches === false && !input.confirm_amount_difference) {
    return {
      ok: false,
      code: 'SPEND_LINK_AMOUNT_DIFFERS',
      details: { item_id: item.id, journal_entry_id: input.journal_entry_id, amount: item.amount, currency: item.currency },
    }
  }

  const receipts = await planReceipts(ctx, item, input.journal_entry_id, releasedEntryIds)
  if (!receipts.ok) return receipts
  const entry = await readEntry(ctx, input.journal_entry_id)
  if (entry === 'failed') return { ok: false, code: 'SPEND_READ_FAILED' }
  if (!entry) return { ok: false, code: 'SPEND_LINK_ENTRY_NOT_FOUND', details: { journal_entry_id: input.journal_entry_id } }

  if (options.dryRun) {
    return {
      ok: true,
      dryRun: true,
      preview: {
        item_id: item.id,
        raw_sha256: item.raw_sha256,
        current_entry_id: item.journal_entry_id,
        released_entry_id: releasedEntryId,
        storno_entry_id: verdict.storno_entry_id,
        amount: item.amount,
        currency: item.currency,
        amount_matches: verdict.amount_matches === true,
        journal_entry: entry,
        receipts: {
          link: count(receipts.plan, 'link'),
          copy: count(receipts.plan, 'copy'),
          already_underlag: count(receipts.plan, 'present'),
          missing: count(receipts.plan, 'missing'),
        },
      },
    }
  }

  const admin = createServiceClientNoCookies()
  const basis = linkBasisColumns('user_confirmed')
  const { data, error } = await admin.rpc('link_spend_item_to_entry', {
    p_company_id: companyId,
    p_item_id: item.id,
    p_entry_id: input.journal_entry_id,
    p_user_id: ctx.userId,
    p_expected_raw_sha256: item.raw_sha256,
    p_current_entry_id: currentEntryId,
    p_link_basis: basis.link_basis,
    p_link_evidence: basis.link_evidence,
  })
  if (error) {
    log.error('spend item link write failed', error, { itemId: item.id, entryId: input.journal_entry_id })
    return { ok: false, code: 'SPEND_LINK_FAILED' }
  }
  const written = (Array.isArray(data) ? data[0] : data) as { outcome?: string; released_entry_id?: string | null } | null
  if (written?.outcome !== 'linked') {
    return refusal(written?.outcome ?? 'unknown', { item_id: item.id, journal_entry_id: input.journal_entry_id })
  }

  // The link stands; the receipts follow it. One that cannot be linked now
  // is said, and the verifikat shows on the worklist of verifikat without underlag.
  let linked = 0
  let copied = 0
  let missed = 0
  for (const receipt of receipts.plan) {
    if (receipt.step === 'missing') {
      missed += 1
      continue
    }
    if (receipt.step === 'present') continue
    try {
      const result = await linkDocumentToVoucher(
        admin,
        companyId,
        { document_id: receipt.document_id, journal_entry_id: input.journal_entry_id, copy: receipt.step === 'copy' },
        { userId: ctx.userId },
      )
      if (!result.ok) {
        missed += 1
        log.warn('spend receipt not linked after the expense link', { itemId: item.id, documentId: receipt.document_id, code: result.code })
      } else if (result.copy_of_document_id) copied += 1
      else linked += 1
    } catch (err) {
      missed += 1
      log.error('spend receipt link after the expense link failed', err as Error, { itemId: item.id, documentId: receipt.document_id })
    }
  }
  const warnings: OperationWarning[] = []
  if (missed > 0) {
    warnings.push({
      code: 'SPEND_ITEM_RECEIPT_NOT_LINKED',
      message_sv: 'Utgiften kopplades till verifikatet men kvittot kunde inte bli dess underlag. Bifoga det från verifikatet.',
      message_en: 'The expense was linked to the voucher but the receipt could not become its documentation. Attach it from the voucher.',
    })
  }
  return {
    ok: true,
    data: {
      item_id: item.id,
      journal_entry_id: input.journal_entry_id,
      voucher_series: entry.voucher_series,
      voucher_number: entry.voucher_number,
      entry_date: entry.entry_date,
      linked_documents: linked,
      copied_documents: copied,
      released_entry_id: written.released_entry_id ?? releasedEntryId,
    },
    ...(warnings.length > 0 ? { warnings } : {}),
  }
}

/** A verifikat a person may link the expense to. */
export interface SpendVoucherCandidate {
  journal_entry_id: string
  entry_date: string
  voucher_series: string | null
  voucher_number: number | null
  description: string | null
  source_type: string
  /** Whether a line books the expense's amount. */
  amount_matches: boolean
}

/** The expense's side of a link: whether it may take one, and the verifikat it names now. */
export interface SpendItemLinkState {
  /** The expense may be linked to a verifikat booked by hand. */
  linkable: boolean
  /** The Kortköp verifikat a plain storno reversed, which released the expense. */
  released_entry_id: string | null
  storno_entry_id: string | null
  /** The verifikat the expense is linked to, as the books hold it now; with no link, the one a storno released. */
  entry: { id: string; status: string; voucher_series: string | null; voucher_number: number | null; source_type: string } | null
}

/** The link state of an expense, for its detail. Null when it could not be read. */
export async function readSpendItemLinkState(
  supabase: SupabaseClient,
  companyId: string,
  item: { id: string; journal_entry_id: string | null },
  log?: Logger,
): Promise<SpendItemLinkState | null> {
  const verdict = await readVerdict(supabase, companyId, item.id, null, log)
  if (verdict === 'failed') return null
  let entry: SpendItemLinkState['entry'] = null
  // A deleted link leaves the release on the Kortköp verifikat: that one is shown.
  const shownId = item.journal_entry_id ?? verdict.released_entry_id
  if (shownId) {
    const { data, error } = await supabase
      .from('journal_entries')
      .select('id, status, voucher_series, voucher_number, source_type')
      .eq('id', shownId)
      .eq('company_id', companyId)
      .maybeSingle()
    if (error) {
      log?.error('spend linked verifikat read failed', error, { itemId: item.id, entryId: shownId })
      return null
    }
    const row = data as NonNullable<SpendItemLinkState['entry']> | null
    entry = row
      ? { id: row.id, status: row.status, voucher_series: row.voucher_series, voucher_number: row.voucher_number, source_type: row.source_type }
      : null
  }
  return {
    linkable: verdict.verdict === 'ok',
    released_entry_id: verdict.released_entry_id,
    storno_entry_id: verdict.storno_entry_id,
    entry,
  }
}

/** The most candidates one answer lists. */
const CANDIDATE_LIMIT = 50

/** The largest voucher number a verifikat can carry (an integer column). */
const MAX_VOUCHER_NUMBER = 2_147_483_647

/** A voucher number a person typed: the series upper-cased, or null for any series. */
export interface SpendVoucherNumber {
  series: string | null
  number: number
}

/**
 * The verifikat booked by hand the expense may be linked to: near its date
 * with its amount first, or the one a typed voucher number names (any date;
 * null: the text named no number, so nothing). Each passes the same rules as
 * the link.
 */
export async function listSpendVoucherCandidates(
  ctx: OperationContext,
  input: { item_id: string; voucher?: SpendVoucherNumber | null },
): Promise<OperationOutcome<{ candidates: SpendVoucherCandidate[]; linkable: boolean }>> {
  const { supabase, companyId } = ctx
  const state = await readVerdict(supabase, companyId, input.item_id, null, ctx.log)
  if (state === 'failed') return { ok: false, code: 'SPEND_READ_FAILED' }
  if (state.verdict === 'item_not_found') return { ok: false, code: 'SPEND_ITEM_NOT_FOUND', details: { item_id: input.item_id } }
  if (state.verdict !== 'ok') return { ok: true, data: { candidates: [], linkable: false } }

  // A search text that names no voucher number has nothing to look up, nor
  // does a number no verifikat can carry.
  if (input.voucher === null || (input.voucher && input.voucher.number > MAX_VOUCHER_NUMBER)) {
    return { ok: true, data: { candidates: [], linkable: true } }
  }
  const { data, error } = await supabase.rpc('spend_item_link_candidates', {
    p_company_id: companyId,
    p_item_id: input.item_id,
    p_days: 60,
    p_limit: CANDIDATE_LIMIT,
    // A typed voucher number is looked up at any date, its series in any case.
    p_voucher_series: input.voucher?.series ?? null,
    p_voucher_number: input.voucher?.number ?? null,
  })
  if (error) {
    ctx.log.error('spend voucher candidates failed', error, { itemId: input.item_id })
    return { ok: false, code: 'SPEND_READ_FAILED' }
  }
  const candidates = ((data ?? []) as SpendVoucherCandidate[]).map((row) => ({ ...row, amount_matches: row.amount_matches === true }))
  return { ok: true, data: { candidates, linkable: true } }
}
