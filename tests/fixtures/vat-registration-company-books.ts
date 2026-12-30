import { randomUUID } from 'node:crypto'
import { createJournalEntry, reverseEntry } from '@/lib/bookkeeping/engine'
import { sumOre } from '@/lib/money'
import type { OperationContext } from '@/lib/operations/types'
import { createVatRegistration } from '@/lib/vat/vat-registrations'
import { BUYERS, CUSTOMER_INVOICES, NL_REGISTRATION, SUPPLIER_INVOICES, SUPPLIERS, VOUCHERS } from './vat-registration-company'

/**
 * Books the hand-made company (./vat-registration-company.ts) in a real
 * database: the registration through its own service, the documents straight
 * into their tables, every verifikat and storno through the engine. The
 * pg-real test and an end-to-end script share it.
 */
export interface CompanyBooksTarget {
  ctx: OperationContext
  /** SQL as the database's owner, for the document rows. */
  query: (sql: string, values: unknown[]) => Promise<{ rows: Array<Record<string, unknown>> }>
  fiscalPeriodId: string
  /** False: the same company without its Dutch registration, for the Swedish return. */
  abroad: boolean
}

export interface CompanyBooks {
  registrationId: string | null
  /** The verifikat by its key in the fixture. */
  entryIds: Map<string, string>
  documentIds: Map<string, string>
  customerIds: Map<string, string>
  supplierIds: Map<string, string>
}

