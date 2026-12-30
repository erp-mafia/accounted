import { NextResponse } from 'next/server'
import { eventBus } from '@/lib/events'
import { validateBody } from '@/lib/api/validate'
import { SupplierImportExecuteSchema } from '@/lib/api/schemas'
import { orgNumberKey } from '@/lib/invariants/org-number'
import { createRegisterMatcher } from '@/lib/import/shared/register-match'
import { fetchAllRows } from '@/lib/supabase/fetch-all'
import { withRouteContext } from '@/lib/api/with-route-context'
import { registerRowFailures } from '@/lib/import/shared/register-row-failures'
import { recordRegisterImportRun, snapshotRowsForUndo } from '@/lib/import/register-runs'
import { errorResponseFromCode } from '@/lib/errors/get-structured-error'
import type { Supplier } from '@/types'
import type { SupplierImportExecuteResult } from '@/lib/import/suppliers/types'
import { getErrorMessage as getUserErrorMessage } from '@/lib/errors/get-error-message'
import { supplierPaymentTermsDays } from '@/lib/supplier-invoices/due-date'
import { typeAndCountryForUpdate } from '@/lib/import/shared/stated-fields'
import { checkCountryConsistency } from '@/lib/vat/country-codes'
import { normalizeBankNumber, resolveDomesticBankAccount } from '@/lib/bankgiro/domestic-account'
import { supplierBankAccount } from '@/lib/payments/supplier-payee'

interface ExistingSupplier {
  id: string
  name: string
  org_number: string | null
  email: string | null
  supplier_type: string
  country: string
  vat_number: string | null
  bank_account: string | null
  clearing_number: string | null
  account_number: string | null
}

/** A free-text account that starts with a Swedbank clearing number of five digits: "8327-9 123456789". */
const FIVE_DIGIT_CLEARING_FIRST = /^(8\d{3}-?\d)[-\s]+([\d\s-]+)$/

/**
 * Whether the file's account is the card's own, written with or without the
 * clearing number in front. Only whole accounts are compared: 23456789 is not
 * 123456789. An older card may hold its account only in the free-text
 * bank_account, where "8327-9 123456789" can be read with a clearing number of
 * four digits or five; both name the same account.
 */
function sameAccount(
  account: string,
  card: Pick<ExistingSupplier, 'bank_account' | 'clearing_number' | 'account_number'>,
): boolean {
  const readings = [card.account_number ? card : supplierBankAccount({ bankAccount: card.bank_account })]
  const fiveDigit = card.account_number ? null : FIVE_DIGIT_CLEARING_FIRST.exec(card.bank_account?.trim() ?? '')
  if (fiveDigit) readings.push({ clearing_number: fiveDigit[1], account_number: fiveDigit[2] })

  const stated = normalizeBankNumber(account)
  return stated !== '' && readings.some((held) => {
    const own = normalizeBankNumber(held.account_number)
    const resolved = resolveDomesticBankAccount(held.clearing_number, own)
    return (
      stated === own ||
      stated === normalizeBankNumber(held.clearing_number) + own ||
      // Without the clearing number that some accounts repeat in front.
      (resolved.ok && stated === resolved.account)
    )
  })
}

