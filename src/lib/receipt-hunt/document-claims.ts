import type { SupabaseClient } from '@supabase/supabase-js'
import { fetchAllRows } from '@/lib/supabase/fetch-all'
import { chunk, formatCurrency } from '@/lib/utils'
import { readWithOperationNumber } from '@/lib/pending-operations/operation-number-read'
import { operationNumberOf } from '@/lib/pending-operations/operation-number'
import { ID_READ_CHUNK } from '@/lib/supabase/read-in-slices'
import { shortId } from '@/lib/invariants/uuid'

/**
 * Who already holds a document: a link waiting for approval, or a bank
 * transaction it is attached to. One document backs one purchase and sits on
 * one bank row at a time: attaching it to another unbooked row moves it
 * there (lib/transactions/document-attach.ts, crm#1950), so a claim on a
 * bank transaction is something to show, not something to refuse. An invoice
 * paid in two instalments gets a copy on the second verifikat. A waiting
 * link to another verifikat is different: see conflictingVoucherClaims.
 */
export interface DocumentClaim {
  document_id: string
  /** The waiting link proposal, when the claim is a pending one. */
  operation_id: string | null
  transaction_id: string | null
  journal_entry_id: string | null
}

// categorize_transaction claims the document only when it pins one on the row
// it books (document_id): one without carries none and is passed over below.
const LINK_OPERATION_TYPES = ['attach_document_to_transaction', 'categorize_transaction', 'link_document_to_voucher', 'link_documents_to_vouchers'] as const
const WAITING_STATUSES = ['pending', 'committing'] as const

interface LinkParams {
  document_id?: string
  transaction_id?: string
  journal_entry_id?: string
  /** A single link staged as a copy claims nothing either (crm#1171 item 9). */
  copy?: boolean
  /** copy: the row links a new copy of the document, never the document itself (crm#1207). */
  links?: { document_id?: string; journal_entry_id?: string; copy?: boolean }[]
}

/** Every claim on the given documents, keyed by document id. */
export async function loadDocumentClaims(supabase: SupabaseClient, companyId: string, documentIds: string[]): Promise<Map<string, DocumentClaim[]>> {
  return (await loadDocumentClaimsAndWaitingLinks(supabase, companyId, documentIds)).claims
}

/**
 * loadDocumentClaims, plus how many single link_document_to_voucher
 * proposals the company already has waiting, read from the same rows. An
 * agent staging the third one in a row is told about the bulk tool, which
 * stages them as one approval (crm#1207: 131 single links approved one by
 * one).
 */
export async function loadDocumentClaimsAndWaitingLinks(
  supabase: SupabaseClient,
  companyId: string,
  documentIds: string[],
): Promise<{ claims: Map<string, DocumentClaim[]>; waitingVoucherLinks: number }> {
  const wanted = new Set(documentIds)
  const claims = new Map<string, DocumentClaim[]>()
  if (wanted.size === 0) return { claims, waitingVoucherLinks: 0 }
  const add = (claim: DocumentClaim) => claims.set(claim.document_id, [...(claims.get(claim.document_id) ?? []), claim])

  // The bank rows holding the documents, in slices of ID_READ_CHUNK: the ids
  // travel in the GET query string, which the gateway refuses past its
  // limit, and gnubok_link_documents_to_vouchers asks about up to 300
  // documents. A slice is not paged: a document sits on one bank row at a
  // time, so 100 documents stay far under the 1000-row cap.
  const readAttached = async () => {
    const rows: { id: string; document_id: string }[] = []
    for (const ids of chunk([...wanted], ID_READ_CHUNK)) {
      const { data, error } = await supabase.from('transactions').select('id, document_id').eq('company_id', companyId).in('document_id', ids)
      if (error) throw new Error(`Failed to read attached documents: ${error.message}`)
      rows.push(...((data ?? []) as { id: string; document_id: string }[]))
    }
    return rows
  }

  const [pending, attached] = await Promise.all([
    fetchAllRows<{ id: string; operation_type?: string; params: LinkParams | null }>((range) =>
      supabase
        .from('pending_operations')
        .select('id, operation_type, params')
        .eq('company_id', companyId)
        .in('operation_type', [...LINK_OPERATION_TYPES])
        .in('status', [...WAITING_STATUSES])
        .order('id', { ascending: true })
        .range(range.from, range.to),
    ),
    readAttached(),
  ])

  for (const op of pending) {
    const p = op.params ?? {}
    if (p.document_id && wanted.has(p.document_id) && p.copy !== true) {
      add({ document_id: p.document_id, operation_id: op.id, transaction_id: p.transaction_id ?? null, journal_entry_id: p.journal_entry_id ?? null })
    }
    for (const link of p.links ?? []) {
      // A copy row leaves the document itself free: approving it archives a
      // new row for its verifikat, so it claims nothing another link could
      // collide with.
      if (link.copy === true) continue
      if (link.document_id && wanted.has(link.document_id)) {
        add({ document_id: link.document_id, operation_id: op.id, transaction_id: null, journal_entry_id: link.journal_entry_id ?? null })
      }
    }
  }
  for (const row of attached) {
    add({ document_id: row.document_id, operation_id: null, transaction_id: row.id, journal_entry_id: null })
  }
  const waitingVoucherLinks = pending.filter((op) => op.operation_type === 'link_document_to_voucher').length
  return { claims, waitingVoucherLinks }
}

