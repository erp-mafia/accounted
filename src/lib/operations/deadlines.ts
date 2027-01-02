/**
 * Deadlines for agents (crm#1848): listing the company's deadlines and
 * ticking one off, or putting it back, by its id. Before this an agent could
 * only close a moms or AGI deadline, by recording the filing
 * (vat-filings.mark, agi-filings.mark); every other deadline was a tick in
 * the dashboard only, and no read listed them.
 *
 * Thin wrappers over lib/deadlines/completion.ts. The dashboard route
 * (POST /api/deadlines/:id/complete) ticks through completeDeadline below
 * too, so the rule is the same on every door. No verifikat or period is
 * touched and nothing is sent anywhere, but a ticked moms deadline is the
 * period's filing record (lib/vat/filing-record-store.ts).
 *
 * Both doors: the MCP tools (the tick stages for approval) and v1
 * (GET /deadlines, POST /deadlines/{id}/complete). Removing a deadline
 * (lib/deadlines/removal.ts, the service DELETE /api/deadlines/:id runs too)
 * and adding one by hand (lib/deadlines/creation.ts, the service Ny deadline's
 * POST /api/deadlines runs too) are MCP tools that stage for approval.
 * Editing a deadline is still the dashboard only (session-route-parity.ts).
 */
import { z } from 'zod'
import { saneIsoDateSchema } from '@/lib/invariants/zod'
import {
  DEADLINE_LIST_DEFAULT_LIMIT,
  DEADLINE_LIST_MAX_LIMIT,
  listDeadlines,
  setDeadlineCompletion,
  summarizeDeadline,
  type DeadlineCompletion,
} from '@/lib/deadlines/completion'
import { removeDeadline } from '@/lib/deadlines/removal'
import { createDeadline } from '@/lib/deadlines/creation'
import { vatDeadlineTickProblem } from '@/lib/vat/filing-record-store'
import { DeadlinePrioritySchema, DeadlineTypeSchema } from '@/lib/api/schemas'
import { defineOperation, type OperationContext, type OperationOutcome } from './types'
import { stagedTitle } from '@/lib/pending-operations/staged-title'
import { loadFyllnadsinbetalningEstimate, type FyllnadsinbetalningEstimate } from '@/lib/tax/fyllnadsinbetalning-estimate'
import { todayIsoStockholm } from '@/lib/dates/iso'

const META = { request_id: 'req_…', api_version: '2026-05-12' }

const DeadlineSchema = z.object({
  deadline_id: z.string().uuid(),
  title: z.string(),
  due_date: z.string().describe('YYYY-MM-DD.'),
  due_time: z.string().nullable(),
  deadline_type: z.string().describe('tax, report, invoicing, delivery or other.'),
  tax_deadline_type: z.string().nullable().describe('The filing a system tax deadline stands for, e.g. moms_quarterly.'),
  tax_period: z.string().nullable().describe('YYYY-MM, YYYY-QN or YYYY for a tax deadline.'),
  priority: z.string(),
  source: z.string().describe('system: generated from the tax settings; user: added by hand.'),
  is_completed: z.boolean(),
  completed_at: z.string().nullable(),
  overdue: z.boolean().describe('Open and past its due date. A completed deadline is never overdue.'),
  days_until_due: z.number().int().describe('Swedish calendar days to the due date; negative once it has passed.'),
  notes: z.string().nullable(),
})

const EXAMPLE_DEADLINE = {
  deadline_id: '11111111-1111-4111-8111-111111111111',
  title: 'Årsredovisning till Bolagsverket',
  due_date: '2026-07-31',
  due_time: null,
  deadline_type: 'report',
  tax_deadline_type: null,
  tax_period: null,
  priority: 'important',
  source: 'user',
  is_completed: false,
  completed_at: null,
  overdue: false,
  days_until_due: 12,
  notes: null,
}

