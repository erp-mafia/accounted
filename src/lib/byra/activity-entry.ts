/**
 * One booked line of the byrå's Aktivitet, opened: the verifikat's lines, the
 * underlag beside them, and how it came in (who proposed it and when, who
 * approved it, who booked it). Read only.
 *
 * Read on the person's session, so RLS decides: a client the person does not
 * reach answers as not found, as does a verifikat of another company. The
 * company must also be a live client of the person's byrå team. The files
 * are signed with the service role once their rows were read that way, as
 * GET /api/documents/:id signs them (the storage policy covers the
 * uploader's folder only), and each signing is logged as document.accessed.
 */
import type { SupabaseClient } from '@supabase/supabase-js'
import { resolvePersonNames } from '@/lib/attribution/person-names'
import { formatVoucher } from '@/lib/bookkeeping/voucher-series-resolver'
import { isDocumentKeyOfCompany, signDocumentObject } from '@/lib/core/documents/storage-key'
import { eventBus } from '@/lib/events'
import { roundOre } from '@/lib/money'
import { approvalOf, approvalUserId, type Approval } from '@/lib/pending-operations/approver'

/** How long a signed underlag link lives: as long as the document route's. */
const SIGNED_URL_SECONDS = 3600

export interface ActivityEntryLine {
  accountNumber: string
  accountName: string | null
  debit: number
  credit: number
  description: string | null
}

export interface ActivityEntryDocument {
  id: string
  fileName: string
  mime: string | null
  /** A signed link, null when the file could not be signed. */
  url: string | null
}

/** A party of the trail: the stored actor columns and the person they acted for. */
export interface ActivityParty {
  actorType: string | null
  actorLabel: string | null
  personName: string | null
}

export interface ActivityEntryDetail {
  id: string
  companyId: string
  voucher: string
  entryDate: string
  description: string
  status: string
  lines: ActivityEntryLine[]
  documents: ActivityEntryDocument[]
  booked: ActivityParty & { at: string | null }
  /**
   * The proposal it came from, when it was staged first, and who approved it
   * as the commit recorded it (lib/pending-operations/approver.ts): null when
   * the approval predates that record.
   */
  proposal:
    | (ActivityParty & { at: string; operationNumber: number | null; approval: Approval | null; approverName: string | null; approvedAt: string | null })
    | null
}

interface EntryRow {
  id: string
  voucher_series: string | null
  voucher_number: number | null
  entry_date: string
  description: string | null
  status: string
  committed_at: string | null
  committed_actor_type: string | null
  committed_actor_label: string | null
  committed_by: string | null
  user_id: string | null
  lines: Array<{
    account_number: string
    debit_amount: number | string | null
    credit_amount: number | string | null
    line_description: string | null
    sort_order: number | null
  }> | null
}

interface ProposalRow {
  created_at: string
  actor_type: string | null
  actor_label: string | null
  user_id: string | null
  result_data: unknown
  resolved_at: string | null
  operation_number: number | null
}

/**
 * The verifikat as the drawer shows it; null when the company is not a live
 * client of the team or the person cannot read the verifikat. Throws when a
 * read fails.
 */
