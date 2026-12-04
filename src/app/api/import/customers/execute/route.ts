import { NextResponse } from 'next/server'
import { eventBus } from '@/lib/events'
import { validateBody } from '@/lib/api/validate'
import { CustomerImportExecuteSchema } from '@/lib/api/schemas'
import { createRegisterMatcher, customerMatchRow } from '@/lib/import/shared/register-match'
import { fetchAllRows } from '@/lib/supabase/fetch-all'
import { withRouteContext } from '@/lib/api/with-route-context'
import { registerRowFailures } from '@/lib/import/shared/register-row-failures'
import { diffUpdatedRows, recordRegisterImportRun, snapshotRowsForUndo } from '@/lib/import/register-runs'
import { syncDraftVatHeadersForChangedCustomers } from '@/lib/invoices/sync-draft-vat-headers'
import { errorResponseFromCode } from '@/lib/errors/get-structured-error'
import type { Customer } from '@/types'
import type { CustomerImportExecuteResult } from '@/lib/import/customers/types'
import { getErrorMessage as getUserErrorMessage } from '@/lib/errors/get-error-message'
import { encryptCustomerPersonalNumber, maskCustomerRow } from '@/lib/customers/protect-personal-number'
import {
  isOrgNumberRefusedOnIndividual,
  isPersonalNumberOrgNumberDisallowed,
  normalizeReroutedPersonalNumber,
  orgNumberHoldsPersonalNumber,
} from '@/lib/invariants/personal-number-shape'
import { COUNTRY_CONSISTENCY_MESSAGES, checkCountryConsistency } from '@/lib/vat/country-codes'
import { getErrorEntry } from '@/lib/errors/structured-errors'
import { typeAndCountryForUpdate, type TypeStated } from '@/lib/import/shared/stated-fields'
import { invoiceTermsFor } from '@/lib/invoices/due-date'
import { resolveDefaultPaymentTerms } from '@/lib/customers/default-payment-terms'
import { canHoldServicesSuppliedAbroad } from '@/lib/vat/services-supplied-abroad'

/**
 * A large register goes in as several requests (lib/import/register-import-flow.ts
 * executeBatches); one batch's merges and the drafts they move fit well
 * inside this, as on the article import.
 */
export const maxDuration = 300

/**
 * How far into the request the draft sync may run ahead of the run record,
 * and how far at all. Past the first the run is recorded first, so a slow
 * sync can never cost the import its undo; the customers the sync had not
 * reached are synced after the record, and the undo keeps those as used since
 * the import. Past the second nothing new is started, so the answer goes out
 * before the platform ends the request (a 504 would make the wizard send the
 * batch again, and that attempt changes nothing and so syncs nothing); the
 * customers still left are logged.
 */
const DRAFT_SYNC_BEFORE_RECORD_MS = (maxDuration - 60) * 1000
const DRAFT_SYNC_END_MS = (maxDuration - 10) * 1000

interface ExistingCustomer {
  id: string
  name: string
  customer_number: string | null
  org_number: string | null
  /** Ciphertext; read only to know whether one is stored. */
  personal_number: string | null
  email: string | null
  phone: string | null
  address_line1: string | null
  address_line2: string | null
  postal_code: string | null
  city: string | null
  country: string
  vat_number: string | null
  default_payment_terms: number
  notes: string | null
  customer_type: string
  /** Tjänster utomlands (ML 6 kap. 58-59 §§): cleared when the update takes the card out of that case. */
  services_supplied_abroad: boolean | null
}

/**
 * What an update does to a matched customer's type and country: the fields to
 * write, or why the row is not imported.
 *
 * It writes what the row states (typeAndCountryForUpdate,
 * lib/import/shared/stated-fields.ts): the parser fills a type and a country
 * in for a new customer, and an update keeps the customer's own. The customer
 * form's rules (the country rule, #2025; an org number on a private person; a
 * personnummer on a foreign business) are judged on the result, each only when
 * the update touches a field it reads, as in updateCustomer. A result that
 * still breaks one after the row's own reading has filled in what it could
 * refuses the row.
 */
