/**
 * Banklista: the list of payments a salary payment file carries (payee,
 * masked account, amount, the reference that ties it to its record in the
 * file) with the total, for checking the file before it is uploaded to the
 * bank.
 *
 * There is no second computation: the list is the `payees` / `totalAmount`
 * of buildSalaryPaymentFile() itself, run as a dry run (every precondition
 * checked, the real generator run, nothing archived or stamped). A run the
 * builder refuses has no list either, with the same reason.
 */

import type { SupabaseClient } from '@supabase/supabase-js'
import { z } from 'zod'
import type { NextResponse } from 'next/server'
import { todayIsoStockholm } from '@/lib/dates/iso'
import { errorResponse, errorResponseFromCode } from '@/lib/errors/get-structured-error'
import { createLogger, type Logger } from '@/lib/logger'
import {
  buildSalaryPaymentFile,
  SALARY_PAYMENT_FILE_FORMATS,
  salaryPaymentFileRefusal,
  type SalaryPaymentFileError,
  type SalaryPaymentFileFormat,
  type SalaryPaymentFileOk,
  type SalaryPaymentFilePayee,
} from './build-payment-file'
import { anyEndedUnpaid, salariesThatLeftAccount } from './pay-via-bank'

const log = createLogger('salary-bank-list')

/** Query of the bank-list routes: the file format to list (default: the company's preferred format). */
export const SalaryBankListQuery = z.object({ format: z.enum(SALARY_PAYMENT_FILE_FORMATS).optional() })

export interface SalaryBankListPayee extends SalaryPaymentFilePayee {
  /** The day the salary seems to have left the bank another way (payeesThatLeft). */
  leftAccountOn: string | null
}

export type SalaryBankList = Pick<
  SalaryPaymentFileOk,
  | 'format'
  | 'filename'
  | 'paymentDate'
  | 'periodLabel'
  | 'employeeCount'
  | 'totalAmount'
  | 'payer'
  | 'warnings'
  | 'correction'
> & { payees: SalaryBankListPayee[] }

export type SalaryBankListResult = { ok: true; list: SalaryBankList } | SalaryPaymentFileError

/**
 * The day each payee's exact amount left one of the company's accounts around
 * payday, or around today once payday has passed, by employee, on a run with a
 * bank payment that ended unpaid. The file pays everyone on the run, also those
 * who were paid by hand when the bank refused a colleague's payment and closed
 * theirs with it. Not asked of any other run: the rows of one that its file has
 * paid are the file's own.
 */
async function payeesThatLeft(
  supabase: SupabaseClient,
  { companyId, runId }: { companyId: string; runId: string },
  { payees, paymentDate }: Pick<SalaryPaymentFileOk, 'payees' | 'paymentDate'>,
): Promise<ReadonlyMap<string, string>> {
  const ctx = { supabase, companyId, log }
  const today = todayIsoStockholm()
  // Unread, they are asked about: once too often rather than never.
  const endedUnpaid = await anyEndedUnpaid(ctx, runId, payees.map((payee) => payee.employeeId)).catch(() => true)
  if (!endedUnpaid) return new Map()
  return salariesThatLeftAccount(
    ctx,
    runId,
    // Whichever account: a pay one bank refused is often made from another.
    { cash_account_id: null, requested_execution_date: paymentDate < today ? today : paymentDate },
    payees.map(({ employeeId, amount }) => ({ employee_id: employeeId, amount })),
  )
}

export async function buildSalaryBankList(
  supabase: SupabaseClient,
  input: { companyId: string; runId: string; userId: string; format?: SalaryPaymentFileFormat },
): Promise<SalaryBankListResult> {
  const result = await buildSalaryPaymentFile(supabase, { ...input, dryRun: true })
  if (!result.ok) return result
  const { format, filename, paymentDate, periodLabel, employeeCount, totalAmount, payer, warnings, correction } = result
  const left = await payeesThatLeft(supabase, input, result)
  const payees = result.payees.map((payee) => ({ ...payee, leftAccountOn: left.get(payee.employeeId) ?? null }))
  return {
    ok: true,
    list: { format, filename, paymentDate, periodLabel, employeeCount, totalAmount, payees, payer, warnings, correction },
  }
}

/** Download name of the bank-list PDF, beside the payment file it describes. */
export function salaryBankListFileName(list: Pick<SalaryBankList, 'periodLabel' | 'format'>): string {
  return `banklista_lon_${list.periodLabel}_${list.format}.pdf`
}

/**
 * The structured error for a refused bank list. The catalogue codes are the
 * ones the v1 payment-file endpoint answers (salaryPaymentFileRefusal); where
 * the builder wrote a sentence naming the affected employees, the paying
 * account or the missing Swedbank ids, that sentence is the message, since it
 * says what to fix.
 */
export function salaryBankListErrorResponse(
  result: SalaryPaymentFileError,
  log: Logger,
  requestId: string,
): NextResponse {
  const refusal = salaryPaymentFileRefusal(result)
  if (!refusal) return errorResponse(result.cause, log, { requestId })
  const named =
    (result.code === 'EMPLOYEE_BANK_INVALID' ||
      result.code === 'GENERATOR_FAILED' ||
      result.code === 'SWEDBANK_IDS_MISSING' ||
      result.code === 'NORDEA_SIGNER_ID_MISSING' ||
      result.code === 'NORDEA_AGREEMENT_ID_MISSING' ||
      result.code === 'IBAN_MISSING' ||
      result.code === 'BIC_MISSING') &&
    typeof result.details.message === 'string' &&
    result.details.message
      ? result.details.message
      : undefined
  // The paying account's refusal says it in English too (paying-account.ts).
  const namedEn = named && typeof result.details.message_en === 'string' ? result.details.message_en : undefined
  return errorResponseFromCode(refusal.code, log, {
    requestId,
    ...(refusal.reason !== undefined ? { reason: refusal.reason } : {}),
    ...(refusal.details ? { details: refusal.details } : {}),
    ...(named ? { messageSv: named } : {}),
    ...(namedEn ? { messageEn: namedEn } : {}),
  })
}