export const POST = withRouteContext(
  'register_import.suppliers.execute',
  async (request, ctx) => {
    const { user, supabase, companyId, log, requestId } = ctx

    const result = await validateBody(request, SupplierImportExecuteSchema, {
      log,
      operation: 'register_import.suppliers.execute',
    })
    if (!result.success) return result.response

    const { rows, update_duplicates } = result.data
    const opLog = log.child({ rowCount: rows.length, updateDuplicates: update_duplicates })

    if (rows.length === 0) {
      return errorResponseFromCode('REG_IMPORT_NO_ROWS', opLog, { requestId })
    }

    try {
      const beforeImport = await snapshotRowsForUndo(supabase, companyId, 'suppliers', update_duplicates)
      const existingRaw = await fetchAllRows(({ from, to }) =>
        supabase
          .from('suppliers')
          .select('id, name, org_number, email, supplier_type, country, vat_number, bank_account, clearing_number, account_number')
          .eq('company_id', companyId)
          .range(from, to),
      )
      const existing = existingRaw as unknown as ExistingSupplier[]

      // Org number, then e-mail, or a same-name supplier the user confirmed
      // (lib/import/shared/register-match.ts).
      const matcher = createRegisterMatcher(existing)

      const created: Supplier[] = []
      const updated: Supplier[] = []
      let skipped = 0
      // The rows that did not go in, and the row the batch stops at once the
      // session no longer writes in this company (registerRowFailures).
      const rowFailures = registerRowFailures(supabase, user.id, companyId)
      const errors = rowFailures.errors

      for (const row of rows) {
        const match = matcher.resolve(row, row.confirmed_duplicate_of)

        if (match) {
          if (!update_duplicates) {
            skipped++
            continue
          }

          // Merge mode: only overwrite fields where the file has a value. The
          // parser fills the type, country and currency in for a new
          // supplier; an update writes them only when the file states them,
          // the type and country by the customer import's rule
          // (lib/import/shared/stated-fields.ts) judged on whether the pair
          // agrees. The supplier register refuses no pair, so one the row's
          // own reading cannot make agree is written as the row states it.
          const typeAndCountry = typeAndCountryForUpdate(
            { type: row.supplier_type, type_stated: row.supplier_type_stated, country: row.country, country_stated: row.country_stated },
            { type: match.supplier_type, country: match.country },
            (type, country, writesTypeOrCountry) => writesTypeOrCountry
              ? checkCountryConsistency({ partyType: type, country, vatNumber: row.vat_number || match.vat_number })
              : null,
          )
          const typeAndCountryWrite = 'write' in typeAndCountry ? typeAndCountry.write : typeAndCountry.stated
          const merged: Record<string, unknown> = {}
          if (row.name) merged.name = row.name
          if (typeAndCountryWrite.type !== undefined) merged.supplier_type = typeAndCountryWrite.type
          if (row.org_number) merged.org_number = orgNumberKey(row.org_number) ?? row.org_number
          if (row.email) merged.email = row.email
          if (row.phone) merged.phone = row.phone
          if (row.address_line1) merged.address_line1 = row.address_line1
          if (row.address_line2) merged.address_line2 = row.address_line2
          if (row.postal_code) merged.postal_code = row.postal_code
          if (row.city) merged.city = row.city
          if (typeAndCountryWrite.country !== undefined) merged.country = typeAndCountryWrite.country
          if (row.vat_number) merged.vat_number = row.vat_number
          if (row.bankgiro) merged.bankgiro = row.bankgiro
          if (row.plusgiro) merged.plusgiro = row.plusgiro
          // One block: a new account never keeps the old one's clearing number,
          // nor the old account in the free-text field, which the payment
          // checks would go on accepting (cardPayeeKeys). The same account
          // without its clearing number changes nothing.
          if (row.account_number && !(row.clearing_number === null && sameAccount(row.account_number, match))) {
            merged.clearing_number = row.clearing_number
            merged.account_number = row.account_number
            merged.bank_account = null
          }
          if (row.iban) merged.iban = row.iban
          if (row.bic) merged.bic = row.bic
          if (row.default_payment_terms !== null) merged.default_payment_terms = row.default_payment_terms
          if (row.default_currency_stated) merged.default_currency = row.default_currency
          if (row.notes) merged.notes = row.notes

          if (Object.keys(merged).length === 0) {
            skipped++
            continue
          }

          const { data, error } = await supabase
            .from('suppliers')
            .update(merged)
            .eq('id', match.id)
            .eq('company_id', companyId)
            .select()
            .single()

          if (error) {
            if (await rowFailures.stopsAt(row, error)) break
            continue
          }
          if (data) {
            updated.push(data as Supplier)
            matcher.add(data as ExistingSupplier)
          }
          continue
        }

        const { data, error } = await supabase
          .from('suppliers')
          .insert({
            user_id: user.id,
            company_id: companyId,
            name: row.name,
            supplier_type: row.supplier_type,
            email: row.email,
            phone: row.phone,
            address_line1: row.address_line1,
            address_line2: row.address_line2,
            postal_code: row.postal_code,
            city: row.city,
            country: row.country || 'SE',
            // Stored as the 10-digit key like every other write path (#2391).
            org_number: row.org_number ? (orgNumberKey(row.org_number) ?? row.org_number) : row.org_number,
            vat_number: row.vat_number,
            bankgiro: row.bankgiro,
            plusgiro: row.plusgiro,
            clearing_number: row.clearing_number,
            account_number: row.account_number,
            iban: row.iban,
            bic: row.bic,
            default_payment_terms: supplierPaymentTermsDays(row.default_payment_terms),
            default_currency: row.default_currency || 'SEK',
            notes: row.notes,
          })
          .select()
          .single()

        if (error) {
          if (error.code === '23505') {
            skipped++
            continue
          }
          if (await rowFailures.stopsAt(row, error)) break
          continue
        }
        if (data) {
          created.push(data as Supplier)
          matcher.add(data as ExistingSupplier)
        }
      }

      for (const s of created) {
        await eventBus.emit({
          type: 'supplier.created',
          payload: { supplier: s, companyId, userId: user.id },
        })
      }

      await recordRegisterImportRun(supabase, { companyId, userId: user.id, kind: 'suppliers', created, updated, before: beforeImport }, opLog)

      // What went in before the stop is recorded above; the page gets the
      // answer the route gives a write from a tab that shows another
      // company, as on the customer import.
      if (rowFailures.stoppedAtRow !== null) {
        opLog.warn('supplier import stopped: the session may no longer write in this company', {
          stoppedAtRow: rowFailures.stoppedAtRow,
          created: created.length,
          updated: updated.length,
        })
        return errorResponseFromCode('ACTIVE_COMPANY_CHANGED', opLog, { requestId })
      }

      const response: SupplierImportExecuteResult = {
        success: errors.length === 0,
        created: created.length,
        updated: updated.length,
        skipped,
        failed: errors.length,
        errors,
      }

      opLog.info('supplier import complete', response)

      return NextResponse.json({ data: response })
    } catch (err) {
      opLog.error('supplier import execute failed', err as Error)
      return errorResponseFromCode('REG_IMPORT_EXECUTE_FAILED', opLog, {
        requestId,
        details: { reason: err instanceof Error ? getUserErrorMessage(err) : 'unknown' },
      })
    }
  },
  { requireWrite: true },
)