export const deadlinesList = defineOperation({
  id: 'deadlines.list',
  kind: 'read',
  scope: 'reports:read',
  risk: 'low',
  reversible: false,
  docs: {
    summary: "List the company's deadlines, the open ones by default.",
    description:
      'The deadlines under Deadlines in the app, earliest due date first: tax and filing deadlines generated from the tax settings and the ones added by hand. status open (the default) is what is left to do; completed and all include what is ticked off. A deadline the company removed from its list is never returned. overdue is computed from the due date and only for an open deadline.',
    useWhen: 'Seeing what is due, or finding the deadline_id to tick off after the work is done.',
    doNotUseFor:
      'Which moms periods are on record as filed (GET /reports/vat-declaration/filings, gnubok_list_vat_filings) or what Skatteverket has on file (GET /skatteverket/vat-declarations, gnubok_vat_declaration_status).',
    pitfalls: [
      'has_more true means more deadlines match than limit returned: narrow with due_from and due_to.',
      'A completed deadline says the company ticked it off or a filing was recorded, not that Skatteverket received anything.',
    ],
    example: { response: { data: { deadlines: [EXAMPLE_DEADLINE], has_more: false }, meta: META } },
  },
  input: z
    .object({
      status: z.enum(['open', 'completed', 'all']).default('open').describe('open: not ticked off (default).'),
      due_from: saneIsoDateSchema.optional().describe('Earliest due date, YYYY-MM-DD.'),
      due_to: saneIsoDateSchema.optional().describe('Latest due date, YYYY-MM-DD.'),
      // Coerced: over v1 the limit arrives in the query string.
      limit: z.coerce.number().int().min(1).max(DEADLINE_LIST_MAX_LIMIT).default(DEADLINE_LIST_DEFAULT_LIMIT),
    })
    .strict(),
  output: z.object({ deadlines: z.array(DeadlineSchema), has_more: z.boolean() }),
  http: { method: 'GET', path: '/api/v1/companies/:companyId/deadlines' },
  mcp: {
    name: 'gnubok_list_deadlines',
    title: 'List Deadlines',
    description:
      "List the company's deadlines by due date: open ones by default, or completed/all. Each has a deadline_id, due_date and overdue. Use to see what is due or to find the deadline to tick off (gnubok_complete_deadline) or remove (gnubok_delete_deadline).",
    keywords: ['deadline', 'deadlines', 'viktiga datum', 'påminnelse', 'förfaller', 'försenad', 'skattekalender'],
  },
  run: (ctx, input) => listDeadlines(ctx, input),
})

/**
 * Ticks a deadline off or puts it back: the one way every door does it.
 * A ticked moms deadline is the period's filing record, filed the day of
 * the tick (or the day the caller says, doneOn), so the tick holds the VAT
 * block's date rule (vatDeadlineTickProblem): a declaration is filed after
 * its period ends.
 * The deadlines block cannot ask it itself (vat depends on deadlines).
 */
export function completeDeadline(
  ctx: Pick<OperationContext, 'supabase' | 'companyId'>,
  input: { deadlineId: string; isCompleted?: boolean; doneOn?: string; replace?: boolean },
  options: { dryRun: boolean; protectConfirmed?: boolean },
): Promise<OperationOutcome<DeadlineCompletion>> {
  return setDeadlineCompletion(ctx, input, {
    ...options,
    tickRule: (deadline) => vatDeadlineTickProblem(ctx.supabase, ctx.companyId, deadline, { filedOn: input.doneOn }),
  })
}

