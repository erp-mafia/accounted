import { NextResponse } from 'next/server'
import { withRouteContext } from '@/lib/api/with-route-context'
import { validateBody } from '@/lib/api/validate'
import { CreateEmployeeSchema, EmployeeImportExecuteSchema, OpeningBalancesFieldsSchema } from '@/lib/api/schemas'
import { errorResponseFromCode } from '@/lib/errors/get-structured-error'
import { getErrorEntry } from '@/lib/errors/structured-errors'
import { getErrorMessage as getUserErrorMessage } from '@/lib/errors/get-error-message'
import { makeNotice, type ImportNotice } from '@/lib/import/notices'
import { employeeIssueText } from '@/lib/import/employees/labels'
import { employeeNumberConflict, loadExistingEmployeeIndex } from '@/lib/import/employees/existing'
import { registerRowFailures } from '@/lib/import/shared/register-row-failures'
import {
  createEmployee,
  EMPLOYEE_UPDATE_COLUMNS,
  sealPersonnummer,
  updateEmployee,
  type EmployeeCommandResult,
} from '@/lib/salary/employee-commands'
import { employeeNumberKey } from '@/lib/salary/employee-number'
import { getOpeningBalances, setOpeningBalancesBulk, type OpeningBalancesInput } from '@/lib/salary/opening-balances'
import type { EmployeeImportExecuteResult } from '@/lib/import/employees/types'

export const maxDuration = 300

/** The sentence a refused create or update gives its row in the result. */
function refusalReason(result: Extract<EmployeeCommandResult<unknown>, { ok: false }>): string {
  const details = result.details as { message?: string } | undefined
  if (result.code === 'EMPLOYEE_NUMBER_TAKEN') return getErrorEntry(result.code)?.message_sv ?? 'Anställningsnumret används redan'
  if (details?.message) return details.message
  return getErrorEntry(result.code)?.message_sv ?? 'Den anställda kunde inte sparas'
}

/** Why setOpeningBalancesBulk refused one employee's saldon, as the result says it. */
function openingBalancesRefusal(written: { code: string; itemErrors?: { code: string }[] }): string {
  const code = written.itemErrors?.[0]?.code ?? written.code
  // The item codes setOpeningBalancesBulk gives one item (lib/salary/opening-balances.ts).
  if (code === 'OPENING_BALANCES_LOCKED') return 'en bokförd lönekörning har redan räknat med dem'
  if (code === 'EMPLOYEE_NOT_FOUND') return 'den anställda är inte aktiv'
  if (code === 'VALIDATION_ERROR') return 'brytdatumet ligger före anställningsdatumet'
  return getErrorEntry(code)?.message_sv ?? 'de kunde inte sparas'
}

/**
 * The ingående saldon to write: for a new employee the file's values over
 * the schema's zeros; for one who has saldon, the file's values over those,
 * so a pool the file says nothing about keeps what it had.
 */
async function openingBalancesItem(
  supabase: Parameters<typeof getOpeningBalances>[0],
  companyId: string,
  employeeId: string,
  fromFile: Record<string, unknown>,
  isNew: boolean,
): Promise<{ ok: true; item: OpeningBalancesInput } | { ok: false; reason: string }> {
  let base: Record<string, unknown> = {}
  if (!isNew) {
    const existing = await getOpeningBalances(supabase, { companyId, employeeId })
    if (!existing.ok) return { ok: false, reason: 'de befintliga ingående saldona kunde inte läsas' }
    if (existing.data) {
      const {
        employee_opening_balances_id: _id,
        locked: _locked,
        locked_by_run_id: _lockedBy,
        created_at: _created,
        updated_at: _updated,
        employee_id: _employee,
        ...fields
      } = existing.data
      base = fields
    }
  }
  const parsed = OpeningBalancesFieldsSchema.safeParse({ ...base, ...fromFile })
  if (!parsed.success) return { ok: false, reason: parsed.error.issues.map(employeeIssueText).join('. ') }
  return { ok: true, item: { employee_id: employeeId, ...parsed.data } }
}

/**
 * POST /api/import/employees/execute
 *
 * Writes the reviewed rows of an employee register file. Each row goes
 * through the commands every door uses (lib/salary/employee-commands.ts: the
 * personnummer check and seal, the EF-owner rule, bank checksums, jämkning,
 * a taken anställningsnummer), so a bad row fails alone with its reason. A
 * row whose personnummer the company already employs is skipped, or with
 * update_duplicates updated with only the fields the file states. Its
 * ingående saldon go through setOpeningBalancesBulk, which refuses them
 * once a booked run has used them.
 */