function customerTypeAndCountry(
  row: {
    customer_type: string
    customer_type_stated: TypeStated
    country: string
    country_stated: boolean
    vat_number: string | null
    org_number: string | null
    personal_number: string | null
  },
  customer: ExistingCustomer,
): { write: { customer_type?: string; country?: string } } | { refusal: string } {
  // The file's org number: the schema moves a personnummer out of it when
  // the row reads as a private person.
  const fileOrgNumber = row.org_number || row.personal_number
  const brokenRule = (customerType: string, country: string | null, writesTypeOrCountry: boolean) => {
    if (writesTypeOrCountry || row.vat_number) {
      const issue = checkCountryConsistency({ partyType: customerType, country, vatNumber: row.vat_number || customer.vat_number })
      if (issue) return COUNTRY_CONSISTENCY_MESSAGES[issue].sv
    }
    if (isOrgNumberRefusedOnIndividual(customerType, fileOrgNumber)) {
      return getErrorEntry('CUSTOMER_ORG_NUMBER_ON_INDIVIDUAL')?.message_sv ?? null
    }
    // A company keeps its org number when the file has none; that one is
    // judged only against a type the update changes.
    const orgNumber = fileOrgNumber || (customerType !== customer.customer_type ? customer.org_number : null)
    if (isPersonalNumberOrgNumberDisallowed(customerType, orgNumber)) {
      return getErrorEntry('CUSTOMER_ORG_NUMBER_IS_PERSONAL')?.message_sv ?? null
    }
    return null
  }

  const update = typeAndCountryForUpdate(
    { type: row.customer_type, type_stated: row.customer_type_stated, country: row.country, country_stated: row.country_stated },
    { type: customer.customer_type, country: customer.country },
    brokenRule,
  )
  if ('broken' in update) return { refusal: update.broken }
  const { type, country } = update.write
  return {
    write: {
      ...(type !== undefined ? { customer_type: type } : {}),
      ...(country !== undefined ? { country } : {}),
    },
  }
}

/**
 * POST /api/import/customers/execute
 *
 * Imports validated customer rows. Duplicates (matched by customer number,
 * org number or e-mail, or a same-name customer the user confirmed: see
 * lib/import/shared/register-match.ts) are either updated (merge: only
 * non-empty file fields overwrite, and the type and country only when the
 * file states them) or skipped based on `update_duplicates`.
 *
 * An individual's personnummer arrives in the org number column; the schema
 * moves it into personal_number and this route stores it encrypted, with
 * org_number empty. It is never a match key, here as in the preview
 * (customerMatchRow): an individual is found by customer number, e-mail or a
 * confirmed name only, and never in a business that has an org number.
 */
