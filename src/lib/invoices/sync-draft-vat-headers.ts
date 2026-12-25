import type { SupabaseClient } from '@supabase/supabase-js'
import type { CustomerType } from '@/types'
import { fetchAllRows } from '@/lib/supabase/fetch-all'
import { readSmallBusinessExemption, smallBusinessExemptionApplies } from '@/lib/invoices/small-business-exemption'
import { NO_VAT_STATEMENT } from '@/lib/invoices/invoice-vat-override'
import {
  deriveInvoiceVatHeader,
  resolveInvoiceVatRules,
  type InvoiceVatTreatmentOverride,
} from '@/lib/invoices/vat-rules'
import { createLogger } from '@/lib/logger'

const log = createLogger('invoices/sync-draft-vat-headers')

interface DraftRow {
  id: string
  vat_treatment: string | null
  moms_ruta: string | null
  reverse_charge_text: string | null
  vat_treatment_override: InvoiceVatTreatmentOverride | null
  delivery_country: string | null
  document_type: string | null
  items: { vat_rate: number | null; line_type: string | null; revenue_account?: string | null }[] | null
}

/**
 * The customer fields an invoice's VAT header is derived from
 * (resolveInvoiceVatRules). A write that changes one of them moves the
 * header of that customer's open drafts.
 */
export const DRAFT_VAT_CUSTOMER_FIELDS = [
  'customer_type',
  'vat_number',
  'vat_number_validated',
  'country',
  'services_supplied_abroad',
] as const

/**
 * The invoices whose VAT header follows their customer: open drafts that are
 * neither a credit note (it follows the invoice it credits) nor self-billed
 * (the counterparty's document), nor made under a VAT registration in another
 * country (it states its kind of sale, and issuing it checks that against the
 * customer: registrationIssueRefusal). The caller adds the customer filter.
 */
function followingDrafts<Columns extends string>(supabase: SupabaseClient, companyId: string, columns: Columns) {
  return supabase
    .from('invoices')
    .select(columns)
    .eq('company_id', companyId)
    .eq('status', 'draft')
    .is('credited_invoice_id', null)
    .eq('is_self_billed', false)
    .is('vat_registration_id', null)
}

/**
 * Re-derive the VAT header (treatment, ruta, statutory notice) of a
 * customer's open drafts from the customer as it is now.
 *
 * The header is written from the customer when a draft is created or edited.
 * A draft is not an issued document yet, so when the customer changes under
 * it (typically a VIES check that passes after the draft was made) the draft
 * must follow: otherwise it keeps "25 %" on the page and, once sent, books a
 * 0 % line as momsfri instead of reverse charge, prints no reverse-charge
 * notice, and never reaches ruta 39 or the periodisk sammanställning.
 *
 * Only the header moves. Line rates and amounts are the user's and stay put;
 * a Swedish rate still sitting on a line to a now reverse-charge customer is
 * surfaced by the draft's VAT notice, not rewritten here. Credit notes follow
 * the invoice they credit, and self-billed rows are the counterparty's
 * document, so neither is touched. Issued invoices never are.
 *
 * A draft that states its own treatment (#2906: vat_treatment_override,
 * delivery_country) is re-decided from that statement AND the customer as
 * it is now, through the same resolveInvoiceVatRules the builder uses. When
 * the customer no longer supports it (an intra-EU supply whose buyer VAT
 * number lost its validation), the draft falls back to the customer's
 * treatment and the statement is cleared with it: it never keeps 0 % the
 * facts no longer support, and a delivery_country left behind under a
 * header it no longer explains could not route revenue to 3105 / 3108.
 *
 * Best effort: returns the number of drafts updated and never throws, so a
 * customer write that already succeeded is not reported as failed.
 */
