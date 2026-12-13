/**
 * The next step of an årsredovisning, for an agent or an integration that
 * walks the user through it: which step, who acts and through which tool.
 *
 *   agent         a tool stages it and a person approves the proposal;
 *   person        only a person can do it: a BankID signature, recording a
 *                 signature or the revisor's påteckning, the
 *                 fastställelseintyg at Bolagsverket, an answer to
 *                 Bolagsverket, or something Accounted cannot do yet;
 *   bolagsverket  nothing to do but wait for Bolagsverket.
 *
 * Up to the upload it follows the dashboard's steps (workflow-steps.ts);
 * after it, the Bolagsverket submission until registrering. Pure: the
 * status read (status-service.ts) loads the inputs.
 */
import { REGISTERED_OFFICE_ORIGIN } from '@/lib/company/registered-office-warning'
import type { SigningRequestState } from '@/lib/signing/types'
import { ACTIVE_SUBMISSION_STATUSES } from './bolagsverket-submissions'
import type { AnnualReportVersionSummary } from './compliance-types'
import { K2_NOTES_ARE_FIXED } from './note-overrides'
import type { SignatureRequest } from './signature-service'
import type { ArsredovisningSigningTrack } from './signing-track'
import { isAuditorRole } from './workflow-schemas'
import type { AnnualReportNextAction, AnnualReportStepKey, AnnualReportWorkflow } from './workflow-steps'

/** Within the signatures step: the revisor's påteckning, and a signer who declined. */
export const SIGNING_FOLLOW_UP_ACTIONS = ['record_pateckning', 'resolve_decline'] as const

export type SigningFollowUpAction = (typeof SIGNING_FOLLOW_UP_ACTIONS)[number]

/** After the upload: what the submission's status asks of whom. */
export const FILING_FOLLOW_UP_ACTIONS = [
  'check_upload',
  'sign_certificate',
  'file_revisionsberattelse',
  'sign_revisionsberattelse',
  'await_registration',
  'answer_bolagsverket',
  'closed_unregistered',
] as const

export type FilingFollowUpAction = (typeof FILING_FOLLOW_UP_ACTIONS)[number]

export const ARSREDOVISNING_ACTORS = ['agent', 'person', 'bolagsverket'] as const

export type ArsredovisningActor = (typeof ARSREDOVISNING_ACTORS)[number]

export interface ArsredovisningNextStep {
  /** The workflow step, or registration once the årsredovisning is uploaded to Bolagsverket. */
  step: AnnualReportStepKey | 'registration'
  action: AnnualReportNextAction | SigningFollowUpAction | FilingFollowUpAction
  by: ArsredovisningActor
  /** The tool that starts or follows the step; null when no tool can. */
  tool: string | null
  instruction: string
}

export interface SubmissionSummary {
  submission_id: string
  annual_report_version_id: string | null
  status: string
  environment: string
  handling_typ: string | null
  uploaded_at: string | null
  registered_at: string | null
  error_message: string | null
  bolagsverket_url: string | null
  created_at: string
}

export interface SigningRequestSummary {
  signing_request_id: string
  /** As a reader sees it now (requestState): an open request past its expiry is expired. */
  status: SigningRequestState
  expires_at: string | null
}

export interface NextStepInput {
  workflow: AnnualReportWorkflow
  /** The framework the year is reported under (report.accounting_framework): 'k2' or 'k3'; null when it could not be read. */
  framework: string | null
  /** Accounted files this årsredovisning with Bolagsverket itself (capabilities.connected_filing.enabled). */
  connectedFiling: boolean
  /** The version the workflow counts as locked for signing (ready_for_signature, signed, filed or registered). */
  version: Pick<AnnualReportVersionSummary, 'version_number' | 'status'> | null
  /** Every slot of that version: the board's, and the revisor's påteckning. */
  slots: ReadonlyArray<Pick<SignatureRequest, 'role' | 'signer_name' | 'status' | 'signing_method'>>
  /** The board's signing of that version (signing-track.ts). */
  signing: {
    /** The board can be sent a new BankID request: signingAvailability(...).arsredovisning, as the page and the request door read it. */
    available: boolean
    track: ArsredovisningSigningTrack['kind']
    /** A BankID request is open: the board is signing. */
    open: boolean
    /** The newest BankID request on the version, as a reader sees it now, and who declined it. */
    latest: { state: SigningRequestState; declined_by: string | null } | null
  }
  /** What the revisionsberättelse says is on record for the påteckning (the profile's auditor_opinion, or a påteckning made). */
  auditorOpinionGiven: boolean
  /** The årsredovisning's submission of the period: the open one, else the newest. */
  submission: Pick<SubmissionSummary, 'status' | 'handling_typ'> | null
  /** The newest revisionsberättelse submission of the period. */
  revisionsberattelse: Pick<SubmissionSummary, 'status'> | null
}