export const deadlinesComplete = defineOperation({
  id: 'deadlines.complete',
  kind: 'write',
  scope: 'bookkeeping:write',
  risk: 'low',
  // The same call with the other is_completed puts it back.
  reversible: true,
  docs: {
    summary: 'Tick a deadline off, or put it back on the list.',
    description:
      'Sets one deadline completed (is_completed true) or open again (false), as the checkbox under Deadlines in the app does. Only the tick changes: no verifikat or period is touched and nothing is sent to Skatteverket. A ticked moms deadline is the filing record of its period, filed the day of the tick, so it can be ticked off only once its period has ended. Asking for the state the deadline already has changes nothing (changed false). Dry-runnable.',
    useWhen: 'The work a deadline stands for is done (or was ticked off by mistake) and it should leave (or return to) the open list.',
    doNotUseFor:
      'A moms or AGI filing made outside Accounted: record the filing instead (moms: POST /reports/vat-declaration/filings or gnubok_mark_vat_period_filed; AGI: gnubok_mark_agi_period_filed), which completes the deadline with the filing date. A deadline for an obligation the company does not have: remove it (gnubok_delete_deadline).',
    pitfalls: [
      'DEADLINE_NOT_FOUND for an id that is not one of the company\'s listed deadlines (GET /deadlines, gnubok_list_deadlines), including one the company removed.',
      'DEADLINE_CONFIRMED_BY_SKATTEVERKET when is_completed false targets a deadline whose filing Skatteverket confirmed through the connection.',
      'VAT_FILING_PERIOD_NOT_ENDED when is_completed true targets a moms deadline whose period has not ended yet.',
    ],
    example: {
      request: { deadline_id: EXAMPLE_DEADLINE.deadline_id, is_completed: true },
      response: {
        data: {
          deadline: { ...EXAMPLE_DEADLINE, is_completed: true, completed_at: '2026-07-19T08:30:00.000Z' },
          changed: true,
        },
        meta: META,
      },
    },
  },
  input: z
    .object({
      deadline_id: z.string().uuid().describe('From the deadline list (GET /deadlines, gnubok_list_deadlines).'),
      is_completed: z.boolean().describe('true ticks the deadline off; false puts it back on the open list.'),
    })
    .strict(),
  output: z.object({
    deadline: DeadlineSchema,
    changed: z.boolean().describe('False when the deadline already had the requested state.'),
  }),
  errorCodes: ['DEADLINE_NOT_FOUND', 'DEADLINE_CONFIRMED_BY_SKATTEVERKET', 'VAT_FILING_PERIOD_NOT_ENDED'],
  http: {
    method: 'POST',
    path: '/api/v1/companies/:companyId/deadlines/:id/complete',
    pathParams: { id: 'deadline_id' },
  },
  mcp: {
    name: 'gnubok_complete_deadline',
    title: 'Complete Deadline',
    description:
      'Stage ticking a deadline off (is_completed true) or putting it back (false), by deadline_id from gnubok_list_deadlines. Changes only the tick; books and files nothing. For a moms or AGI filing use gnubok_mark_vat_period_filed / gnubok_mark_agi_period_filed.',
    keywords: ['deadline', 'bocka av', 'klarmarkera', 'markera klar', 'påminnelse', 'ångra klar', 'viktiga datum'],
    hints: { idempotent: true },
    stage: {
      pendingType: 'complete_deadline',
      title: (input, preview) => {
        const name = typeof preview?.title === 'string' ? `: ${preview.title}` : ''
        return input.is_completed === false ? stagedTitle('reopen_deadline')`Sätt tillbaka deadline${name}` : stagedTitle('complete_deadline')`Klarmarkera deadline${name}`
      },
    },
  },
  run: async (ctx, { deadline_id, is_completed }, { dryRun }) => {
    const outcome = await completeDeadline(
      ctx,
      { deadlineId: deadline_id, isCompleted: is_completed },
      { dryRun, protectConfirmed: true },
    )
    if (!outcome.ok || outcome.dryRun) return outcome
    return { ok: true, data: { deadline: summarizeDeadline(outcome.data.deadline), changed: outcome.data.changed } }
  },
})

