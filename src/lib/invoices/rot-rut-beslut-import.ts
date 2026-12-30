import type { SupabaseClient } from '@supabase/supabase-js'
import { readCompanyOrgNumber } from '@/lib/company/org-number'
import { dbError } from '@/lib/errors/db-error'
import { toError } from '@/lib/errors/to-error'
import { createLogger } from '@/lib/logger'
import type { StoredDeductionBuyer } from '@/types'
import { isMissingColumnError } from '@/lib/pending-operations/agent-reason'
import { thrownRefusal } from '@/lib/pending-operations/thrown-refusal'
import { openBuyerPersonnummer, storedDeductionBuyers } from './deduction-buyers-stored'
import { beslutFileIsForCompany, type RotRutBeslutFile } from './rot-rut-beslut-file'
import { fileFakturaNr } from './rot-rut-file'

const log = createLogger('invoices/rot-rut-beslut-import')

/**
 * Import of Skatteverkets beslutsfil for rot/rut (the decision JSON the user
 * downloads from the e-tjänst after SKV has processed a begäran om
 * utbetalning).
 *
 * Records godkänt belopp per ärende on the matching payout request so the
 * existing settle flow can book the actual utbetalning (including partial
 * approvals) without the user re-typing SKV's numbers.
 *
 * Matching is deterministic, never fuzzy (core principle: act only on exact
 * matches):
 *   - request: by previously stored skv_referensnummer (idempotent
 *     re-import), else by exact name (NamnPaBegaran round-trips through
 *     SKV's file unchanged). Two active requests can share a name (two files
 *     made the same day carry the same default name), so when several do,
 *     the one whose invoice numbers take every ärende is the request: the
 *     trigger enforce_single_active_rot_rut_request keeps an invoice in one
 *     active request, so the numbers name at most one. The personnummer
 *     fallback is not used to choose between them (one buyer can have an
 *     invoice in each). Ambiguity left after that is an error, not a guess.
 *   - ärende -> item: by fakturanummer against the invoice number, else by
 *     the buyer's personnummer. Exactly one candidate or the beslut errors.
 *     A grön teknik invoice with two installation types is two ärenden in
 *     the file and one item in the begäran, so ärenden that name the same
 *     invoice number add up on that one item; a match by personnummer takes
 *     an item no other ärende has taken. An invoice several buyers share is
 *     one ärende per buyer and still one item: the ärenden add up the same
 *     way, each must be one of the invoice's buyers, and a beslut that leaves
 *     one of them out is an error, never read as 0 kr for that buyer.
 *
 * A beslut applies all-or-nothing: if any ärende fails to match, nothing in
 * that beslut is written. Different beslut in the same file are independent,
 * with one exception: an ärende (buyer and invoice) that a beslut of another
 * referensnummer in the file approves is never recorded at 0 kr.
 * Skatteverket's example export lists the same ärenden at 2000 kr under
 * 20260000185-01 and at 0 kr under 20260000185 (its schema reads the field
 * as the begäran's referensnummer or an utbetalningsreferens); read as an
 * avslag, the 0-kr beslut would free the invoices for a second begäran and
 * open the reclaim from the buyer for kronor the same file approves. Such a
 * beslut records nothing and says why, unless its referensnummer is already
 * recorded. A beslut without ärenden (Skatteverket's schema allows one)
 * records nothing either: it is not an avslag.
 *
 * Settlement is deliberately NOT booked here: recording the beslut and
 * booking the bank payout are separate acts (the payout may not have landed
 * yet). The result carries a `next` hint pointing at the settle endpoint.
 */

export type { RotRutBeslutFile }

export interface RotRutBeslutOutcome {
  namn: string
  referensnummer: string
  status: 'imported' | 'already_imported' | 'error'
  request_id?: string
  decided_total?: number
  items_updated?: number
  /** True when SKV approved 0 kr for every ärende (avslag). */
  rejected?: boolean
  error?: string
  next?: string
}

export type RotRutBeslutImportResult =
  | {
      ok: true
      results: RotRutBeslutOutcome[]
      imported: number
      already_imported: number
      errors: number
    }
  | { ok: false; code: 'ROT_RUT_BESLUT_WRONG_COMPANY' | 'ROT_RUT_FILE_CREATE_FAILED' }

interface RequestRow {
  id: string
  name: string
  status: string
  requested_total: number
  decided_total: number | null
  decided_at: string | null
  skv_referensnummer: string | null
}

interface ItemRow {
  id: string
  invoice_id: string
  requested_amount: number
  invoice: {
    invoice_number: string | number | null
    deduction_personnummer_encrypted: string | null
    deduction_buyers?: StoredDeductionBuyer[] | null
  } | null
}