function step(
  key: ArsredovisningNextStep['step'],
  action: ArsredovisningNextStep['action'],
  by: ArsredovisningActor,
  tool: string | null,
  instruction: string,
): ArsredovisningNextStep {
  return { step: key, action, by, tool, instruction }
}

const CERTIFICATE_SIGNER = "the styrelseledamot or VD named as the fastställelseintyg's signer (version.certificate_signer)"

/**
 * The revisionsberättelse an årsredovisning filed as kompletteras waits for,
 * or null when Bolagsverket has it. The revisor files it from their own
 * software, or a person uploads the revisor's file in Accounted; the revisor
 * signs it at Bolagsverket.
 */
function revisionsberattelseStep(revisionsberattelse: NextStepInput['revisionsberattelse']): ArsredovisningNextStep | null {
  switch (revisionsberattelse?.status) {
    case 'uploaded':
      return step(
        'registration',
        'sign_revisionsberattelse',
        'person',
        null,
        'The revisionsberättelse is uploaded to Bolagsverket but not filed until the revisor signs it there with BankID. Tell the user that the revisor signs it at Bolagsverket.',
      )
    case 'sending':
    case 'unknown':
      return step(
        'registration',
        'check_upload',
        'person',
        null,
        'The upload of the revisionsberättelse began but its outcome is not known. Ask the user to open the filing step in Accounted (app_url), which asks Bolagsverket. Never upload it again before it is resolved.',
      )
    case 'inkommen':
    case 'forelagd':
    case 'komplettering':
    case 'registrerad':
      return null
    default:
      return step(
        'registration',
        'file_revisionsberattelse',
        'person',
        null,
        'The årsredovisning was filed to be completed with the revisionsberättelse (arsredovisning_kompletteras), and Bolagsverket waits for it. The revisor files it from their own software, or a person uploads the iXBRL file the revisor gave them in Accounted (app_url, the filing step); the revisor then signs it at Bolagsverket with BankID. If the revisor has filed it already, wait for Bolagsverket.',
      )
  }
}

/** The step a submission Bolagsverket still holds asks for. */
function filingFollowUp(
  submission: NonNullable<NextStepInput['submission']>,
  revisionsberattelse: NextStepInput['revisionsberattelse'],
): ArsredovisningNextStep {
  const completedLater = submission.handling_typ === 'arsredovisning_kompletteras'
  switch (submission.status) {
    case 'uploaded':
      return step(
        'registration',
        'sign_certificate',
        'person',
        null,
        `The årsredovisning is uploaded to Bolagsverket but not filed yet. Bolagsverket mails ${CERTIFICATE_SIGNER}, who signs it with BankID in Bolagsverket's e-service; only then is it filed. Tell the user who that is and that the mail comes from Bolagsverket.` +
          (completedLater ? ' The revisionsberättelse follows as its own file (filing.revisionsberattelse).' : ''),
      )
    case 'inkommen':
    case 'komplettering':
      return (
        (completedLater ? revisionsberattelseStep(revisionsberattelse) : null) ??
        step(
          'registration',
          'await_registration',
          'bolagsverket',
          null,
          'Bolagsverket has received the årsredovisning and is handling it. Nothing to do until it is registered or Bolagsverket asks for something.',
        )
      )
    case 'forelagd':
      return step(
        'registration',
        'answer_bolagsverket',
        'person',
        null,
        'Bolagsverket has sent a föreläggande about the årsredovisning. The company answers it in Bolagsverket\'s e-service or by letter, by the date in the föreläggande.',
      )
    default:
      // sending or unknown: the upload began and its outcome is not known.
      return step(
        'registration',
        'check_upload',
        'person',
        null,
        'The upload to Bolagsverket began but its outcome is not known. Ask the user to open the filing step in Accounted (app_url), which asks Bolagsverket. Never file again before it is resolved.',
      )
  }
}