export const deadlinesDelete = defineOperation({
  id: 'deadlines.delete',
  kind: 'write',
  scope: 'bookkeeping:write',
  risk: 'low',
  // No door puts a removed deadline back: one added by hand is deleted, a
  // generated one stays dismissed.
  reversible: false,
  docs: {
    summary: "Remove a deadline from the company's list.",
    description:
      "Removes one deadline, as Ta bort under Deadlines in the app does. A deadline added by hand is deleted. A deadline generated from the tax settings is dismissed: hidden everywhere and never generated again for its period, which a plain delete would not achieve (the nightly repair recreates a missing one). Open or ticked off alike. No verifikat, period or filing is touched and nothing is sent to Skatteverket. Dry-runnable: the preview says which of the two happens.",
    useWhen:
      "A deadline stands for an obligation the company does not have, e.g. a preliminary-tax payment for a month before Skatteverket's first debitering, or a deadline added by mistake.",
    doNotUseFor:
      'Work that is done: tick it off (gnubok_complete_deadline). A kind of deadline that no longer applies: change the tax profile (gnubok_update_company_tax_profile, e.g. preliminary_tax_first_due_date), which regenerates the list.',
    pitfalls: [
      "DEADLINE_NOT_FOUND for an id that is not one of the company's listed deadlines (gnubok_list_deadlines), including one already removed.",
      'A removed generated deadline does not come back when the tax settings change, and nothing here undoes the removal.',
    ],
    example: {
      request: { deadline_id: EXAMPLE_DEADLINE.deadline_id },
      response: {
        data: {
          deadline_id: EXAMPLE_DEADLINE.deadline_id,
          title: 'Betala preliminärskatt december 2026',
          source: 'system',
          effect: 'dismissed',
        },
        meta: META,
      },
    },
  },
  input: z
    .object({
      deadline_id: z.string().uuid().describe('From the deadline list (gnubok_list_deadlines).'),
    })
    .strict(),
  output: z.object({
    deadline_id: z.string().uuid(),
    title: z.string(),
    source: z.enum(['system', 'user']).describe('system: generated from the tax settings; user: added by hand.'),
    effect: z
      .enum(['deleted', 'dismissed'])
      .describe('deleted: a deadline added by hand is gone. dismissed: a generated one is hidden for good.'),
  }),
  errorCodes: ['DEADLINE_NOT_FOUND'],
  mcp: {
    name: 'gnubok_delete_deadline',
    title: 'Delete Deadline',
    description:
      'Stage removing a deadline, by deadline_id from gnubok_list_deadlines: one added by hand is deleted, a generated one is dismissed for good. For work that is done use gnubok_complete_deadline. Books and files nothing.',
    keywords: ['deadline', 'ta bort deadline', 'radera deadline', 'påminnelse', 'preliminärskatt', 'viktiga datum'],
    stage: {
      pendingType: 'delete_deadline',
      title: (_input, preview) => {
        const name = typeof preview?.title === 'string' ? `: ${preview.title}` : ''
        return stagedTitle('delete_deadline')`Ta bort deadline${name}`
      },
    },
  },
  run: (ctx, { deadline_id }, { dryRun }) => removeDeadline(ctx, deadline_id, { dryRun }),
})

export const deadlinesCreate = defineOperation({
  id: 'deadlines.create',
  kind: 'write',
  scope: 'bookkeeping:write',
  risk: 'low',
  // Removing it (deadlines.delete) deletes a deadline added by hand.
  reversible: true,
  docs: {
    summary: "Add a deadline of the company's own to its list.",
    description:
      'Adds a deadline by hand, as Ny deadline under Deadlines in the app does: a reminder with a title and a due date, listed with the generated tax deadlines and ticked off the same way. deadline_type defaults to other and priority to normal. No verifikat, period or filing is touched and nothing is sent anywhere. Dry-runnable: the preview is the deadline as it would be added.',
    useWhen:
      'A date the company must keep is missing from its list, e.g. a notice period in an agreement, a filing the tax settings do not generate, or a date an authority gave in a letter.',
    doNotUseFor:
      'A tax or filing deadline the tax settings generate (moms, AGI, preliminary tax): change the tax profile (gnubok_update_company_tax_profile), which regenerates the list. Ticking a deadline off (gnubok_complete_deadline).',
    pitfalls: [
      'Nothing stops a second deadline with the same title and date: list first (gnubok_list_deadlines) and add only what is missing.',
      'A deadline added here is removed with gnubok_delete_deadline, which deletes it.',
    ],
    example: {
      request: { title: 'Säg upp lokalhyresavtalet', due_date: '2026-12-31', notes: 'Nio månaders uppsägningstid.' },
      response: {
        data: {
          ...EXAMPLE_DEADLINE,
          title: 'Säg upp lokalhyresavtalet',
          due_date: '2026-12-31',
          deadline_type: 'other',
          priority: 'normal',
          notes: 'Nio månaders uppsägningstid.',
        },
        meta: META,
      },
    },
  },
  input: z
    .object({
      title: z.string().trim().min(1).describe('What is due, as the list shows it.'),
      due_date: saneIsoDateSchema.describe('YYYY-MM-DD.'),
      deadline_type: DeadlineTypeSchema.optional().describe('tax, report, invoicing, delivery or other (default).'),
      priority: DeadlinePrioritySchema.optional().describe('critical, important or normal (default).'),
      notes: z.string().trim().optional().describe('Free text shown with the deadline.'),
    })
    .strict(),
  output: DeadlineSchema,
  mcp: {
    name: 'gnubok_create_deadline',
    title: 'Create Deadline',
    description:
      "Stage adding a deadline of the company's own (title, due_date), as Ny deadline in the app. A reminder only: books and files nothing. Check gnubok_list_deadlines first; tax deadlines come from the tax settings.",
    keywords: ['deadline', 'ny deadline', 'lägg till deadline', 'påminnelse', 'frist', 'viktiga datum', 'uppsägningstid'],
    stage: {
      pendingType: 'create_deadline',
      title: (input) => stagedTitle('create_deadline')`Ny deadline: ${String(input.title ?? '')}`,
    },
  },
  run: async (ctx, input, { dryRun }) => {
    const outcome = await createDeadline(ctx, input, { dryRun })
    if (!outcome.ok || outcome.dryRun) return outcome
    return { ok: true, data: summarizeDeadline(outcome.data) }
  },
})