export async function syncDraftVatHeadersForCustomer(
  supabase: SupabaseClient,
  companyId: string,
  customerId: string,
): Promise<number> {
  try {
    const { data: customer, error: customerError } = await supabase
      .from('customers')
      .select(`id, ${DRAFT_VAT_CUSTOMER_FIELDS.join(', ')}`)
      .eq('id', customerId)
      .eq('company_id', companyId)
      .maybeSingle()
    // A failed read leaves every draft as it is (best effort, as above), logged:
    // a stale header is issued as it stands.
    if (customerError) {
      log.warn('draft VAT header sync: customer could not be read; drafts left as they are', { companyId, customerId, error: customerError.message })
      return 0
    }
    if (!customer) return 0

    const { data: drafts, error: draftsError } = await followingDrafts(
      supabase,
      companyId,
      'id, vat_treatment, moms_ruta, reverse_charge_text, vat_treatment_override, delivery_country, document_type, items:invoice_items(vat_rate, line_type, revenue_account)',
    ).eq('customer_id', customerId)
    if (draftsError) {
      log.warn('draft VAT header sync: drafts could not be read; drafts left as they are', { companyId, customerId, error: draftsError.message })
      return 0
    }
    if (!drafts || drafts.length === 0) return 0

    const { data: settings, error: settingsError } = await supabase
      .from('company_settings')
      .select('vat_registered')
      .eq('company_id', companyId)
      .maybeSingle()
    // A failed read leaves every draft as it is (best effort, as above), logged.
    if (settingsError) {
      log.warn('draft VAT header sync: company settings could not be read; drafts left as they are', { companyId, customerId, error: settingsError.message })
      return 0
    }
    const vatRegistered = settings?.vat_registered !== false
    const exemptionRead = vatRegistered ? null : await readSmallBusinessExemption(supabase, companyId)
    if (exemptionRead && !exemptionRead.ok) {
      log.warn('draft VAT header sync: small business exemption could not be read; drafts left as they are', { companyId, customerId })
      return 0
    }
    const smallBusinessExemption = exemptionRead?.exemption === true

    // The select is built from DRAFT_VAT_CUSTOMER_FIELDS, so its row type is
    // not inferred from a literal: the fields are named here instead.
    const current = customer as unknown as {
      id: string
      customer_type: CustomerType
      vat_number: string | null
      vat_number_validated: boolean | null
      country: string | null
      services_supplied_abroad: boolean | null
    }
    const customerDefault = resolveInvoiceVatRules(current)

    let updated = 0
    for (const draft of drafts as DraftRow[]) {
      const lineRates = [
        ...new Set(
          (draft.items ?? [])
            .filter((item) => item.line_type !== 'text')
            .map((item) => item.vat_rate ?? 0),
        ),
      ]
      const stated = draft.vat_treatment_override != null || draft.delivery_country != null
      const resolved = stated
        ? resolveInvoiceVatRules(current, {
            ...NO_VAT_STATEMENT,
            vat_treatment: draft.vat_treatment_override,
            delivery_country: draft.delivery_country,
          })
        : customerDefault
      const fallback = !resolved.ok
      const rules = resolved.ok ? resolved.rules : customerDefault.ok ? customerDefault.rules : null
      if (!rules) continue
      const header = deriveInvoiceVatHeader(rules, lineRates, {
        vatRegistered,
        smallBusinessExemption: smallBusinessExemptionApplies(smallBusinessExemption, current, draft.items ?? [], {
          documentType: draft.document_type,
        }),
      })
      if (
        !fallback &&
        header.vat_treatment === draft.vat_treatment &&
        header.moms_ruta === draft.moms_ruta &&
        header.reverse_charge_text === draft.reverse_charge_text
      ) {
        continue
      }
      const update = fallback ? { ...header, vat_treatment_override: null, delivery_country: null } : header
      // status = 'draft' again in the filter: a draft issued between the read
      // and this write keeps the header it was issued with.
      const { error } = await supabase
        .from('invoices')
        .update(update)
        .eq('id', draft.id)
        .eq('company_id', companyId)
        .eq('status', 'draft')
      if (error) {
        log.warn('draft VAT header sync: a draft could not be updated; it keeps its old header', {
          companyId,
          customerId,
          invoiceId: draft.id,
          error: error.message,
        })
        continue
      }
      updated++
    }
    return updated
  } catch (err) {
    log.warn('draft VAT headers could not be synced after a customer change', {
      companyId,
      customerId,
      error: err instanceof Error ? err.message : String(err),
    })
    return 0
  }
}

