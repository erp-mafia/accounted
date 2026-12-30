/**
 * Filing a signed årsredovisning with Bolagsverket from an agent: staged
 * (gnubok_file_arsredovisning) and made by a person's approval in Accounted,
 * by the styrelseledamot or VD who signs the fastställelseintyg. The filing is the
 * dashboard's own (the bolagsverket extension's POST /submissions path, with
 * every check it makes): lib/bokslut/arsredovisning/bolagsverket-filing.ts
 * holds the rules. MCP only: a v1 key never files with an authority, and the
 * approval is web-only (risk-tiers.ts WEB_ONLY_APPROVAL_TYPES).
 */
import { z } from 'zod'
import { PROPOSALS_PLACE } from '@/lib/pending-operations/proposals-place'
import { stagedTitle } from '@/lib/pending-operations/staged-title'
import { defineOperation } from './types'

/* The filing pulls in the signing and report graphs: loaded on first use. */
const filing = () => import('@/lib/bokslut/arsredovisning/bolagsverket-filing')

const META = { request_id: 'req_…', api_version: '2026-05-12' }

const Email = z.string().email().max(250)

export const arsredovisningFile = defineOperation({
  id: 'arsredovisning.file',
  kind: 'write',
  scope: 'bookkeeping:write',
  risk: 'high',
  reversible: false,
  docs: {
    summary: 'File a signed årsredovisning version with Bolagsverket; the styrelseledamot or VD who signs the fastställelseintyg approves it.',
    description:
      'Stages the digital filing of a signed årsredovisning version with Bolagsverket. The staging runs every local check the filing makes and calls nothing outside Accounted: the filing is switched on, the caller may file, the version is signed with complete signature evidence and eligible for digital filing, it is the year\'s newest locked version, nothing is already open with Bolagsverket for the year, and the document passes the checks before filing with the årsstämma as recorded (its date and its decision on the result). ' +
      'Only the styrelseledamot or VD the version names to sign the fastställelseintyg can approve, signed in to Accounted, and only if the personnummer of their BankID login in Accounted is the one that signed the version with BankID. The approval runs the same filing as the årsredovisning page, to the Bolagsverket environment the staging showed. Bolagsverket then puts the årsredovisning in their Eget utrymme and mails them; they sign the fastställelseintyg there with BankID, and only then has Bolagsverket received it.',
    useWhen:
      'gnubok_get_arsredovisning_status says next is file: the board has signed the version with BankID and the årsstämma is recorded.',
    doNotUseFor:
      'Signing (the board signs through gnubok_request_arsredovisning_signatures; the fastställelseintyg is signed at Bolagsverket), the revisionsberättelse (the revisor files it), or a version signed on paper (file from the årsredovisning page, where the personnummer is entered).',
    pitfalls: [
      'Anyone but the certificate signer approving leaves the proposal pending: tell the user who must approve.',
      'At approval the person may be asked to accept Bolagsverket\'s terms or to read the warnings of Bolagsverket\'s check; the proposal stays pending until they answer in Accounted.',
      'After the upload nothing is filed until the signer signs the fastställelseintyg at Bolagsverket with BankID: follow with gnubok_get_arsredovisning_status, and never stage a second filing while one is open.',
      'environment other than prod is a Bolagsverket test filing. The proposal files only to the environment it was staged for; if the installation has moved on by the approval, stage a new one.',
      'The approver needs BankID linked to their Accounted login: a personnummer typed elsewhere, such as at a bank payment, is not used.',
      'An årsstämma that is not recorded, or recorded wrong, is refused at staging (BOLAGSVERKET_AGM_NOT_RECORDED, details.issues): the person records the stämma on the årsredovisning page and the same signed version is staged again. It never needs a new lock or new signatures.',
      'Only the newest locked version files (BOLAGSVERKET_VERSION_NOT_NEWEST): a signed version a later lock replaced is refused.',
    ],
    example: {
      request: { fiscal_period_id: '7c2b…', annual_report_version_id: '4e7d…' },
      response: {
        data: {
          submission_id: '1a9f…',
          status: 'uploaded',
          environment: 'prod',
          version_number: 2,
          certificate_signer: { name: 'Anna Andersson', role: 'Styrelseledamot' },
          signer_email: 'anna@example.se',
          next: 'The årsredovisning is in Anna Andersson\'s Eget utrymme at Bolagsverket, which mails anna@example.se. …',
        },
        meta: META,
      },
    },
  },
  input: z
    .object({
      fiscal_period_id: z.string().uuid().describe('The räkenskapsår, from gnubok_list_fiscal_periods.'),
      annual_report_version_id: z
        .string()
        .uuid()
        .describe('The signed version: version.annual_report_version_id in gnubok_get_arsredovisning_status.'),
      signer_email: Email.optional().describe(
        'Where Bolagsverket mails the styrelseledamot or VD who signs the fastställelseintyg. Defaults to the address their BankID signing link went to.',
      ),
      receipt_emails: z.array(Email).max(5).optional().describe('Who Bolagsverket mails its receipt (kvittens) to.'),
      auditor_emails: z
        .array(Email.min(6))
        .max(5)
        .optional()
        .describe('The revisor, told by Bolagsverket that a revisionsberättelse will follow, when it is filed as its own file.'),
      environment: z
        .string()
        .min(1)
        .max(20)
        .optional()
        .describe(
          'The Bolagsverket environment the filing is for: prod, or a test environment. Optional; the staging pins the one it shows, and an approval that would file anywhere else is refused.',
        ),
    })
    .strict(),
  output: z.object({
    submission_id: z.string().uuid(),
    status: z.enum(['uploaded', 'unknown']).describe('uploaded: waits for the fastställelseintyg. unknown: never file again before it is resolved.'),
    environment: z.string().describe('prod, or a Bolagsverket test environment.'),
    version_number: z.number().int(),
    certificate_signer: z.object({ name: z.string(), role: z.string() }),
    signer_email: z.string(),
    next: z.string(),
  }),
  errorCodes: [
    'EXTENSION_DISABLED',
    'SANDBOX_BLOCKED',
    'BOLAGSVERKET_NOT_RELEASED',
    'BOLAGSVERKET_FORBIDDEN',
    'BOLAGSVERKET_VERSION_NOT_SIGNED',
    'BOLAGSVERKET_VERSION_NOT_NEWEST',
    'BOLAGSVERKET_DIGITAL_INELIGIBLE',
    'BOLAGSVERKET_SUBMISSION_EXISTS',
    'BOLAGSVERKET_AGM_NOT_RECORDED',
    'BOLAGSVERKET_PREFLIGHT_FAILED',
    'ARSREDOVISNING_FILING_NO_CERTIFICATE_SIGNER',
    'ARSREDOVISNING_FILING_SIGNER_UNVERIFIED',
    'ARSREDOVISNING_FILING_PERSONNUMMER_MISSING',
    'ARSREDOVISNING_FILING_NOT_CERTIFICATE_SIGNER',
    'ARSREDOVISNING_FILING_ENVIRONMENT_CHANGED',
    'BOLAGSVERKET_AVTAL_REQUIRED',
    'BOLAGSVERKET_KONTROLLERA_WARNINGS',
    'BOLAGSVERKET_KONTROLLERA_STOPPED',
  ],
  mcp: {
    name: 'gnubok_file_arsredovisning',
    title: 'File Annual Report with Bolagsverket',
    description:
      'Stage filing a signed årsredovisning with Bolagsverket. Only the styrelseledamot or VD who signs the fastställelseintyg can approve, in Accounted; Bolagsverket then mails them to sign it with BankID. Read gnubok_get_arsredovisning_status first.',
    visibility: 'search',
    keywords: ['lämna in årsredovisning', 'bolagsverket', 'digital inlämning', 'fastställelseintyg', 'eget utrymme', 'inlämning', 'årsredovisning'],
    stage: {
      pendingType: 'file_arsredovisning',
      title: (_input, preview) =>
        stagedTitle('file_arsredovisning')`Lämna in årsredovisningen till Bolagsverket: version ${String(preview?.version_number ?? '')}`,
      // The approval mails the address the approver saw, and files to the
      // environment they were shown.
      pinParams: (input, preview) => ({
        ...input,
        ...(input.signer_email === undefined && typeof preview.signer_email === 'string' ? { signer_email: preview.signer_email } : {}),
        ...(typeof preview.environment === 'string' ? { environment: preview.environment } : {}),
      }),
      extras: (input, preview) => {
        const signer = (preview.certificate_signer as { name?: string } | undefined)?.name ?? 'Den som undertecknar fastställelseintyget'
        return {
          next: {
            description: `${signer} approves the filing in Accounted under ${PROPOSALS_PLACE}, signed in as themselves; then Bolagsverket mails them and they sign the fastställelseintyg with BankID. Follow with gnubok_get_arsredovisning_status.`,
            tool: 'gnubok_get_arsredovisning_status',
            args: { fiscal_period_id: input.fiscal_period_id },
          },
          complianceNote: `Endast ${signer}, som undertecknar fastställelseintyget, kan godkänna inlämningen. Godkännandet lämnar in årsredovisningen till Bolagsverket${preview.environment && preview.environment !== 'prod' ? ` (testmiljön ${String(preview.environment)})` : ''}; sedan skriver ${signer} under fastställelseintyget hos Bolagsverket med BankID.`,
        }
      },
    },
  },
  run: async (ctx, input, { dryRun }) => (await filing()).fileArsredovisningWithBolagsverket(ctx, input, { dryRun }),
})