/** The board has signed; the revisor's påteckning is what keeps the version from being signed. */
function pateckningStep(input: NextStepInput, version: string): ArsredovisningNextStep {
  if (!input.auditorOpinionGiven) {
    return step(
      'signatures',
      'record_pateckning',
      'agent',
      'gnubok_update_arsredovisning_compliance',
      `The board has signed ${version}; the revisor's påteckning comes next, once the revisor has given the revisionsberättelse. First stage auditor_opinion, what the revisionsberättelse says, as the user reads it there (and auditor_firm_name when a revisionsbolag is the revisor). A person then records the påteckning in Accounted (app_url).`,
    )
  }
  return step(
    'signatures',
    'record_pateckning',
    'person',
    null,
    `The board has signed ${version}. A person records the revisor's påteckning in Accounted (app_url) once the revisor has given the revisionsberättelse, in the board's medium: advanced_e_signature when the board signed electronically (BankID included), paper_original when it signed on paper. No tool records a signature; ${version} is signed once every påteckning is recorded.`,
  )
}

function signaturesStep(input: NextStepInput): ArsredovisningNextStep {
  const version = input.version ? `version ${input.version.version_number}` : 'the locked version'
  // A declined slot never changes, and the version is signed only once every slot is.
  const declined = input.slots.find((slot) => slot.status === 'declined')
  if (declined) {
    return step(
      'signatures',
      'resolve_decline',
      'person',
      null,
      `${declined.signer_name} (${declined.role}) is recorded as declining to sign ${version}. A declined signature is kept as evidence and never changes, so ${version} cannot become signed. Find out with the user why. A version locked after the årsredovisning is changed gives every signer a new place to sign; locking unchanged content returns ${version} again.`,
    )
  }
  const board = input.slots.filter((slot) => !isAuditorRole(slot.role))
  const signed = board.filter((slot) => slot.status === 'signed').length
  const revisorPending = input.slots.some((slot) => isAuditorRole(slot.role) && slot.status === 'pending')
  if (board.length > 0 && signed === board.length && revisorPending) return pateckningStep(input, version)

  // One track per version (signing-track.ts): evidence recorded by hand keeps it on that track.
  if (input.signing.track === 'manual') {
    return step(
      'signatures',
      'register_signatures',
      'person',
      null,
      `The remaining board members sign ${version} the same way as the signatures already recorded (${signed} of ${board.length} recorded): a version is signed one way. A person records each signature in Accounted (app_url); no tool attests that someone signed.`,
    )
  }
  if (input.signing.open) {
    return step(
      'signatures',
      'register_signatures',
      'person',
      'gnubok_get_signing_request',
      `The board signs with BankID, each through their own link (${signed} of ${board.length} signed). Follow with gnubok_get_signing_request (signing_request_id); gnubok_remind_signer sends a reminder. No tool signs for anyone.`,
    )
  }
  if (input.signing.latest?.state === 'declined') {
    const who = input.signing.latest.declined_by ?? 'A board member'
    const stands = input.signing.available
      ? 'gnubok_request_arsredovisning_signatures stages a new request for those who have not signed'
      : input.signing.track === 'bankid'
        ? `the remaining board members sign with BankID once BankID signing is open to the company again, since ${version} already carries BankID signatures`
        : `the board signs ${version} on paper or with another e-signature service, the whole version the same way, and a person records each signature in Accounted (app_url): BankID signing is not open to this company`
    return step(
      'signatures',
      'resolve_decline',
      'person',
      'gnubok_get_signing_request',
      `${who} declined to sign ${version} with BankID, which closed the request; signatures already made stay (${signed} of ${board.length} signed). Find out with the user why before anything else: gnubok_get_signing_request shows the reason given. If the årsredovisning stands, ${stands}; if it must change, a new version is locked and signed instead.`,
    )
  }
  if (input.signing.track === 'bankid' && !input.signing.available) {
    // BankID signatures exist, none can be added now, and paper is not combined with them.
    return step(
      'signatures',
      'register_signatures',
      'person',
      null,
      `BankID signatures are already on ${version} (${signed} of ${board.length} signed), and BankID signing is not open to this company now, so no new request can be sent. Signatures made with BankID are not combined with signatures recorded by hand: the remaining board members sign with BankID once it is open to the company again. Tell the user.`,
    )
  }
  if (input.signing.track === 'bankid') {
    // BankID signatures exist but no request is open (it expired or was cancelled).
    return step(
      'signatures',
      'register_signatures',
      'agent',
      'gnubok_request_arsredovisning_signatures',
      `The BankID request for ${version} is no longer open (${signed} of ${board.length} signed). Stage a new one: only those who have not signed get a link. The version stays on BankID: signatures made with BankID are not combined with signatures recorded by hand.`,
    )
  }
  if (!input.signing.available) {
    return step(
      'signatures',
      'register_signatures',
      'person',
      null,
      `BankID signing in Accounted is not open to this company, so the board signs ${version} on paper or with another e-signature service, the whole version the same way. A person records each signature in Accounted (app_url); no tool attests that someone signed.`,
    )
  }
  return step(
    'signatures',
    'register_signatures',
    'agent',
    'gnubok_request_arsredovisning_signatures',
    `Stage sending ${version} to the board for BankID signing: one link per signer, mailed when the proposal is approved. Each board member then signs in person. Every board member needs a Swedish BankID: if one has none, the whole version is signed another way instead (on paper or with another e-signature service), and a person records each signature in Accounted (app_url). A version is signed one way.`,
  )
}