export async function bookCompany({ ctx, query, fiscalPeriodId, abroad }: CompanyBooksTarget): Promise<CompanyBooks> {
  const { supabase, companyId, userId } = ctx
  const owner = [userId, companyId]

  let registrationId: string | null = null
  if (abroad) {
    const created = await createVatRegistration(ctx, {
      country: NL_REGISTRATION.country,
      vat_number: NL_REGISTRATION.vat_number,
      rates: [...NL_REGISTRATION.rates],
      create_accounts: true,
    })
    if (!created.ok || created.dryRun) throw new Error(`the registration was refused: ${JSON.stringify(created)}`)
    registrationId = created.data.registration.vat_registration_id
  }

  const customerIds = new Map<string, string>()
  for (const [key, party] of Object.entries(BUYERS)) {
    const id = randomUUID()
    const type = party.country === 'SE' ? 'swedish_business' : party.country === 'US' ? 'non_eu_business' : 'eu_business'
    await query(
      `INSERT INTO public.customers (id, user_id, company_id, name, customer_type, country, vat_number) VALUES ($1, $2, $3, $4, $5, $6, $7)`,
      [id, ...owner, party.name, type, party.country, party.vat_number],
    )
    customerIds.set(key, id)
  }
  const supplierIds = new Map<string, string>()
  for (const [key, party] of Object.entries(SUPPLIERS)) {
    const id = randomUUID()
    await query(
      `INSERT INTO public.suppliers (id, user_id, company_id, name, supplier_type, country, vat_number) VALUES ($1, $2, $3, $4, 'eu_business', $5, $6)`,
      [id, ...owner, party.name, party.country, party.vat_number],
    )
    supplierIds.set(key, id)
  }

  const documentIds = new Map<string, string>()
  for (const invoice of CUSTOMER_INVOICES) {
    if (invoice.abroad && !abroad) continue
    const id = randomUUID()
    // One whose verifikat was reversed was withdrawn before it was sent.
    const withdrawn = VOUCHERS.some((voucher) => voucher.document === invoice.key && voucher.storno_on)
    const net = sumOre(invoice.items.map((item) => item.net))
    const vat = sumOre(invoice.items.map((item) => item.vat))
    await query(
      `INSERT INTO public.invoices
         (id, user_id, company_id, customer_id, invoice_number, invoice_date, due_date, status, currency, exchange_rate,
          subtotal, vat_amount, total, vat_treatment, moms_ruta, vat_registration_id, seller_vat_number, creation_complete)
       VALUES ($1, $2, $3, $4, $5, $6, $6, $16, $7, $8, $9, $10, $11, $12, $13, $14, $15, true)`,
      [
        id, ...owner, customerIds.get(invoice.buyer), invoice.number, invoice.date, invoice.currency, invoice.exchange_rate,
        net, vat, sumOre([net, vat]),
        invoice.abroad ? 'foreign_registration' : 'reverse_charge', invoice.abroad ? null : '35',
        invoice.abroad ? registrationId : null, invoice.abroad ? NL_REGISTRATION.vat_number : null,
        withdrawn ? 'cancelled' : 'sent',
      ],
    )
    for (const [index, item] of invoice.items.entries()) {
      await query(
        `INSERT INTO public.invoice_items (invoice_id, sort_order, description, quantity, unit_price, line_total, vat_rate, vat_amount, revenue_account, vat_account)
         VALUES ($1, $2, 'Vara', 1, $3, $3, $4, $5, $6, $7)`,
        [id, index, item.net, item.vat_rate, item.vat, item.revenue_account, item.vat_account],
      )
    }
    documentIds.set(invoice.key, id)
  }

  if (abroad) {
    for (const [index, invoice] of SUPPLIER_INVOICES.entries()) {
      const id = randomUUID()
      const net = sumOre(invoice.items.map((item) => item.net))
      const vat = sumOre(invoice.items.map((item) => item.vat))
      await query(
        `INSERT INTO public.supplier_invoices
           (id, user_id, company_id, supplier_id, arrival_number, supplier_invoice_number, invoice_date, due_date, status, currency, exchange_rate,
            subtotal, vat_amount, total, remaining_amount, is_credit_note, vat_treatment, vat_registration_id, registration_purchase)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $7, 'approved', $8, $9, $10, $11, $12, $12, $13, 'foreign_registration', $14, $15)`,
        [
          id, ...owner, supplierIds.get(invoice.supplier), 900 + index, invoice.number, invoice.date, invoice.currency, invoice.exchange_rate,
          net, vat, sumOre([net, vat]), invoice.credit_note ?? false, registrationId, invoice.registration_purchase,
        ],
      )
      for (const [order, item] of invoice.items.entries()) {
        await query(
          `INSERT INTO public.supplier_invoice_items
             (supplier_invoice_id, sort_order, description, quantity, unit_price, line_total, account_number, vat_rate, vat_amount,
              reverse_charge_rate, vat_account, self_assessed_vat_account)
           VALUES ($1, $2, 'Inköp', 1, $3, $3, $4, $5, $6, $7, $8, $9)`,
          [id, order, item.net, item.account, item.vat_rate, item.vat, item.reverse_charge_rate, item.vat_account, item.self_assessed_vat_account],
        )
      }
      documentIds.set(invoice.key, id)
    }
  }

  const entryIds = new Map<string, string>()
  for (const voucher of VOUCHERS) {
    if (voucher.abroad && !abroad) continue
    const entry = await createJournalEntry(supabase, companyId, userId, {
      fiscal_period_id: fiscalPeriodId,
      entry_date: voucher.date,
      description: voucher.text,
      source_type: voucher.source_type,
      ...(voucher.document ? { source_id: documentIds.get(voucher.document) } : {}),
      lines: voucher.lines.map((line) => ({
        account_number: line.account,
        debit_amount: line.debit ?? 0,
        credit_amount: line.credit ?? 0,
        ...(line.currency ? { currency: line.currency, amount_in_currency: line.amount, exchange_rate: line.rate } : {}),
      })),
    })
    entryIds.set(voucher.key, entry.id)
    if (voucher.storno_on) {
      const storno = await reverseEntry(supabase, companyId, userId, entry.id, voucher.storno_on)
      entryIds.set(`${voucher.key}-storno`, storno.id)
    }
  }
  return { registrationId, entryIds, documentIds, customerIds, supplierIds }
}
