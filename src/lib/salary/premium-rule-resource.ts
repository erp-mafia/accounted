/**
 * A shift premium rule (OB-tillägg, övertid) as the API and the MCP tools
 * show it: the qualified id, no tenant or actor columns. Shared by the v1
 * routes (app/api/v1/companies/[companyId]/salary/premium-rules) and the
 * operations (lib/operations/salary-premium-rules.ts), so both doors answer
 * one shape.
 */
import { z } from 'zod'
import { ShiftPremiumAmountFormSchema, ShiftPremiumItemTypeSchema } from '@/lib/api/schemas'
import type { ShiftPremiumRule } from '@/types'

export const PremiumRule = z.object({
  premium_rule_id: z.string().uuid(),
  name: z.string(),
  applies_to_all_employees: z.boolean(),
  applies_to_employee_ids: z.array(z.string().uuid()),
  /** ISO weekdays, 1 = Monday to 7 = Sunday. */
  day_of_week: z.array(z.number().int()),
  /** 'HH:MM'. end_time <= start_time means the window wraps past midnight. */
  start_time: z.string(),
  end_time: z.string(),
  amount_form: ShiftPremiumAmountFormSchema,
  /** percent_of_hourly only. */
  premium_percent: z.number().nullable(),
  /** monthly_divisor only: månadslön / monthly_divisor per hour. */
  monthly_divisor: z.number().nullable(),
  /** sek_per_hour only: kronor per hour. */
  sek_per_hour: z.number().nullable(),
  /** percent_of_hourly only, optional: the agreement's månadslön to timlön divisor. */
  hourly_divisor: z.number().nullable(),
  /** First date (inclusive). Null only on rules created before validity existed. */
  valid_from: z.string().nullable(),
  /** Last date (inclusive). Null = open-ended. */
  valid_to: z.string().nullable(),
  item_type: ShiftPremiumItemTypeSchema,
  priority: z.number().int(),
  is_active: z.boolean(),
  created_at: z.string(),
  updated_at: z.string(),
})

/** Public shape: qualified id, no tenant or actor columns. */
export function toV1Rule(rule: ShiftPremiumRule): z.infer<typeof PremiumRule> {
  return {
    premium_rule_id: rule.id,
    name: rule.name,
    applies_to_all_employees: rule.applies_to_all_employees,
    applies_to_employee_ids: rule.applies_to_employee_ids,
    day_of_week: rule.day_of_week,
    start_time: rule.start_time,
    end_time: rule.end_time,
    amount_form: rule.amount_form,
    premium_percent: rule.premium_percent,
    monthly_divisor: rule.monthly_divisor,
    sek_per_hour: rule.sek_per_hour,
    hourly_divisor: rule.hourly_divisor,
    valid_from: rule.valid_from,
    valid_to: rule.valid_to,
    item_type: rule.item_type,
    priority: rule.priority,
    is_active: rule.is_active,
    created_at: rule.created_at,
    updated_at: rule.updated_at,
  }
}

export const EXAMPLE_RULE = {
  premium_rule_id: 'c3f2…',
  name: 'OB kväll',
  applies_to_all_employees: true,
  applies_to_employee_ids: [],
  day_of_week: [1, 2, 3, 4, 5],
  start_time: '18:00',
  end_time: '06:00',
  amount_form: 'monthly_divisor',
  premium_percent: null,
  monthly_divisor: 480,
  sek_per_hour: null,
  hourly_divisor: null,
  valid_from: '2025-04-01',
  valid_to: null,
  item_type: 'ob_weekday_evening',
  priority: 0,
  is_active: true,
  created_at: '2026-10-27T08:00:00Z',
  updated_at: '2026-10-27T08:00:00Z',
}