export async function loadActivityEntry(
  supabase: SupabaseClient,
  service: SupabaseClient,
  input: { teamId: string; companyId: string; entryId: string; userId: string },
): Promise<ActivityEntryDetail | null> {
  const { teamId, companyId, entryId } = input

  const { data: company, error: companyError } = await supabase
    .from('companies')
    .select('id')
    .eq('id', companyId)
    .eq('team_id', teamId)
    .is('archived_at', null)
    .maybeSingle()
  if (companyError) throw companyError
  if (!company) return null

  const { data: entryData, error: entryError } = await supabase
    .from('journal_entries')
    .select(
      'id, voucher_series, voucher_number, entry_date, description, status, committed_at, committed_actor_type, committed_actor_label, committed_by, user_id, lines:journal_entry_lines(account_number, debit_amount, credit_amount, line_description, sort_order)',
    )
    .eq('company_id', companyId)
    .eq('id', entryId)
    .maybeSingle()
  if (entryError) throw entryError
  const entry = entryData as EntryRow | null
  if (!entry) return null

  const lines = [...(entry.lines ?? [])].sort((a, b) => (a.sort_order ?? 0) - (b.sort_order ?? 0))
  const accountNumbers = [...new Set(lines.map((line) => line.account_number))]

  const [accounts, documents, proposal] = await Promise.all([
    accountNumbers.length === 0
      ? Promise.resolve({ data: [], error: null })
      : supabase.from('chart_of_accounts').select('account_number, account_name').eq('company_id', companyId).in('account_number', accountNumbers),
    supabase
      .from('document_attachments')
      .select('id, file_name, mime_type, storage_path')
      .eq('company_id', companyId)
      .eq('journal_entry_id', entryId)
      .eq('is_current_version', true)
      .order('created_at', { ascending: true }),
    supabase
      .from('pending_operations')
      .select('created_at, actor_type, actor_label, user_id, result_data, resolved_at, operation_number')
      .eq('company_id', companyId)
      .eq('status', 'committed')
      .eq('result_data->>journal_entry_id', entryId)
      .order('created_at', { ascending: false })
      .limit(1),
  ])
  if (accounts.error) throw accounts.error
  if (documents.error) throw documents.error
  // The trail is a courtesy: without it the drawer still says who booked it.
  const proposalRow = proposal.error ? null : (((proposal.data ?? []) as ProposalRow[])[0] ?? null)

  const accountName = new Map(((accounts.data ?? []) as Array<{ account_number: string; account_name: string }>).map((a) => [a.account_number, a.account_name]))

  const docRows = (documents.data ?? []) as Array<{ id: string; file_name: string; mime_type: string | null; storage_path: string }>
  const signed = await Promise.all(
    docRows.map(async (doc): Promise<ActivityEntryDocument> => {
      if (!isDocumentKeyOfCompany(doc.storage_path, companyId)) return { id: doc.id, fileName: doc.file_name, mime: doc.mime_type, url: null }
      const [result] = await Promise.all([
        signDocumentObject(service, doc.storage_path, companyId, SIGNED_URL_SECONDS),
        eventBus.emit({ type: 'document.accessed', payload: { document: { id: doc.id, file_name: doc.file_name }, userId: input.userId, companyId } }),
      ])
      return { id: doc.id, fileName: doc.file_name, mime: doc.mime_type, url: result.error || !result.data ? null : result.data.signedUrl }
    }),
  )

  const bookedPerson = entry.committed_by ?? entry.user_id
  const approval = proposalRow ? approvalOf(proposalRow.result_data) : null
  const names = await resolvePersonNames(service, [bookedPerson, proposalRow?.user_id, approvalUserId(approval)])
  const nameOf = (id: string | null | undefined) => (id ? (names.get(id) ?? null) : null)

  return {
    id: entry.id,
    companyId,
    voucher: formatVoucher(entry),
    entryDate: entry.entry_date,
    description: entry.description ?? '',
    status: entry.status,
    lines: lines.map((line) => ({
      accountNumber: line.account_number,
      accountName: accountName.get(line.account_number) ?? null,
      debit: roundOre(Number(line.debit_amount) || 0),
      credit: roundOre(Number(line.credit_amount) || 0),
      description: line.line_description,
    })),
    documents: signed,
    booked: {
      actorType: entry.committed_actor_type,
      actorLabel: entry.committed_actor_label,
      personName: nameOf(bookedPerson),
      at: entry.committed_at,
    },
    proposal: proposalRow
      ? {
          actorType: proposalRow.actor_type,
          actorLabel: proposalRow.actor_label,
          personName: nameOf(proposalRow.user_id),
          at: proposalRow.created_at,
          operationNumber: proposalRow.operation_number,
          approval,
          approverName: nameOf(approvalUserId(approval)),
          approvedAt: proposalRow.resolved_at,
        }
      : null,
  }
}