const SETTLE_HINT = 'POST /api/rot-rut/payout-requests/{request_id}/settle bokför utbetalningen när den landat på banken.'

export async function importRotRutBeslutFile(
  supabase: SupabaseClient,
  companyId: string,
  file: RotRutBeslutFile
): Promise<RotRutBeslutImportResult> {
  // Hard company check: a beslutsfil for another utförare must never touch
  // this company's requests.
  let orgNumber: string | null
  try {
    orgNumber = await readCompanyOrgNumber(supabase, companyId)
  } catch {
    return { ok: false, code: 'ROT_RUT_FILE_CREATE_FAILED' }
  }
  if (!beslutFileIsForCompany(file, orgNumber)) {
    return { ok: false, code: 'ROT_RUT_BESLUT_WRONG_COMPANY' }
  }

  const { data: requests, error: requestsError } = await supabase
    .from('rot_rut_payout_requests')
    .select('id, name, status, requested_total, decided_total, decided_at, skv_referensnummer')
    .eq('company_id', companyId)
  if (requestsError) return { ok: false, code: 'ROT_RUT_FILE_CREATE_FAILED' }

  const allRequests = (requests ?? []) as RequestRow[]
  const approvals = approvalsIn(file.beslut)
  const results: RotRutBeslutOutcome[] = []

  for (const beslut of file.beslut) {
    results.push(await applyBeslut(supabase, allRequests, beslut, approvals))
  }

  return {
    ok: true,
    results,
    imported: results.filter((r) => r.status === 'imported').length,
    already_imported: results.filter((r) => r.status === 'already_imported').length,
    errors: results.filter((r) => r.status === 'error').length,
  }
}

type Beslut = RotRutBeslutFile['beslut'][number]
type Arende = Beslut['arenden'][number]
/**
 * The referensnummer of the beslut in the file that approve an ärende, keyed
 * by buyer and invoice number and by buyer alone (an ärende without
 * fakturanummer is matched by the buyer, as matchArenden does).
 */
type Approvals = Map<string, Set<string>>