/** Filing the signed version, once the årsstämma is recorded. */
function fileStep(input: NextStepInput): ArsredovisningNextStep {
  if (!input.connectedFiling) {
    return step(
      'filing',
      'file',
      'person',
      null,
      'Accounted does not file this årsredovisning with Bolagsverket (filing.connected_filing.reason says why). It is filed outside Accounted, with the fastställelseintyg signed by a styrelseledamot or the VD, by filing.due_by; the filing step on the page (app_url) describes filing on paper.',
    )
  }
  const board = input.slots.filter((slot) => !isAuditorRole(slot.role))
  if (board.length > 0 && board.every((slot) => slot.status === 'signed' && slot.signing_method === 'bankid')) {
    return step(
      'filing',
      'file',
      'agent',
      'gnubok_file_arsredovisning',
      `Stage the filing with gnubok_file_arsredovisning. Only ${CERTIFICATE_SIGNER} can approve it, signed in to Accounted: the approval files it in their name. If they do not use Accounted (they signed through an emailed link), a person files from Accounted (app_url, the filing step) instead, where the signer's personnummer is entered. Bolagsverket then mails the signer, who signs the fastställelseintyg with BankID; only then is it filed. File by filing.due_by.`,
    )
  }
  return step(
    'filing',
    'file',
    'person',
    null,
    `The board did not sign with BankID in Accounted, so a person files from Accounted (app_url, the filing step), where the signer's personnummer is entered. Bolagsverket then mails ${CERTIFICATE_SIGNER}, who signs it with BankID. File by filing.due_by.`,
  )
}

/**
 * What the content step adds for a K2 year: an agent that learns it only
 * from a refused or ignored note has already proposed one to the user.
 */
function k2NotesRule(input: NextStepInput): string {
  return input.framework === 'k2' ? ` ${K2_NOTES_ARE_FIXED}` : ''
}

/**
 * The next step for the agent to take or to hand to a person. Null once the
 * årsredovisning is registered at Bolagsverket.
 */
