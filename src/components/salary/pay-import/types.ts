import type { PayImportResult } from '@/lib/salary/pay-import/import'
import type { CodeDecision, EmployeeDecision, PayImportPlan } from '@/lib/salary/pay-import/plan'

/** POST /api/salary/pay-import/preview's answer. */
export interface PayImportPreviewData {
  file: { format: 'paxml' | 'csv'; version: string | null; program: string | null; transactions: number }
  filename: string | null
  plan: PayImportPlan
  /** Per employee id: what the pay inputs come to, on pay types that exist. */
  amounts: Record<string, number>
  /** A register's refusal of the plan (a salary run's lock), in its own sentence. */
  refusal: { code: string; message: string | null } | null
}

export interface PayImportDecisionsState {
  codes: Record<string, CodeDecision>
  employees: Record<string, EmployeeDecision>
}

export type { PayImportResult, PayImportPlan }

/** A row of GET /api/salary/pay-inputs. */
export interface PayInputListRow {
  salary_pay_input_id: string
  employee_id: string
  pay_type_id: string
  pay_type_code: string | null
  date: string
  quantity: number | null
  unit_price: number | null
  amount: number | null
  description: string | null
  source: string
}