async function applyBeslut(
  supabase: SupabaseClient,
  allRequests: RequestRow[],
  beslut: Beslut,
  approvals: Approvals
): Promise<RotRutBeslutOutcome> {
  const base = { namn: beslut.namn, referensnummer: beslut.referensnummer }

  // Nothing decided, nothing to record: read as an avslag (0 kr in total)
  // it would reject the request it names.
  if (beslut.arenden.length === 0) {
    return { ...base, status: 'error', error: 'Beslutet innehåller inga ärenden: inget har registrerats.' }
  }

  // 1. Resolve the request. Referensnummer wins (set by a previous import of
  //    the same beslut); name matching only considers undecided, active
  //    requests without a stored referensnummer.
  const byRef = allRequests.filter((r) => r.skv_referensnummer === beslut.referensnummer)
  let request: RequestRow | null = byRef[0] ?? null

  if (request?.decided_at) {
    return { ...base, status: 'already_imported', request_id: request.id }
  }

  // The file contradicts itself on an ärende: 0 kr here, approved in another
  // beslut. Not an avslag, never guessed.
  const contradiction = zeroApprovedElsewhere(beslut, approvals)
  if (contradiction) {
    const { arende, approvedUnder } = contradiction
    return {
      ...base,
      status: 'error',
      error:
        `Ärendet (personnummer ...${arende.personnummer.slice(-4)}` +
        `${arende.fakturanummer ? `, faktura ${arende.fakturanummer}` : ''}) ` +
        `har 0 kr i beslutet men är godkänt under referensnummer ${approvedUnder} i samma fil. Inget har registrerats.`,
    }
  }

  let candidates: RequestRow[]
  if (request) {
    candidates = [request]
  } else {
    candidates = allRequests.filter(
      (r) =>
        r.name === beslut.namn &&
        r.skv_referensnummer === null &&
        ['generated', 'submitted'].includes(r.status)
    )
    if (candidates.length === 0) {
      return {
        ...base,
        status: 'error',
        error: `Ingen aktiv begäran med namnet "${beslut.namn}" hittades.`,
      }
    }
  }

  // 2-3. Match every ärende to exactly one item of the request
  //      (all-or-nothing per beslut). With several requests of the name, the
  //      one whose invoice numbers take every ärende is the request.
  const severalNamed = candidates.length > 1
  const fits: { request: RequestRow; decidedByItem: Map<string, number> }[] = []
  for (const candidate of candidates) {
    const loaded = await loadRequestItems(supabase, candidate.id)
    if (!loaded.ok) {
      return { ...base, status: 'error', request_id: candidate.id, error: loaded.error }
    }
    const result = matchArenden(loaded.items, beslut.arenden, { byNumberOnly: severalNamed })
    if (result.ok) fits.push({ request: candidate, decidedByItem: result.decidedByItem })
    else if (!severalNamed) {
      return { ...base, status: 'error', request_id: candidate.id, error: result.error }
    }
  }
  if (fits.length !== 1) {
    return {
      ...base,
      status: 'error',
      error:
        fits.length === 0
          ? `Flera begäran har namnet "${beslut.namn}", och ingen av dem har fakturorna i beslutet. Inget har importerats.`
          : `Flera begäran har namnet "${beslut.namn}": beslutet kan inte matchas entydigt.`,
    }
  }
  const matched = fits[0]
  request = matched.request
  if (request.decided_at) {
    return { ...base, status: 'already_imported', request_id: request.id }
  }
  const matches = Array.from(matched.decidedByItem, ([itemId, godkantBelopp]) => ({ itemId, godkantBelopp }))

  // 4. Apply atomically: per-item decided amounts plus the request header go
  //    through one RPC (apply_rot_rut_beslut) so a mid-sequence failure can
  //    never leave some items decided but the header untouched (or vice
  //    versa). The function raises on any missing row, rolling back the
  //    whole beslut.
  const decidedTotal = matches.reduce((sum, m) => sum + m.godkantBelopp, 0)
  const rejected = decidedTotal === 0
  // A beslut proves the file was submitted; 0 kr approved on every ärende is
  // an avslag. Settle (paid/partially_paid) stays a separate, explicit act.
  const newStatus = rejected
    ? 'rejected'
    : request.status === 'generated'
      ? 'submitted'
      : request.status
  const { error: applyError } = await supabase.rpc('apply_rot_rut_beslut', {
    p_request_id: request.id,
    p_items: matches.map((m) => ({ item_id: m.itemId, decided_amount: m.godkantBelopp })),
    p_decided_total: decidedTotal,
    p_skv_referensnummer: beslut.referensnummer,
    p_new_status: newStatus,
  })
  if (applyError) {
    log.error('rot/rut beslut not applied', toError(applyError), { requestId: request.id })
    return { ...base, status: 'error', request_id: request.id, error: thrownRefusal(dbError(applyError, 'Kunde inte registrera beslutet')).error }
  }

  // Keep the shared in-memory request list in sync with what was just
  // written: a later beslut in the same file (same name, different
  // referensnummer) must see this request as decided instead of re-applying
  // a second decision on top of the first.
  request.skv_referensnummer = beslut.referensnummer
  request.decided_at = new Date().toISOString()
  request.decided_total = decidedTotal
  request.status = newStatus

  return {
    ...base,
    status: 'imported',
    request_id: request.id,
    decided_total: decidedTotal,
    items_updated: matches.length,
    rejected,
    next: rejected ? undefined : SETTLE_HINT.replace('{request_id}', request.id),
  }
}

type MatchItem = ItemRow & {
  invoiceNumber: string | null
  /** The invoice's buyer, or every buyer who shares it; empty when none can be read. */
  personnummer: string[]
  shared: boolean
}

const ITEM_COLUMNS = 'id, invoice_id, requested_amount'

/**
 * The code is live some minutes before the migration that adds
 * deduction_buyers: until then the items are read without it, and no invoice
 * can be shared.
 */
async function readItemRows(supabase: SupabaseClient, requestId: string) {
  const withBuyers = await supabase
    .from('rot_rut_payout_request_items')
    .select(`${ITEM_COLUMNS}, invoice:invoices(invoice_number, deduction_personnummer_encrypted, deduction_buyers)`)
    .eq('request_id', requestId)
  if (!isMissingColumnError(withBuyers.error)) return withBuyers
  return supabase
    .from('rot_rut_payout_request_items')
    .select(`${ITEM_COLUMNS}, invoice:invoices(invoice_number, deduction_personnummer_encrypted)`)
    .eq('request_id', requestId)
}

/** A request's items with the invoice keys an ärende is matched on. */
async function loadRequestItems(
  supabase: SupabaseClient,
  requestId: string
): Promise<{ ok: true; items: MatchItem[] } | { ok: false; error: string }> {
  const { data: itemRows, error: itemsError } = await readItemRows(supabase, requestId)
  if (itemsError) {
    log.error('rot/rut request items not read', toError(itemsError), { requestId })
    return { ok: false, error: thrownRefusal(dbError(itemsError, 'Kunde inte läsa begärans ärenden')).error }
  }

  const items = ((itemRows ?? []) as unknown as ItemRow[]).map((item) => {
    const buyers = storedDeductionBuyers(item.invoice)
    const single = item.invoice?.deduction_personnummer_encrypted
    const sealed = buyers ? buyers.map((buyer) => buyer.personnummer_encrypted) : single ? [single] : []
    const opened = sealed.map(openBuyerPersonnummer)
    return {
      ...item,
      // What the file sent as FakturaNr, which Skatteverket's beslut repeats.
      invoiceNumber: fileFakturaNr(item.invoice?.invoice_number),
      personnummer: opened.every((number) => number !== null) ? opened : [],
      shared: buyers !== null,
    }
  })
  return { ok: true, items }
}