const FyllnadsinbetalningEstimateSchema = z.object({
  fiscal_year: z
    .object({ fiscal_period_id: z.string(), name: z.string(), start: z.string(), end: z.string() })
    .describe('The räkenskapsår the estimate is for: one that has ended.'),
  preliminary: z.boolean().describe('True until the räkenskapsår is closed: the books as they stand.'),
  bolagsskatt: z.number().describe('Bolagsskatt on the överskott in INK2 1.1, less the skattereduktion för gåva the company has entered (1.16), whole kronor.'),
  sarskild_loneskatt: z
    .number()
    .nullable()
    .describe('Särskild löneskatt on the underlag in INK2 1.4, whole kronor; null when 1.5 holds a negative underlag, which is left out.'),
  estimated_tax: z.number().describe('bolagsskatt plus the särskild löneskatt computed.'),
  debited_f_skatt: z
    .object({ amount: z.number(), source: z.enum(['skattekonto', 'stated']) })
    .nullable()
    .describe("The year's debiterad F-skatt: from the synced skattekonto, else the monthly amount the company states; null when neither tells."),
  remaining: z
    .number()
    .nullable()
    .describe('estimated_tax less the debited F-skatt: negative when more was debited; null without a debited figure.'),
  over_30000: z
    .object({ amount: z.number(), due_date: z.string() })
    .describe('Pay in by due_date (the 12th of the second month after the year, on a banking day): the part of remaining over 30 000 kr.'),
  up_to_30000: z
    .object({ amount: z.number(), due_date: z.string() })
    .describe('Pay in by due_date (the 3rd of the fifth month): the rest, at most 30 000 kr.'),
})

/** The estimate on the wire: the dashboard's figures, renamed, nothing computed again. */
function fyllnadsinbetalningWire(estimate: FyllnadsinbetalningEstimate): z.infer<typeof FyllnadsinbetalningEstimateSchema> {
  return {
    fiscal_year: {
      fiscal_period_id: estimate.fiscalYear.id,
      name: estimate.fiscalYear.name,
      start: estimate.fiscalYear.start,
      end: estimate.fiscalYear.end,
    },
    preliminary: estimate.preliminary,
    bolagsskatt: estimate.bolagsskatt,
    sarskild_loneskatt: estimate.sarskildLoneskatt,
    estimated_tax: estimate.estimatedTax,
    debited_f_skatt: estimate.debited,
    remaining: estimate.remaining,
    over_30000: { amount: estimate.over30k.amount, due_date: estimate.over30k.dueDate },
    up_to_30000: { amount: estimate.rest.amount, due_date: estimate.rest.dueDate },
  }
}

/**
 * The fyllnadsinbetalning estimate the deadlines page shows (GitHub #3652),
 * for agents and the API: the same loader (lib/tax/fyllnadsinbetalning-
 * estimate.ts), so every door names the same figures. Read only: a
 * fyllnadsinbetalning is an ordinary payment to the skattekonto, and nothing
 * is booked or filed.
 */
