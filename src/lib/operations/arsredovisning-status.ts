/**
 * Where a räkenskapsår's årsredovisning stands and the one thing to do next,
 * from the closed year to registrering at Bolagsverket. The rules live in
 * lib/bokslut/arsredovisning/status-service.ts, which derives the steps the
 * dashboard shows (workflow-steps.ts) from what is stored, and says for the
 * next step who acts (an agent that stages, a person, or Bolagsverket) and
 * through which tool.
 */
import { z } from 'zod'
import { ANNUAL_REPORT_NEXT_ACTIONS, ANNUAL_REPORT_STEP_KEYS } from '@/lib/bokslut/arsredovisning/workflow-steps'
import { ARSREDOVISNING_ACTORS, FILING_FOLLOW_UP_ACTIONS, SIGNING_FOLLOW_UP_ACTIONS } from '@/lib/bokslut/arsredovisning/status-next-step'
import { defineOperation } from './types'

/* The report builder behind the status is a large graph: loaded on first use. */
const statusService = () => import('@/lib/bokslut/arsredovisning/status-service')

const META = { request_id: 'req_…', api_version: '2026-05-12' }

const StepDetail = z
  .object({ kind: z.enum(['none', 'done', 'errors', 'unsaved', 'draft', 'version', 'progress', 'k3_draft_only']) })
  .loose()
  .describe('errors: count; draft and version: number; progress: done and total.')

const SubmissionOut = z.object({
  submission_id: z.string().uuid(),
  annual_report_version_id: z.string().uuid().nullable(),
  status: z.string().describe('uploaded: waits for a signature at Bolagsverket; inkommen; forelagd; komplettering; registrerad; avslutad; error; sending or unknown.'),
  environment: z.string().describe('prod, or a Bolagsverket test environment.'),
  handling_typ: z.string().nullable(),
  uploaded_at: z.string().nullable(),
  registered_at: z.string().nullable(),
  error_message: z.string().nullable(),
  bolagsverket_url: z.string().nullable(),
  created_at: z.string(),
})