/**
 * The waiting proposals that link the document straight to a verifikat
 * other than `journalEntryId`. At most one of them and the link being staged
 * can commit: document_attachments.journal_entry_id holds one verifikat, and
 * enforce_document_journal_entry_immutability refuses every later change of
 * it. Staging the second link only moved that refusal to the approval
 * (crm#1158), so a voucher link refuses at staging when this is non-empty.
 */
export function conflictingVoucherClaims(claims: DocumentClaim[], journalEntryId: string): DocumentClaim[] {
  return claims.filter((c) => c.operation_id !== null && c.journal_entry_id !== null && c.journal_entry_id !== journalEntryId)
}

/**
 * How a warning names what holds a document, in what a person sees: a
 * waiting proposal by its number ("Förslag 128", operation_number) and a bank
 * row by its date, amount and text. The warning named both by id prefix,
 * which no screen shows, so the person approving could not look them up. A
 * proposal without a number (read before the column existed) keeps its id.
 */
export interface ClaimNames {
  /** operation id → operation_number */
  proposals: Map<string, number>
  /** transaction id → "2026-11-30, −1,49 kr, Bankavgift" */
  bankRows: Map<string, string>
}

/** The claims a link being staged would warn about: every one but its own target. */
function otherClaims(claims: DocumentClaim[], target: { transaction_id?: string; journal_entry_id?: string }): DocumentClaim[] {
  return claims.filter((c) =>
    !(target.transaction_id && c.transaction_id === target.transaction_id) &&
    !(target.journal_entry_id && c.journal_entry_id === target.journal_entry_id))
}

type BankRow = { id: string; date: string | null; amount: number | null; currency: string | null; description: string | null; merchant_name: string | null }

function bankRowName(row: BankRow): string {
  const text = (row.merchant_name || row.description || '').trim()
  return [row.date, typeof row.amount === 'number' ? formatCurrency(row.amount, row.currency) : null, text || null]
    .filter((part): part is string => !!part)
    .join(', ')
}

/**
 * The numbers and bank rows the claims name, in slices of ID_READ_CHUNK:
 * the ids travel in the GET query string, and a document pinned on many
 * booked rows can name hundreds. bankRows: false reads no bank row, so each
 * keeps its id prefix: for a caller that may not read bank rows (an API key
 * without transactions:read).
 */
export async function loadClaimNames(
  supabase: SupabaseClient,
  companyId: string,
  claims: DocumentClaim[],
  { bankRows: nameBankRows = true }: { bankRows?: boolean } = {},
): Promise<ClaimNames> {
  const operationIds = [...new Set(claims.flatMap((c) => (c.operation_id ? [c.operation_id] : [])))]
  const rowIds = nameBankRows ? [...new Set(claims.flatMap((c) => (c.operation_id === null && c.transaction_id ? [c.transaction_id] : [])))] : []
  // Read without operation_number while the column is not there yet: the
  // proposals then keep their id prefix.
  const readNumbers = async () => {
    const found: { id: string; operation_number?: unknown }[] = []
    for (const ids of chunk(operationIds, ID_READ_CHUNK)) {
      const { data, error } = await readWithOperationNumber((withOperationNumber) => {
        const numbered = () => supabase.from('pending_operations').select('id, operation_number')
        const query = withOperationNumber
          ? numbered()
          : (supabase.from('pending_operations').select('id') as unknown as ReturnType<typeof numbered>)
        return query.eq('company_id', companyId).in('id', ids)
      })
      if (error) throw new Error(`Failed to read proposal numbers: ${error.message}`)
      found.push(...((data ?? []) as { id: string; operation_number?: unknown }[]))
    }
    return found
  }
  const readRows = async () => {
    const found: BankRow[] = []
    for (const ids of chunk(rowIds, ID_READ_CHUNK)) {
      const { data, error } = await supabase
        .from('transactions')
        .select('id, date, amount, currency, description, merchant_name')
        .eq('company_id', companyId)
        .in('id', ids)
      if (error) throw new Error(`Failed to read bank transactions: ${error.message}`)
      found.push(...((data ?? []) as BankRow[]))
    }
    return found
  }
  const [numbers, rows] = await Promise.all([readNumbers(), readRows()])
  const proposals = new Map<string, number>()
  for (const row of numbers) {
    const number = operationNumberOf(row)
    if (number !== null) proposals.set(row.id, number)
  }
  const bankRows = new Map<string, string>()
  for (const row of rows) {
    const name = bankRowName(row)
    if (name) bankRows.set(row.id, name)
  }
  return { proposals, bankRows }
}