export const POST = withRouteContext(
  'register_import.customers.execute',
  async (request, ctx) => {
    const startedAt = Date.now()
    const { user, supabase, companyId, log, requestId } = ctx

    const result = await validateBody(request, CustomerImportExecuteSchema, {
      log,
      operation: 'register_import.customers.execute',
    })
    if (!result.success) return result.response

    const { rows, update_duplicates } = result.data
    const opLog = log.child({ rowCount: rows.length, updateDuplicates: update_duplicates })

    if (rows.length === 0) {
      return errorResponseFromCode('REG_IMPORT_NO_ROWS', opLog, { requestId })
    }

    try {
      const beforeImport = await snapshotRowsForUndo(supabase, companyId, 'customers', update_duplicates)
      const existingRaw = await fetchAllRows(({ from, to }) =>
        supabase
          .from('customers')
          .select(
            'id, name, customer_number, org_number, email, phone, address_line1, address_line2, ' +
              'postal_code, city, country, vat_number, default_payment_terms, notes, ' +
              'customer_type, personal_number, services_supplied_abroad',
          )
          .eq('company_id', companyId)
          .range(from, to),
      )
      const existing = existingRaw as unknown as ExistingCustomer[]

      const matcher = createRegisterMatcher(existing)
      // A row without terms puts a new card on the company default: read once.
      const companyDefaultTerms = rows.some((row) => row.default_payment_terms === null)
        ? await resolveDefaultPaymentTerms(supabase, companyId, undefined)
        : null

      const created: Customer[] = []
      const updated: Customer[] = []
      let skipped = 0
      // The rows that did not go in, and the row the batch stops at once the
      // session no longer writes in this company (registerRowFailures).
      const rowFailures = registerRowFailures(supabase, user.id, companyId)
      const errors = rowFailures.errors

      for (const row of rows) {
        const match = matcher.resolve(customerMatchRow(row), row.confirmed_duplicate_of)

        if (match) {
          if (!update_duplicates) {
            skipped++
            continue
          }

          const typeAndCountry = customerTypeAndCountry(row, match)
          if ('refusal' in typeAndCountry) {
            errors.push({ row_index: row.row_index, name: row.name, reason: typeAndCountry.refusal })
            continue
          }
          // Merge mode: only overwrite fields where the file has a non-empty value.
          const merged: Record<string, unknown> = { ...typeAndCountry.write }
          const customerType = typeAndCountry.write.customer_type ?? match.customer_type
          // A file that makes a private customer abroad a business, or moves
          // it into the EU, clears Tjänster utomlands, as updateCustomer does.
          if (
            match.services_supplied_abroad === true
            && !canHoldServicesSuppliedAbroad(customerType, typeAndCountry.write.country ?? match.country)
          ) {
            merged.services_supplied_abroad = false
          }
          if (row.name) merged.name = row.name
          if (row.customer_number) merged.customer_number = row.customer_number
          if (customerType === 'individual') {
            // An individual has no org number, so whatever the matched row
            // carried there goes. A personnummer an earlier import stored
            // there is kept, encrypted in personal_number, unless the file
            // brings one or the row already holds one.
            if (match.org_number?.trim()) merged.org_number = null
            const personalNumber = row.personal_number
              ?? (!match.personal_number && orgNumberHoldsPersonalNumber('individual', match.org_number)
                ? normalizeReroutedPersonalNumber(match.org_number!)
                : null)
            if (personalNumber) merged.personal_number = encryptCustomerPersonalNumber(personalNumber)
          } else {
            // A business's org number may be a personnummer (an enskild
            // firma's): one the schema moved out because the file did not
            // type the row and it read as a private person goes back.
            const orgNumber = row.org_number || row.personal_number
            if (orgNumber) merged.org_number = orgNumber
          }
          if (row.email) merged.email = row.email
          if (row.phone) merged.phone = row.phone
          if (row.address_line1) merged.address_line1 = row.address_line1
          if (row.address_line2) merged.address_line2 = row.address_line2
          if (row.postal_code) merged.postal_code = row.postal_code
          if (row.city) merged.city = row.city
          if (row.vat_number) merged.vat_number = row.vat_number
          if (row.default_payment_terms !== null) merged.default_payment_terms = row.default_payment_terms
          if (row.notes) merged.notes = row.notes

          if (Object.keys(merged).length === 0) {
            skipped++
            continue
          }

          const { data, error } = await supabase
            .from('customers')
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
            updated.push(data as Customer)
            matcher.add(data as ExistingCustomer)
          }
          continue
        }

        // No match, create.
        const { data, error } = await supabase
          .from('customers')
          .insert({
            user_id: user.id,
            company_id: companyId,
            name: row.name,
            customer_type: row.customer_type,
            customer_number: row.customer_number || null,
            email: row.email,
            phone: row.phone,
            address_line1: row.address_line1,
            address_line2: row.address_line2,
            postal_code: row.postal_code,
            city: row.city,
            country: row.country || 'SE',
            org_number: row.org_number,
            // Stored as ciphertext (customers_personal_number_check).
            personal_number: encryptCustomerPersonalNumber(row.personal_number),
            vat_number: row.vat_number,
            default_payment_terms: invoiceTermsFor(row.default_payment_terms, companyDefaultTerms),
            notes: row.notes,
          })
          .select()
          .single()

        if (error) {
          // Treat unique-violation as a soft skip (race with concurrent import).
          if (error.code === '23505') {
            skipped++
            continue
          }
          if (await rowFailures.stopsAt(row, error)) break
          continue
        }
        if (data) {
          created.push(data as Customer)
          // Later rows in the same batch dedup against it too.
          matcher.add(data as ExistingCustomer)
        }
      }

      // Emit events for downstream listeners (non-blocking).
      // Masked like POST /api/customers: the row carries personal_number
      // ciphertext, which no listener needs.
      for (const c of created) {
        await eventBus.emit({
          type: 'customer.created',
          payload: { customer: maskCustomerRow(c), companyId: companyId!, userId: user.id },
        })
      }

      // A personnummer the merge moved out of a legacy individual's
      // org_number stays out of the undo record: register_import_runs would
      // hold it in plaintext and the undo would put it back in org_number.
      // The undo restores the row's other fields and leaves it encrypted.
      for (const c of updated) {
        const prev = beforeImport.get(c.id)
        if (
          prev?.customer_type === 'individual'
          && c.customer_type === 'individual'
          && orgNumberHoldsPersonalNumber('individual', prev.org_number as string | null)
        ) {
          beforeImport.set(c.id, { ...prev, org_number: c.org_number, personal_number: c.personal_number })
        }
      }

      // A merge that changed a field the VAT header is derived from moves the
      // header of that customer's open drafts, as the customer form does
      // (updateCustomer). Before the run is recorded: the undo reads a draft
      // written after the run as the customer used since the import. Within
      // DRAFT_SYNC_BEFORE_RECORD_MS, so the run is always recorded.
      const draftSync = await syncDraftVatHeadersForChangedCustomers(
        supabase,
        companyId,
        diffUpdatedRows(beforeImport, new Set(created.map((c) => c.id)), updated),
        { deadline: startedAt + DRAFT_SYNC_BEFORE_RECORD_MS },
      )

      const runId = await recordRegisterImportRun(supabase, { companyId, userId: user.id, kind: 'customers', created, updated, before: beforeImport }, opLog)

      if (draftSync.unsynced.length > 0) {
        const late = await syncDraftVatHeadersForChangedCustomers(
          supabase,
          companyId,
          draftSync.unsynced,
          { deadline: startedAt + DRAFT_SYNC_END_MS },
        )
        opLog.warn('draft VAT sync ran past the import run record', {
          registerImportRunId: runId,
          // Their customers' undo keeps them, as used since the import.
          draftsUpdatedAfterRecord: late.updated,
          // Their open drafts keep the header they had before the import.
          customersNotSynced: late.unsynced.map((change) => change.id),
        })
      }

      // What went in before the stop is recorded above: the run's record asks
      // for membership in the company, not for it being the active one. The
      // page gets the answer the route gives a write from a tab that shows
      // another company and stops; a new run on the right company matches
      // the rows that went in and creates nothing twice.
      if (rowFailures.stoppedAtRow !== null) {
        opLog.warn('customer import stopped: the session may no longer write in this company', {
          stoppedAtRow: rowFailures.stoppedAtRow,
          created: created.length,
          updated: updated.length,
          registerImportRunId: runId,
        })
        return errorResponseFromCode('ACTIVE_COMPANY_CHANGED', opLog, { requestId })
      }

      const response: CustomerImportExecuteResult = {
        success: errors.length === 0,
        created: created.length,
        updated: updated.length,
        skipped,
        failed: errors.length,
        errors,
      }

      opLog.info('customer import complete', response)

      return NextResponse.json({ data: response })
    } catch (err) {
      opLog.error('customer import execute failed', err as Error)
      return errorResponseFromCode('REG_IMPORT_EXECUTE_FAILED', opLog, {
        requestId,
        details: { reason: err instanceof Error ? getUserErrorMessage(err) : 'unknown' },
      })
    }
  },
  { requireWrite: true },
)