const StatusOut = z.object({
  fiscal_period_id: z.string().uuid(),
  period: z.object({ start: z.string(), end: z.string() }),
  framework: z.string().nullable().describe('k2 or k3.'),
  year_closed: z.boolean(),
  steps: z.array(
    z.object({
      key: z.enum(ANNUAL_REPORT_STEP_KEYS),
      state: z.enum(['done', 'current', 'upcoming']),
      detail: StepDetail,
    }),
  ),
  next: z
    .object({
      step: z.enum([...ANNUAL_REPORT_STEP_KEYS, 'registration']),
      action: z.enum([...ANNUAL_REPORT_NEXT_ACTIONS, ...SIGNING_FOLLOW_UP_ACTIONS, ...FILING_FOLLOW_UP_ACTIONS]),
      by: z.enum(ARSREDOVISNING_ACTORS).describe('agent: a tool stages it for a person to approve. person: only a person can (BankID, Bolagsverket). bolagsverket: wait.'),
      tool: z.string().nullable().describe('The tool that starts or follows the step; null when none can.'),
      instruction: z.string(),
    })
    .nullable()
    .describe('Null once the årsredovisning is registered at Bolagsverket.'),
  registered: z.boolean(),
  blockers: z.array(
    z.object({
      code: z.string(),
      step: z.enum(ANNUAL_REPORT_STEP_KEYS),
      message: z.string(),
      remediation: z.string().nullable(),
    }),
  ),
  version: z
    .object({
      annual_report_version_id: z.string().uuid(),
      version_number: z.number().int(),
      status: z.enum(['draft', 'ready_for_signature', 'signed', 'filed', 'registered', 'superseded']),
      finalized_at: z.string().nullable(),
      certificate_signer: z
        .object({ first_name: z.string(), last_name: z.string(), role: z.string() })
        .nullable()
        .describe('The styrelseledamot or VD the version names to sign the fastställelseintyg at Bolagsverket; names and role only.'),
    })
    .nullable()
    .describe('The newest version locked for signing (or signed, filed, registered); null before the lock.'),
  signers: z
    .array(
      z.object({
        signature_id: z.string().uuid(),
        role: z.string(),
        signer_name: z.string(),
        status: z.enum(['pending', 'signed', 'declined']),
        signed_at: z.string().nullable(),
        signing_method: z.enum(['paper_original', 'advanced_e_signature', 'bankid', 'bolagsverket']).nullable(),
      }),
    )
    .describe("The slots of that version, the revisor's påteckning included, or the roster before the lock."),
  signing_request: z
    .object({
      signing_request_id: z.string().uuid(),
      status: z
        .enum(['open', 'completed', 'declined', 'cancelled', 'expired'])
        .describe('As it stands now: expired is a request still open past expires_at, which signs nothing.'),
      expires_at: z.string().nullable(),
    })
    .nullable()
    .describe('The newest BankID signing request on the version.'),
  agm: z.object({
    date: z.string().nullable(),
    disposition_outcome: z.enum(['proposal_approved', 'alternative_decision']).nullable(),
    disposition_decision: z.string().nullable(),
    recorded: z.boolean(),
    due_by: z.string().describe('Six months after the year end: the last day for the årsstämma (ABL 7 kap. 10 § for an aktiebolag).'),
  }),
  filing: z.object({
    due_by: z.string().describe('Seven months after the year end: an årsredovisning that has not reached Bolagsverket by then costs a förseningsavgift (ÅRL 8 kap. 6 §).'),
    digital_filing_eligible: z.boolean(),
    connected_filing: z
      .object({ enabled: z.boolean(), reason: z.string().nullable() })
      .describe('Whether Accounted files this årsredovisning with Bolagsverket itself; reason (Swedish) says why not.'),
    submission: SubmissionOut.nullable().describe(
      'The årsredovisning at Bolagsverket (handling arsredovisning_komplett or arsredovisning_kompletteras): the open submission, else the newest.',
    ),
    revisionsberattelse: SubmissionOut.nullable().describe(
      'The newest revisionsberättelse filed on its own, after an årsredovisning filed as arsredovisning_kompletteras.',
    ),
  }),
  app_url: z.string().describe('The årsredovisning page for this räkenskapsår, for the user\'s browser.'),
})

