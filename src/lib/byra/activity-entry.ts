/**
 * One booked line of the byrå's Aktivitet, opened: the verifikat's lines, the
 * underlag beside them, and how it came in (who proposed it and when, who
 * approved it, who booked it). Read only.
 *
 * Read on the person's session, so RLS decides: a client the person does not
 * reach answers as not found, as does a verifikat of another company. The
 * company must also be a live client of the person's byrå team.
 *
 * The underlag is what the verifikat page counts as one: the files on the
 * verifikat itself (a struck link left out) and the file of a supplier
 * invoice it registers or pays. A customer invoice or a salary run it posts,
 * or the körjournal trips it was booked from, is its underlag without a file,
 * and is named instead.
 */
import type { SupabaseClient } from '@supabase/supabase-js'
import { resolvePersonNames } from '@/lib/attribution/person-names'
import { voucherLineViews, type PostingLineLike, type VoucherLineView } from '@/lib/bookkeeping/voucher-line-view'
import { formatVoucher } from '@/lib/bookkeeping/voucher-series-resolver'
import { getJournalEntryUnderlagReferences, type UnderlagReferenceType } from '@/lib/core/bookkeeping/journal-entry-references'
import { approvalOf, approvalUserId, type Approval } from '@/lib/pending-operations/approver'
import { accountNamesOf, isLiveClient, signedDocuments, type ActivityDocument } from './activity-documents'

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
  lines: VoucherLineView[]
  /** The client's own account names, by number. */
  accountNames: Record<string, string>
  documents: ActivityDocument[]
  /** What the verifikat rests on that has no file of its own to show. */
  references: Array<{ type: UnderlagReferenceType; number: string | null }>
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
  lines: Array<PostingLineLike & { sort_order: number | null }> | null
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
  const { teamId, companyId, entryId, userId } = input
  if (!(await isLiveClient(supabase, teamId, companyId))) return null

  const { data: entryData, error: entryError } = await supabase
    .from('journal_entries')
    .select(
      'id, voucher_series, voucher_number, entry_date, description, status, committed_at, committed_actor_type, committed_actor_label, committed_by, user_id, lines:journal_entry_lines(id, account_number, debit_amount, credit_amount, line_description, currency, amount_in_currency, sort_order)',
    )
    .eq('company_id', companyId)
    .eq('id', entryId)
    .maybeSingle()
  if (entryError) throw entryError
  const entry = entryData as EntryRow | null
  if (!entry) return null

  const lines = voucherLineViews([...(entry.lines ?? [])].sort((a, b) => (a.sort_order ?? 0) - (b.sort_order ?? 0)))

  const [accountNames, attached, references, proposal] = await Promise.all([
    accountNamesOf(
      supabase,
      companyId,
      lines.map((line) => line.account_number),
    ),
    supabase
      .from('document_attachments')
      .select('id')
      .eq('company_id', companyId)
      .eq('journal_entry_id', entryId)
      .eq('is_current_version', true)
      // A struck link is not the verifikat's underlag: the document was on the wrong one.
      .is('link_struck_at', null)
      .order('created_at', { ascending: false }),
    getJournalEntryUnderlagReferences(supabase, companyId, entryId),
    supabase
      .from('pending_operations')
      .select('created_at, actor_type, actor_label, user_id, result_data, resolved_at, operation_number')
      .eq('company_id', companyId)
      .eq('status', 'committed')
      .eq('result_data->>journal_entry_id', entryId)
      .order('created_at', { ascending: false })
      .limit(1),
  ])
  if (attached.error) throw attached.error
  // The trail is a courtesy: without it the drawer still says who booked it.
  const proposalRow = proposal.error ? null : (((proposal.data ?? []) as ProposalRow[])[0] ?? null)

  const bookedPerson = entry.committed_by ?? entry.user_id
  const approval = proposalRow ? approvalOf(proposalRow.result_data) : null
  const [documents, names] = await Promise.all([
    signedDocuments(supabase, service, {
      companyId,
      userId,
      ids: [
        ...((attached.data ?? []) as Array<{ id: string }>).map((doc) => doc.id),
        ...references.flatMap((reference) => (reference.document_id ? [reference.document_id] : [])),
      ],
    }),
    resolvePersonNames(service, [bookedPerson, proposalRow?.user_id, approvalUserId(approval)]),
  ])
  const nameOf = (id: string | null | undefined) => (id ? (names.get(id) ?? null) : null)

  return {
    id: entry.id,
    companyId,
    voucher: formatVoucher(entry),
    entryDate: entry.entry_date,
    description: entry.description ?? '',
    status: entry.status,
    lines,
    accountNames,
    documents,
    references: references.filter((reference) => !reference.document_id).map(({ type, number }) => ({ type, number })),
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
