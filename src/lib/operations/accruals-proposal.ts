/**
 * The year-end accruals Accounted proposes for a fiscal period, over REST:
 * the read gnubok_propose_accruals answers over MCP
 * (lib/bokslut/accruals/accrual-detector.ts), today the change of the
 * vacation liability. Read-only: nothing is booked until the lines are posted
 * as a verifikat.
 *
 * No `mcp` binding: the MCP tool is hand-written and answers the same
 * snapshot under its own key, `fiscalPeriod`, which its clients read. Never
 * per employee here: that is payroll data, and this door is the reports'.
 * GET /reports/vacation-liability answers it at payroll's own door, where a
 * limit on payroll holds.
 */
import { z } from 'zod'
import { buildAccrualsProposal } from '@/lib/bokslut/accruals/accrual-detector'
import { VACATION_LIABILITY_PROPOSAL_EXAMPLE } from '@/lib/bokslut/accruals/proposal-example'
import { defineOperation } from './types'

const PERIOD_EXAMPLE_ID = '7c2b…'

export const accrualsProposalGet = defineOperation({
  id: 'accruals-proposal.get',
  kind: 'read',
  scope: 'reports:read',
  risk: 'low',
  reversible: false,
  docs: {
    summary: 'The year-end accruals Accounted proposes for a fiscal period, with the lines to book.',
    description:
      'Computes what the closing of the period needs in accruals and answers one proposal per kind, each with balanced verifikat lines. Today there is one kind: vacation_liability_change, the change of the vacation liability (2920) with its social fees (2940), from the employees\' vacation days and pay in Accounted against what stands on 2920. notices says, in Swedish, why something was looked at and not proposed, so an empty list is never read as nothing to do. Books nothing.',
    useWhen:
      'Preparing the closing of a fiscal year for a company whose payroll runs in Accounted, before POST /fiscal-periods/{id}/year-end.',
    doNotUseFor:
      'Spreading one cost or income over months (POST /accrual-schedules), or finding invoices that should be spread: this answers the vacation liability only.',
    pitfalls: [
      'The proposal is for period_end, the last day of the fiscal year, not for a month.',
      'To book one, create a draft of its lines with POST /journal-entries dated period_end, then post it with POST /journal-entries/{id}/commit. A draft changes nothing here: only once it is posted does 2920 hold the liability and the proposal is gone.',
      'reverses_on null means that the verifikat is not to be reversed next year; the vacation liability never is.',
      'A company with a balance on 2920 and no employees in Accounted gets a notice and no proposal: its payroll runs elsewhere.',
      'warnings are for the person who approves the booking, in Swedish. They count employees and never name them: the liability of each is on GET /reports/vacation-liability (payroll:read).',
    ],
    example: {
      response: {
        data: {
          fiscal_period: {
            fiscal_period_id: PERIOD_EXAMPLE_ID,
            name: 'Räkenskapsår 2026',
            period_start: '2026-01-01',
            period_end: '2026-12-31',
          },
          proposals: [VACATION_LIABILITY_PROPOSAL_EXAMPLE],
          notices: [],
        },
        meta: { request_id: 'req_…', api_version: '2026-05-12' },
      },
    },
  },
  input: z.object({
    fiscal_period_id: z.string().uuid().describe('The fiscal period (räkenskapsår) id, from GET /fiscal-periods.'),
  }),
  output: z.object({
    fiscal_period: z.object({
      fiscal_period_id: z.string().uuid(),
      name: z.string(),
      period_start: z.string(),
      period_end: z.string(),
    }),
    proposals: z.array(
      z.object({
        kind: z.string().describe('What the accrual is; today vacation_liability_change. New kinds may come.'),
        label: z.string(),
        description: z.string(),
        amount: z.number().describe('SEK, always positive.'),
        lines: z
          .array(
            z.object({
              account_number: z.string(),
              debit_amount: z.number(),
              credit_amount: z.number(),
              line_description: z.string().optional(),
            }),
          )
          .describe('Balanced verifikat lines, as POST /journal-entries takes them.'),
        reverses_on: z
          .string()
          .nullable()
          .describe('YYYY-MM-DD to reverse the verifikat, or null when it is not to be reversed.'),
        warnings: z.array(z.string()).describe('What to check before booking it, in Swedish. Never a blocker.'),
        computation: z
          .record(z.string(), z.unknown())
          .optional()
          .describe(
            'The figures behind the amount. vacation_liability_change: current_2920, closing_target, delta, avgifter_rate, avgifter_delta, employee_rows and vacation_year_start.',
          ),
      }),
    ),
    notices: z.array(z.string()).describe('Why something was looked at and not proposed, in Swedish.'),
  }),
  errorCodes: ['PERIOD_NOT_FOUND', 'VALIDATION_ERROR'],
  http: {
    method: 'GET',
    path: '/api/v1/companies/:companyId/fiscal-periods/:id/accruals-proposal',
    pathParams: { id: 'fiscal_period_id' },
  },
  run: async (ctx, { fiscal_period_id }) => {
    const { fiscalPeriod, proposals, notices } = await buildAccrualsProposal(ctx.supabase, ctx.companyId, fiscal_period_id, {
      employeeDetail: false,
    })
    return {
      ok: true,
      data: {
        fiscal_period: {
          fiscal_period_id: fiscalPeriod.id,
          name: fiscalPeriod.name,
          period_start: fiscalPeriod.period_start,
          period_end: fiscalPeriod.period_end,
        },
        proposals,
        notices,
      },
    }
  },
})