export function arsredovisningNextStep(input: NextStepInput): ArsredovisningNextStep | null {
  const submission = input.submission
  if (submission && (ACTIVE_SUBMISSION_STATUSES as readonly string[]).includes(submission.status)) {
    return filingFollowUp(submission, input.revisionsberattelse)
  }
  if (submission?.status === 'registrerad' || input.version?.status === 'registered') return null

  const next = input.workflow.next
  if (!next) {
    // Filed, with no submission open: Bolagsverket closed the case without registering it.
    return submission?.status === 'avslutad'
      ? step(
          'registration',
          'closed_unregistered',
          'person',
          null,
          'Bolagsverket closed the case without registering the årsredovisning. Find out why with the user (Bolagsverket\'s letter) before anything is filed again.',
        )
      : null
  }

  switch (next.action) {
    case 'close_year':
      return step(
        'bokslut',
        'close_year',
        'agent',
        'gnubok_year_end_readiness',
        'The räkenskapsår is not closed. Run gnubok_year_end_readiness, book what it lists, then stage gnubok_run_year_end; a person approves the close.',
      )
    case 'save_scope':
      return step(
        'scope',
        'save_scope',
        'agent',
        'gnubok_update_arsredovisning_compliance',
        'Answer the open scope questions in blockers with the user and stage the answers. An unanswered question stays null: false asserts that the condition does not apply.',
      )
    case 'fix_company':
      return step(
        'scope',
        'fix_company',
        'agent',
        'gnubok_update_company_settings',
        `Company details the årsredovisning prints are missing or wrong (see blockers). Stage the company name or registered_office (the säte) with gnubok_update_company_settings; an org number or a räkenskapsår is corrected by a person in the settings. ${REGISTERED_OFFICE_ORIGIN} When the säte you stage differs from the register's, the staged preview says so in register_notes (REGISTERED_OFFICE_DIFFERS_FROM_REGISTER): show it to the user.`,
      )
    case 'save_text':
    case 'fix_content':
      return step(
        'content',
        'fix_content',
        'agent',
        'gnubok_update_arsredovisning_narrative',
        `Fix each blocker. Texts, notes and disclosures go through gnubok_update_arsredovisning_narrative; the figures come from the books, so a statements blocker is fixed in the books. Each blocker's remediation says what it needs.${k2NotesRule(input)}`,
      )
    case 'confirm_content':
      return step(
        'content',
        'confirm_content',
        'agent',
        'gnubok_update_arsredovisning_compliance',
        `Show the user the årsredovisning (gnubok_preview_arsredovisning) and, once they have read it, stage narrative_confirmed: true. Their approval of the proposal is the confirmation. Name the säte it prints (report.company.registered_office) and where it comes from: ${REGISTERED_OFFICE_ORIGIN}${k2NotesRule(input)}`,
      )
    case 'add_signer':
      return step(
        'board',
        'add_signer',
        'agent',
        'gnubok_add_arsredovisning_signature',
        'Add every ordinarie styrelseledamot and the VD, if there is one, by the name registered at Bolagsverket (ÅRL 2 kap. 7 §). Names only, never a personnummer.',
      )
    case 'confirm_roster':
      return step(
        'board',
        'confirm_roster',
        'agent',
        'gnubok_update_arsredovisning_compliance',
        'Ask the user to check the signers against the board and VD registered at Bolagsverket, then stage signer_roster_confirmed: true.',
      )
    case 'fix_blockers':
      return step(
        'lock',
        'fix_blockers',
        'agent',
        'gnubok_validate_arsredovisning',
        'Something still blocks the lock. Run gnubok_validate_arsredovisning with stage signing and fix each error.',
      )
    case 'k3_draft_only':
      return step(
        'lock',
        'k3_draft_only',
        'person',
        null,
        'Accounted cannot lock a K3 årsredovisning yet: the document is a draft for review. Tell the user; signing and filing happen outside Accounted.',
      )
    case 'lock_version':
      return step(
        'lock',
        'lock_version',
        'agent',
        'gnubok_create_arsredovisning_version',
        'Stage action finalize with certificate_signer: the styrelseledamot or the VD who will sign the fastställelseintyg at Bolagsverket. A person approves exactly the content the preview hashed.',
      )
    case 'register_signatures':
      return signaturesStep(input)
    case 'save_agm':
    case 'record_agm':
      return step(
        'agm',
        'record_agm',
        'agent',
        'gnubok_update_arsredovisning_narrative',
        'After the årsstämma, stage its date and its decision on the result: agm_date and agm_disposition_outcome (proposal_approved, or alternative_decision with the decision in agm_disposition_decision). The fastställelseintyg prints them. The årsstämma is held by agm.due_by.',
      )
    case 'file':
      return fileStep(input)
  }
}