export const arsredovisningStatus = defineOperation({
  id: 'arsredovisning.status',
  kind: 'read',
  scope: 'reports:read',
  risk: 'low',
  reversible: false,
  docs: {
    summary: 'Where the årsredovisning stands and the one thing to do next, up to registrering at Bolagsverket.',
    description:
      'The steps of the årsredovisning for a räkenskapsår, derived from what is stored as the dashboard derives them: bokslut, scope, content, board, lock, signatures, agm, filing. Each step is done, current or upcoming. next is the one thing to do now: the step, the action, who acts (agent: the tool named stages it and a person approves; person: only a person can, such as a BankID signature or the fastställelseintyg at Bolagsverket; bolagsverket: wait), the tool, and an instruction. Within the signatures step, next also covers the revisor\'s påteckning once the board has signed (record_pateckning) and a signer who declined (resolve_decline). The filing step is staged with gnubok_file_arsredovisning when Accounted files with Bolagsverket itself (filing.connected_filing) and the board signed with BankID in Accounted; otherwise a person files. After the upload, next follows the Bolagsverket submission, and the revisionsberättelse an årsredovisning filed as arsredovisning_kompletteras waits for, until the årsredovisning is registered; then next is null and registered is true. ' +
      'Also answers the errors that block a step with their remediation, the version locked for signing and who signs its fastställelseintyg, its signers and their status, the BankID signing request, the årsstämma\'s date and decision with the date it is due by, the filing deadline, the årsredovisning\'s submission and the revisionsberättelse\'s, and app_url, the page in the app. Read-only.',
    useWhen: 'Before each step of the årsredovisning, and to tell the user what happens next or what they must do themselves.',
    doNotUseFor:
      'The report content (gnubok_preview_arsredovisning), the full compliance check per stage (gnubok_validate_arsredovisning) or the version list (gnubok_list_arsredovisning_versions).',
    pitfalls: [
      'by person means no tool can do it for the user: tell them what to do and where, then read the status again to follow up.',
      'next.tool names the door that starts the step; a write stages a proposal that a person approves in Accounted.',
      'blockers are the draft-stage errors the steps count; gnubok_validate_arsredovisning with stage signing answers every check the lock runs.',
      'filing.submission.environment other than prod is a Bolagsverket test filing.',
      'Only the styrelseledamot or VD in version.certificate_signer can approve the filing: tell the user who that is before staging it.',
    ],
    example: {
      request: { fiscal_period_id: '7c2b…' },
      response: {
        data: {
          fiscal_period_id: '7c2b…',
          period: { start: '2026-01-01', end: '2026-12-31' },
          framework: 'k2',
          year_closed: true,
          steps: [
            { key: 'bokslut', state: 'done', detail: { kind: 'done' } },
            { key: 'lock', state: 'done', detail: { kind: 'version', number: 2 } },
            { key: 'signatures', state: 'current', detail: { kind: 'progress', done: 1, total: 2 } },
          ],
          next: {
            step: 'signatures',
            action: 'register_signatures',
            by: 'person',
            tool: 'gnubok_get_signing_request',
            instruction: 'The board signs with BankID, each through their own link (1 of 2 signed). …',
          },
          registered: false,
          blockers: [],
          version: {
            annual_report_version_id: '4e7d…',
            version_number: 2,
            status: 'ready_for_signature',
            finalized_at: '2027-03-02T09:00:00Z',
            certificate_signer: { first_name: 'Anna', last_name: 'Andersson', role: 'Styrelseledamot' },
          },
          signers: [
            { signature_id: '5b1c…', role: 'Styrelseledamot', signer_name: 'Anna Andersson', status: 'signed', signed_at: '2027-03-03T10:12:00Z', signing_method: 'bankid' },
            { signature_id: '6c2d…', role: 'Styrelseledamot', signer_name: 'Bo Berg', status: 'pending', signed_at: null, signing_method: null },
          ],
          signing_request: { signing_request_id: '8e1d…', status: 'open', expires_at: '2027-03-16T09:00:00Z' },
          agm: { date: null, disposition_outcome: null, disposition_decision: null, recorded: false, due_by: '2027-06-30' },
          filing: {
            due_by: '2027-07-31',
            digital_filing_eligible: true,
            connected_filing: { enabled: true, reason: null },
            submission: null,
            revisionsberattelse: null,
          },
          app_url: 'https://app.accounted.se/bookkeeping/year-end/arsredovisning?period=7c2b…',
        },
        meta: META,
      },
    },
  },
  input: z.object({
    fiscal_period_id: z.string().uuid().describe('The fiscal period (räkenskapsår) id, from GET /fiscal-periods.'),
  }),
  output: StatusOut,
  errorCodes: ['PERIOD_NOT_FOUND'],
  http: {
    method: 'GET',
    path: '/api/v1/companies/:companyId/fiscal-periods/:id/arsredovisning/status',
    pathParams: { id: 'fiscal_period_id' },
  },
  mcp: {
    name: 'gnubok_get_arsredovisning_status',
    title: 'Get Annual Report Status',
    description:
      'Where the årsredovisning stands, from the closed year to registered at Bolagsverket, and the next step: who acts (agent, person or Bolagsverket) and with which tool. Also the blockers, signers, årsstämma and filing. Call it before each step.',
    visibility: 'search',
    keywords: [
      'årsredovisning status',
      'nästa steg årsredovisning',
      'vad återstår årsredovisning',
      'årsstämma',
      'fastställelseintyg',
      'bolagsverket',
      'registrerad',
      'underskrifter',
    ],
  },
  run: async (ctx, { fiscal_period_id }) => (await statusService()).getArsredovisningStatus(ctx, fiscal_period_id),
})