const byBuyer = (arende: Arende): string => JSON.stringify([arende.personnummer])
const byInvoice = (arende: Arende): string => JSON.stringify([arende.personnummer, arende.fakturanummer])

/** One pass over the file, so the check per beslut stays linear in its ärenden. */
function approvalsIn(fileBeslut: readonly Beslut[]): Approvals {
  const approvals: Approvals = new Map()
  const add = (key: string, referensnummer: string) => {
    const approvedUnder = approvals.get(key)
    if (approvedUnder) approvedUnder.add(referensnummer)
    else approvals.set(key, new Set([referensnummer]))
  }
  for (const beslut of fileBeslut) {
    for (const arende of beslut.arenden) {
      if (arende.godkantBelopp <= 0) continue
      add(byBuyer(arende), beslut.referensnummer)
      if (arende.fakturanummer) add(byInvoice(arende), beslut.referensnummer)
    }
  }
  return approvals
}

/**
 * The first ärende the beslut gives 0 kr that a beslut of another
 * referensnummer in the file approves (same buyer, same invoice), with that
 * referensnummer. Within one beslut, or a repeat of it, a 0-kr ärende beside
 * an approved one of the same invoice is a partial approval (a grön teknik
 * invoice with two installation types).
 */
function zeroApprovedElsewhere(
  beslut: Beslut,
  approvals: Approvals
): { arende: Arende; approvedUnder: string } | null {
  for (const arende of beslut.arenden) {
    if (arende.godkantBelopp !== 0) continue
    const key = arende.fakturanummer ? byInvoice(arende) : byBuyer(arende)
    // The referensnummer are distinct, so this looks at two of them at most.
    for (const approvedUnder of approvals.get(key) ?? []) {
      if (approvedUnder !== beslut.referensnummer) return { arende, approvedUnder }
    }
  }
  return null
}

/**
 * Each ärende on exactly one item, the godkänt belopp added up per item; the
 * first ärende that matches no item, or several, fails the whole beslut.
 * `byNumberOnly`: an ärende with a fakturanummer matches by it alone, never
 * by the buyer's personnummer (choosing between requests of one name).
 */
function matchArenden(
  items: MatchItem[],
  arenden: RotRutBeslutFile['beslut'][number]['arenden'],
  { byNumberOnly }: { byNumberOnly: boolean }
): { ok: true; decidedByItem: Map<string, number> } | { ok: false; error: string } {
  // A shared invoice is taken once per buyer, any other once.
  const consumed = new Set<string>()
  const taken = (item: MatchItem, personnummer: string) => (item.shared ? `${item.id}:${personnummer}` : item.id)
  const decidedByItem = new Map<string, number>()
  for (const arende of arenden) {
    let candidates = arende.fakturanummer
      ? items.filter((i) => i.invoiceNumber === arende.fakturanummer)
      : []
    if (candidates.length !== 1 && !(byNumberOnly && arende.fakturanummer)) {
      candidates = items.filter(
        (i) => i.personnummer.includes(arende.personnummer) && !consumed.has(taken(i, arende.personnummer)),
      )
    }
    if (candidates.length === 1 && candidates[0].shared && !candidates[0].personnummer.includes(arende.personnummer)) {
      candidates = []
    }
    if (candidates.length !== 1) {
      return {
        ok: false,
        error:
          `Ärendet (personnummer ...${arende.personnummer.slice(-4)}` +
          `${arende.fakturanummer ? `, faktura ${arende.fakturanummer}` : ''}) ` +
          `matchar ${candidates.length === 0 ? 'ingen' : 'flera'} fakturor i begäran. Inget har importerats.`,
      }
    }
    consumed.add(taken(candidates[0], arende.personnummer))
    decidedByItem.set(candidates[0].id, (decidedByItem.get(candidates[0].id) ?? 0) + arende.godkantBelopp)
  }
  for (const item of items) {
    if (!item.shared || !decidedByItem.has(item.id)) continue
    const missing = item.personnummer.filter((number) => !consumed.has(taken(item, number)))
    if (missing.length > 0) {
      return {
        ok: false,
        error:
          `Faktura ${item.invoiceNumber ?? ''} delas av ${item.personnummer.length} köpare, men beslutet saknar ` +
          `${missing.map((number) => `personnummer ...${number.slice(-4)}`).join(' och ')}. Inget har importerats.`,
      }
    }
  }
  return { ok: true, decidedByItem }
}
