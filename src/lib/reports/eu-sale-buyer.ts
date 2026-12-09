/**
 * The buyer of an EU sale booked without a register invoice, named on its
 * verifikat so the periodisk sammanställning can file it.
 *
 * The PS reports EU sales of goods and of services where the buyer owes the
 * tax in its own country, per buyer VAT number (SFL 35 kap 2 §; the period
 * and the amounts are the ledger's, as in rutor 35, 38 and 39). A sale booked
 * by hand, imported with SIE or migrated from another system has no register
 * invoice to name the buyer, so it was reported as UNATTRIBUTED_EU_SALE, and
 * under kontantmetoden nothing in Accounted could name one: registering the
 * booked invoice is a faktureringsmetod path. Naming the buyer here is the
 * same fact the user would otherwise type into Skatteverket's e-tjänst.
 *
 * The buyer is stored beside the verifikat (journal_entry_eu_buyers), never
 * on it: posted entries are immutable (BFL 5 kap 5 §). It is keyed on the
 * original of the verifikat's storno/rättelse chain, so the original, its
 * storno and its correction are filed under one buyer and net as ruta 39
 * nets them; the PS reads it back with getEuSaleBuyersForEntries.
 *
 * A verifikat an invoice already explains is refused: the invoice's customer
 * is the buyer, and two answers to one question is how a sale is filed twice.
 * Shared by the dashboard route, v1 and MCP (lib/operations/journal-entries.ts).
 */
import { getErrorMessage } from '@/lib/errors/get-error-message'
import { formatVoucher } from '@/lib/bookkeeping/voucher-series-resolver'
import { correctionChainRoot } from '@/lib/core/bookkeeping/correction-chain'
import {
  INVOICE_SOURCED_ENTRY_TYPES,
  getInvoicesExplainingJournalEntries,
} from '@/lib/core/bookkeeping/journal-entry-references'
import type { OperationContext, OperationOutcome } from '@/lib/operations/types'
import {
  declarationCountsEntry,
  isPsBuyerCard,
  normalizeVatNumber,
  resolvePsAccountBuckets,
  survivingCustomers,
} from './periodisk-sammanstallning'

export interface EuSaleBuyerResult {
  journal_entry_id: string
  /** The original verifikat of the chain the buyer is stored on (the same id outside a chain). */
  sale_journal_entry_id: string
  customer_id: string | null
  customer_name: string | null
}

interface EntryRow {
  id: string
  status: string
  voucher_series: string | null
  voucher_number: number | null
  entry_date: string
  description: string | null
  source_type: string | null
  source_id: string | null
  reverses_id: string | null
  correction_of_id: string | null
  journal_entry_lines: Array<{ account_number: string }> | null
}

interface CustomerRow {
  id: string
  name: string
  country: string | null
  vat_number: string | null
}

function voucherOf(entry: { id: string; voucher_series: string | null; voucher_number: number | null }): string {
  return entry.voucher_number ? formatVoucher(entry) : entry.id
}

function failed(error: unknown): OperationOutcome<never> {
  return { ok: false, code: 'EU_SALE_BUYER_FAILED', messageSv: getErrorMessage(error) }
}

/**
 * Name `customerId` as the buyer of the EU sale on `entryId`, or remove the
 * buyer with null. Dry runs read and validate only.
 */