/** Customer ids per drafts lookup: 200 uuids is about 7.5 kB of query string. */
const DRAFT_LOOKUP_ID_SLICE = 200

/**
 * Of `customerIds`, the ones with at least one draft that follows its
 * customer. On a failed read, all of them.
 */
async function customersWithFollowingDrafts(
  supabase: SupabaseClient,
  companyId: string,
  customerIds: string[],
): Promise<Set<string>> {
  try {
    const rows = await fetchAllRows<{ customer_id: string }>(({ from, to }) =>
      followingDrafts(supabase, companyId, 'customer_id')
        .in('customer_id', customerIds)
        .order('id')
        .range(from, to),
    )
    return new Set(rows.map((row) => row.customer_id))
  } catch {
    // Safe to ignore: not knowing which customers have a draft only costs
    // reads, as each customer's own sync then reads its drafts.
    return new Set(customerIds)
  }
}

/** A customer a bulk write changed: the fields it changed, as they were before. */
export interface ChangedCustomer {
  id: string
  before: Record<string, unknown>
}

export interface ChangedCustomersDraftSync {
  /** Drafts whose header was re-derived. */
  updated: number
  /**
   * The changes the deadline stopped before: nothing was written for them,
   * and passing them again (with no deadline) finishes the sync.
   */
  unsynced: ChangedCustomer[]
}

/**
 * syncDraftVatHeadersForCustomer for every customer a bulk write changed,
 * given the fields it changed on each (`before`: the register import's
 * record of a merge-update, or the same record read back by its undo). For
 * the writers that do not pass through updateCustomer, which syncs on its
 * own. Best effort, like the single sync.
 *
 * A customer whose change touched none of DRAFT_VAT_CUSTOMER_FIELDS is
 * skipped without a read. For the rest, one drafts lookup per slice of ids
 * finds the customers that have a draft at all, and only those are synced:
 * an import that changes a thousand cards costs a few reads, not a thousand
 * syncs.
 *
 * With `deadline` (epoch ms), nothing new is started once it has passed: the
 * changes not done yet come back in `unsynced`, so the caller can first do
 * what must not wait for the sync and then finish it.
 */
export async function syncDraftVatHeadersForChangedCustomers(
  supabase: SupabaseClient,
  companyId: string,
  changes: ReadonlyArray<ChangedCustomer>,
  options: { deadline?: number } = {},
): Promise<ChangedCustomersDraftSync> {
  const pastDeadline = () => options.deadline !== undefined && Date.now() >= options.deadline
  const vatChanges = changes.filter((change) =>
    DRAFT_VAT_CUSTOMER_FIELDS.some((field) => field in change.before),
  )

  const withDrafts: ChangedCustomer[] = []
  for (let i = 0; i < vatChanges.length; i += DRAFT_LOOKUP_ID_SLICE) {
    if (pastDeadline()) return { updated: 0, unsynced: [...withDrafts, ...vatChanges.slice(i)] }
    const slice = vatChanges.slice(i, i + DRAFT_LOOKUP_ID_SLICE)
    const ids = await customersWithFollowingDrafts(supabase, companyId, slice.map((change) => change.id))
    withDrafts.push(...slice.filter((change) => ids.has(change.id)))
  }

  let updated = 0
  for (let i = 0; i < withDrafts.length; i++) {
    if (pastDeadline()) return { updated, unsynced: withDrafts.slice(i) }
    updated += await syncDraftVatHeadersForCustomer(supabase, companyId, withDrafts[i].id)
  }
  return { updated, unsynced: [] }
}