/**
 * The warning for staging a link with a document something else already
 * holds, or null. `target` is the link being staged, so it never warns
 * about itself (a retry of the same link is the idempotency path's job).
 *
 * Between bank transactions the document moves: the attach approved last
 * holds it and the other row is left without, so the warning says so and
 * never invites approving both (an invoice paid in several parts gets a copy
 * on the second verifikat). Once a verifikat is on either side, only one
 * verifikat can ever hold the document.
 *
 * The warning is written once, when the link is staged, and stays on the
 * proposal until someone decides it, so it says what held the document then:
 * a proposal named in it may be rejected before this one is approved, and a
 * rejected proposal holds nothing.
 */
export function sharedDocumentWarning(
  claims: DocumentClaim[],
  target: { transaction_id?: string; journal_entry_id?: string },
  names: ClaimNames = { proposals: new Map(), bankRows: new Map() },
): string | null {
  const others = otherClaims(claims, target)
  if (others.length === 0) return null
  const bankRow = (id: string) => `banktransaktion ${names.bankRows.get(id) ?? id.slice(0, 8)}`
  const named = others.map((c) => {
    if (!c.operation_id) return { order: Infinity, text: bankRow(c.transaction_id!) }
    const number = names.proposals.get(c.operation_id)
    if (number !== undefined) return { order: number, text: `Förslag ${number}` }
    return {
      order: Infinity,
      text: `förslag ${c.operation_id.slice(0, 8)}${c.transaction_id ? ` (banktransaktion ${c.transaction_id.slice(0, 8)})` : c.journal_entry_id ? ` (verifikat ${shortId(c.journal_entry_id)})` : ''}`,
    }
  })
  const where = named.sort((a, b) => a.order - b.order).map((n) => n.text).join('; ')
  const head = `Samma underlag var redan kopplat eller föreslaget när det här föreslogs: ${where}.`
  const decided = others.some((c) => c.operation_id !== null) ? ' Ett förslag som har avvisats sedan dess håller inte underlaget.' : ''
  const verifikatInvolved = target.journal_entry_id !== undefined || others.some((c) => c.journal_entry_id !== null)
  if (verifikatInvolved) {
    return `${head}${decided} Ett underlag kan bara kopplas till en verifikation, så bara en av verifikationerna kan få det. Ett kontoutdrag som täcker flera transaktioner, eller en rättelse som vilar på originalets faktura, får en egen kopia per verifikation: koppla en exakt kopia till den andra verifikationen, annars avvisa det som är fel.`
  }
  // On another row already: this approval moves it. Only proposed there: the later approval does.
  const outcome = others.some((c) => c.operation_id === null)
    ? 'godkänns det här flyttas underlaget hit och den andra transaktionen blir utan'
    : 'godkänns båda hamnar underlaget på den transaktion som godkänns sist'
  return `${head}${decided} Ett underlag hör till ett köp och sitter på en banktransaktion i taget: ${outcome}. Avvisa det som är fel. En faktura som betalats i flera delar: bokför transaktionerna var för sig och koppla en exakt kopia av underlaget till den andra verifikationen.`
}

/** sharedDocumentWarning, naming what holds the document the way a person sees it (loadClaimNames). */
export async function sharedDocumentWarningFor(
  supabase: SupabaseClient,
  companyId: string,
  claims: DocumentClaim[],
  target: { transaction_id?: string; journal_entry_id?: string },
  options: { bankRows?: boolean } = {},
): Promise<string | null> {
  const others = otherClaims(claims, target)
  if (others.length === 0) return null
  return sharedDocumentWarning(others, target, await loadClaimNames(supabase, companyId, others, options))
}