export const POST = withRouteContext(
  'register_import.employees.execute',
  async (request, ctx) => {
    const { user, supabase, companyId, log, requestId } = ctx

    const validation = await validateBody(request, EmployeeImportExecuteSchema, {
      log,
      operation: 'register_import.employees.execute',
    })
    if (!validation.success) return validation.response

    const { rows, update_duplicates } = validation.data
    // Never the rows: they carry personnummer.
    const opLog = log.child({ rowCount: rows.length, updateDuplicates: update_duplicates })

    try {
      const index = await loadExistingEmployeeIndex(supabase, companyId)
      const rowFailures = registerRowFailures(supabase, user.id, companyId)
      const errors = rowFailures.errors
      let created = 0
      let updated = 0
      let skipped = 0
      let openingBalancesSet = 0

      for (const row of rows) {
        const name = row.name || '(namnlös rad)'
        const fail = (reason: string) => errors.push({ row_index: row.row_index, name, reason })

        const parsed = CreateEmployeeSchema.safeParse(row.employee)
        if (!parsed.success) {
          fail(parsed.error.issues.map(employeeIssueText).join('. '))
          continue
        }
        const { personnummer, ...fields } = parsed.data
        const sealed = sealPersonnummer(personnummer)
        if (!sealed.ok) {
          fail(`Personnummer: ${sealed.message}`)
          continue
        }

        const match = index.byPersonnummer.get(personnummer) ?? null
        const conflict = employeeNumberConflict(index, fields.employee_number, match?.employee_id ?? null)
        if (conflict) {
          fail(conflict)
          continue
        }

        let employeeId: string
        if (match) {
          if (!update_duplicates) {
            skipped++
            continue
          }
          const stated = new Set(row.stated)
          const patch = Object.fromEntries(
            Object.entries(fields).filter(([key]) => stated.has(key) && EMPLOYEE_UPDATE_COLUMNS.has(key)),
          )
          if (Object.keys(patch).length === 0 && !row.opening_balances) {
            skipped++
            continue
          }
          if (Object.keys(patch).length > 0) {
            const result = await updateEmployee(supabase, {
              companyId,
              employeeId: match.employee_id,
              patch,
              userId: user.id,
              columns: 'id',
            })
            if (!result.ok) {
              if (result.code === 'INTERNAL_ERROR') {
                if (await rowFailures.stopsAt({ row_index: row.row_index, name }, result.cause)) break
              } else {
                fail(refusalReason(result))
              }
              continue
            }
          }
          employeeId = match.employee_id
          updated++
        } else {
          const result = await createEmployee(supabase, {
            companyId,
            userId: user.id,
            input: { ...fields, ...sealed.identity },
            columns: 'id',
          })
          if (!result.ok) {
            if (result.code === 'EMPLOYEE_DUPLICATE_PERSONNUMMER') {
              skipped++
            } else if (result.code === 'INTERNAL_ERROR') {
              if (await rowFailures.stopsAt({ row_index: row.row_index, name }, result.cause)) break
            } else {
              fail(refusalReason(result))
            }
            continue
          }
          employeeId = result.data.employee_id as string
          created++
          const ref = { employee_id: employeeId, existing_name: name }
          index.byPersonnummer.set(personnummer, ref)
          if (fields.employee_number) index.byNumber.set(employeeNumberKey(fields.employee_number), ref)
        }

        if (row.opening_balances) {
          const item = await openingBalancesItem(supabase, companyId, employeeId, row.opening_balances, !match)
          const written = item.ok
            ? await setOpeningBalancesBulk(supabase, { companyId, userId: user.id, items: [item.item] })
            : null
          if (written?.ok) {
            openingBalancesSet++
          } else {
            const why = !item.ok ? item.reason : openingBalancesRefusal(written as { code: string; itemErrors?: { code: string }[] })
            fail(`${match ? 'Uppdaterad' : 'Skapad'}, men de ingående saldona sparades inte: ${why}`)
          }
        }
      }

      if (rowFailures.stoppedAtRow !== null) {
        opLog.warn('employee import stopped: the session may no longer write in this company', {
          stoppedAtRow: rowFailures.stoppedAtRow,
          created,
          updated,
        })
        return errorResponseFromCode('ACTIVE_COMPANY_CHANGED', opLog, { requestId })
      }

      const warnings: string[] = []
      const notices: ImportNotice[] = []
      if (openingBalancesSet > 0) {
        warnings.push(`Ingående saldon sparades för ${openingBalancesSet} anställda.`)
        notices.push(makeNotice('employees_opening_balances_set', 'info', { count: openingBalancesSet }))
      }

      const response: EmployeeImportExecuteResult = {
        success: errors.length === 0,
        created,
        updated,
        skipped,
        failed: errors.length,
        errors,
        opening_balances_set: openingBalancesSet,
        warnings,
        notices,
      }
      opLog.info('employee import complete', { created, updated, skipped, failed: errors.length, openingBalancesSet })
      return NextResponse.json({ data: response })
    } catch (err) {
      opLog.error('employee import execute failed', err as Error)
      return errorResponseFromCode('REG_IMPORT_EXECUTE_FAILED', opLog, {
        requestId,
        details: { reason: err instanceof Error ? getUserErrorMessage(err) : 'unknown' },
      })
    }
  },
  { requireWrite: true },
)