export async function setEuSaleBuyer(
  ctx: OperationContext,
  entryId: string,
  customerId: string | null,
  options: { dryRun?: boolean } = {},
): Promise<OperationOutcome<EuSaleBuyerResult>> {
  const { supabase, companyId } = ctx

  const { data: entryData, error: entryError } = await supabase
    .from('journal_entries')
    .select('id, status, voucher_series, voucher_number, entry_date, description, source_type, source_id, reverses_id, correction_of_id, journal_entry_lines(account_number)')
    .eq('id', entryId)
    .eq('company_id', companyId)
    .maybeSingle()
  if (entryError) return failed(entryError)
  const entry = entryData as EntryRow | null
  if (!entry) return { ok: false, code: 'JOURNAL_ENTRY_NOT_FOUND', details: { journal_entry_id: entryId } }
  if (entry.status !== 'posted' && entry.status !== 'reversed') {
    return { ok: false, code: 'EU_SALE_BUYER_NOT_POSTED', details: { journal_entry_id: entryId, status: entry.status } }
  }

  const root = await correctionChainRoot(supabase, companyId, entry)
  if (!root) return { ok: false, code: 'EU_SALE_BUYER_FAILED', details: { journal_entry_id: entryId, reason: 'chain_root_not_reached' } }
  // The original the buyer is stored on: when it is an earlier verifikat,
  // its period's sammanställning changes too, so the preview names it.
  let sale: { id: string; voucher_series: string | null; voucher_number: number | null; entry_date: string } = entry
  if (root.id !== entry.id) {
    const { data: rootRow, error: rootError } = await supabase
      .from('journal_entries')
      .select('id, voucher_series, voucher_number, entry_date')
      .eq('id', root.id)
      .eq('company_id', companyId)
      .maybeSingle()
    if (rootError) return failed(rootError)
    if (rootRow) sale = rootRow as typeof sale
  }

  const { data: current, error: currentError } = await supabase
    .from('journal_entry_eu_buyers')
    .select('customer_id')
    .eq('journal_entry_id', root.id)
    .eq('company_id', companyId)
    .maybeSingle()
  if (currentError) return failed(currentError)
  const currentCustomerId = (current as { customer_id: string } | null)?.customer_id ?? null

  let customer: CustomerRow | null = null
  // The card the list files the sale under: the customer, or the card it was merged into.
  let filed: CustomerRow | null = null
  if (customerId !== null) {
    // An invoice that explains the sale (its own link or its chain's)
    // already names its buyer; the engine's own invoice entries always have one.
    const explained = (await getInvoicesExplainingJournalEntries(supabase, companyId, [entry])).get(entry.id) ?? []
    if (explained.length > 0 || INVOICE_SOURCED_ENTRY_TYPES.has(entry.source_type ?? '')) {
      return {
        ok: false,
        code: 'EU_SALE_BUYER_INVOICE_LINKED',
        details: { journal_entry_id: entryId, voucher: voucherOf(entry), invoice_ids: explained },
      }
    }

    const buckets = await resolvePsAccountBuckets(supabase, companyId)
    const euSaleAccounts = Array.from(new Set(
      (entry.journal_entry_lines ?? []).map((line) => line.account_number).filter((account) => buckets.has(account)),
    ))
    // On an EU-sale account, and counted there by the declaration: the
    // posted bokslut or a momsredovisning moves the same accounts and is no sale.
    let declared = false
    if (euSaleAccounts.length > 0) {
      try {
        declared = await declarationCountsEntry(supabase, companyId, entry, euSaleAccounts)
      } catch (error) {
        return failed(error)
      }
    }
    if (!declared) {
      return {
        ok: false,
        code: 'EU_SALE_BUYER_NOT_EU_SALE',
        details: { journal_entry_id: entryId, voucher: voucherOf(entry), eu_sale_accounts: Array.from(buckets.keys()).sort() },
      }
    }

    const { data: customerData, error: customerError } = await supabase
      .from('customers')
      .select('id, name, country, vat_number')
      .eq('id', customerId)
      .eq('company_id', companyId)
      .maybeSingle()
    if (customerError) return failed(customerError)
    customer = customerData as CustomerRow | null
    if (!customer) return { ok: false, code: 'CUSTOMER_NOT_FOUND', details: { customer_id: customerId } }

    // The report files a merged-away card under the card it was merged into
    // (survivingCustomers), so that card is the one checked and previewed.
    // The row keeps the card chosen, which an undone merge gives back.
    let survivorId: string | null
    try {
      survivorId = (await survivingCustomers(supabase, companyId, new Set([customer.id]))).get(customer.id) ?? null
    } catch (error) {
      return failed(error)
    }
    filed = customer
    if (survivorId !== customer.id) {
      filed = null
      if (survivorId) {
        const { data: survivorData, error: survivorError } = await supabase
          .from('customers')
          .select('id, name, country, vat_number')
          .eq('id', survivorId)
          .eq('company_id', companyId)
          .maybeSingle()
        if (survivorError) return failed(survivorError)
        filed = survivorData as CustomerRow | null
      }
      if (!filed) return { ok: false, code: 'CUSTOMER_NOT_FOUND', details: { customer_id: customerId } }
    }

    // The PS row is the buyer's VAT number in another EU country: a customer
    // without one (a country prefix alone is none) cannot be filed, so it is
    // refused here rather than turned into a blocking warning on the report.
    if (!isPsBuyerCard(filed)) {
      return {
        ok: false,
        code: 'EU_SALE_BUYER_CUSTOMER_NOT_EU',
        details: {
          customer_id: filed.id,
          customer_name: filed.name,
          country: filed.country,
          has_vat_number: normalizeVatNumber(filed.vat_number) !== '',
        },
      }
    }
  }

  if (options.dryRun) {
    return {
      ok: true,
      dryRun: true,
      preview: {
        journal_entry_id: entry.id,
        voucher: voucherOf(entry),
        entry_date: entry.entry_date,
        description: entry.description,
        sale_journal_entry_id: root.id,
        sale_voucher: voucherOf(sale),
        sale_entry_date: sale.entry_date,
        old_customer_id: currentCustomerId,
        // Labelled for the approver only when it is another verifikat: its
        // period's sammanställning changes too (the review hides `will`).
        original_voucher: sale.id !== entry.id ? `${voucherOf(sale)} (${sale.entry_date})` : null,
        new_customer_id: customer?.id ?? null,
        new_customer_name: filed?.name ?? null,
        new_customer_vat_number: filed?.vat_number ?? null,
        will: (customer
          ? 'file this EU sale under the customer (or the customer it is later merged into) in the periodisk sammanställning; the verifikat itself is not changed'
          : 'remove the buyer named on this EU sale; while the declaration counts the sale and no customer invoice explains it, the periodisk sammanställning reports it as unattributed again')
          + (sale.id !== entry.id
            ? `. The buyer is stored on the original verifikat ${voucherOf(sale)} (${sale.entry_date}) and applies to its whole rättelse chain: a sammanställning already filed for that period needs a correction too`
            : ''),
      },
    }
  }

  if (customer) {
    const { error } = await supabase
      .from('journal_entry_eu_buyers')
      .upsert(
        { journal_entry_id: root.id, company_id: companyId, customer_id: customer.id, user_id: ctx.userId },
        { onConflict: 'journal_entry_id' },
      )
    if (error) return failed(error)
  } else if (currentCustomerId) {
    const { error } = await supabase
      .from('journal_entry_eu_buyers')
      .delete()
      .eq('journal_entry_id', root.id)
      .eq('company_id', companyId)
    if (error) return failed(error)
  }

  return {
    ok: true,
    data: {
      journal_entry_id: entry.id,
      sale_journal_entry_id: root.id,
      customer_id: customer?.id ?? null,
      customer_name: customer?.name ?? null,
    },
  }
}