export const deadlinesFyllnadsinbetalningEstimate = defineOperation({
  id: 'deadlines.fyllnadsinbetalning-estimate',
  kind: 'read',
  scope: 'reports:read',
  risk: 'low',
  reversible: false,
  docs: {
    summary: "Estimate the fyllnadsinbetalning for a räkenskapsår that has ended: the year's tax from the books against the debiterad F-skatt.",
    description:
      "For an aktiebolag or ekonomisk förening: bolagsskatt on the INK2 överskott, less the skattereduktion för gåva the company has entered, plus särskild löneskatt on its underlag, less the year's debiterad F-skatt, and what to pay in so no kostnadsränta runs: the part over 30 000 kr by the 12th of the second month after the year, the rest by the 3rd of the fifth (SFL 65 kap. 4 § andra stycket). Without fiscal_period_id, the latest räkenskapsår that has ended whose later day is still ahead. estimate is null for a form that files no INK2, and when there is no such year. The figures the deadlines page shows.",
    useWhen: 'Asked whether, how much and by when to pay in extra to the skattekonto after a year has ended, to avoid kostnadsränta on the kvarskatt.',
    doNotUseFor:
      'A running year: no projection of the rest of a year is made (409). The tax itself as declared (the INK2), or what Skatteverket has decided (the skattekonto).',
    pitfalls: [
      'preliminary true: the books as they stand before the year is closed; the figures move with every booking.',
      'remaining negative: more F-skatt was debited than the estimated tax; nothing to pay in.',
      'debited_f_skatt null: neither the skattekonto nor the settings say what was debited, so remaining is null.',
    ],
    example: {
      response: {
        data: {
          estimate: {
            fiscal_year: { fiscal_period_id: '22222222-2222-4222-8222-222222222222', name: 'Räkenskapsår 2026', start: '2026-01-01', end: '2026-12-31' },
            preliminary: true,
            bolagsskatt: 103000,
            sarskild_loneskatt: 0,
            estimated_tax: 103000,
            debited_f_skatt: { amount: 60000, source: 'stated' },
            remaining: 43000,
            over_30000: { amount: 13000, due_date: '2027-02-12' },
            up_to_30000: { amount: 30000, due_date: '2027-05-03' },
          },
        },
        meta: META,
      },
    },
  },
  input: z
    .object({
      fiscal_period_id: z
        .string()
        .uuid()
        .optional()
        .describe('The räkenskapsår, one that has ended. Left out: the latest ended one whose later day is still ahead.'),
    })
    .strict(),
  output: z.object({
    estimate: FyllnadsinbetalningEstimateSchema.nullable().describe(
      'Null for a form that files no INK2, and when no räkenskapsår has ended whose later day is still ahead.',
    ),
  }),
  errorCodes: ['PERIOD_NOT_FOUND', 'FYLLNADSINBETALNING_YEAR_NOT_ENDED'],
  http: { method: 'GET', path: '/api/v1/companies/:companyId/deadlines/fyllnadsinbetalning' },
  mcp: {
    name: 'gnubok_get_fyllnadsinbetalning_estimate',
    title: 'Get Fyllnadsinbetalning Estimate',
    description:
      'Estimate the fyllnadsinbetalning once a räkenskapsår has ended (aktiebolag, ekonomisk förening): the tax from the books against the debiterad F-skatt, and what to pay in by the 12th of the second month and the 3rd of the fifth. Read only; never a running year.',
    visibility: 'search',
    keywords: ['fyllnadsinbetalning', 'kvarskatt', 'kostnadsränta', 'preliminärskatt', 'f-skatt', 'bolagsskatt', 'extra inbetalning', 'skattekonto'],
  },
  run: async (ctx, input) => {
    const estimate = await loadFyllnadsinbetalningEstimate(ctx.supabase, ctx.companyId, {
      fiscalPeriodId: input.fiscal_period_id,
      todayIso: todayIsoStockholm(),
    })
    if (estimate === 'not_found') return { ok: false, code: 'PERIOD_NOT_FOUND' }
    if (estimate === 'not_ended') return { ok: false, code: 'FYLLNADSINBETALNING_YEAR_NOT_ENDED' }
    return { ok: true, data: { estimate: estimate === null ? null : fyllnadsinbetalningWire(estimate) } }
  },
})
