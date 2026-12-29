import { describe, expect, it } from 'vitest'
import { deriveAnnualReportWorkflow, type AnnualReportWorkflowInput } from '../workflow-steps'
import { arsredovisningNextStep, type NextStepInput } from '../status-next-step'
import { ALL_OPERATIONS } from '@/lib/operations/registry'

const VERSION_ID = 'v-2'
const V2 = { version_number: 2, status: 'ready_for_signature' } as const

/** The workflow input of a year whose every step up to the lock is in place. */
function workflowInput(overrides: Partial<AnnualReportWorkflowInput> = {}): AnnualReportWorkflowInput {
  return {
    yearClosed: true,
    issues: [],
    signerRosterConfirmed: true,
    unsavedContent: false,
    unsavedAgm: false,
    signers: [{ status: 'pending', annual_report_version_id: null }],
    versions: [],
    agmRecorded: false,
    ...overrides,
  }
}

function input(workflow: Partial<AnnualReportWorkflowInput> = {}, rest: Partial<NextStepInput> = {}): NextStepInput {
  return {
    workflow: deriveAnnualReportWorkflow(workflowInput(workflow)),
    framework: 'k2',
    connectedFiling: true,
    version: null,
    slots: [],
    signing: { available: true, track: 'none', open: false, latest: null },
    auditorOpinionGiven: false,
    submission: null,
    revisionsberattelse: null,
    ...rest,
  }
}

type Slot = NextStepInput['slots'][number]
const anna = (status: Slot['status'] = 'pending', signing_method: Slot['signing_method'] = null): Slot => ({
  role: 'Styrelseledamot',
  signer_name: 'Anna Andersson',
  status,
  signing_method,
})
const bo = (status: Slot['status'] = 'pending', signing_method: Slot['signing_method'] = null): Slot => ({
  role: 'VD',
  signer_name: 'Bo Berg',
  status,
  signing_method,
})
const revisor = (status: Slot['status'] = 'pending'): Slot => ({
  role: 'Auktoriserad revisor',
  signer_name: 'Cecilia Carlsson',
  status,
  signing_method: status === 'signed' ? 'advanced_e_signature' : null,
})

/** A version locked for signing, its two board slots bound to it. */
function locked(status: 'pending' | 'signed' = 'pending', versionStatus: 'ready_for_signature' | 'signed' | 'filed' | 'registered' = 'ready_for_signature') {
  return {
    signers: [
      { status, annual_report_version_id: VERSION_ID },
      { status: 'pending' as const, annual_report_version_id: VERSION_ID },
    ],
    versions: [{ id: VERSION_ID, version_number: 2, status: versionStatus }],
  }
}

describe('arsredovisningNextStep', () => {
  it('starts at the close of the year, through the year-end tools', () => {
    expect(arsredovisningNextStep(input({ yearClosed: false }))).toMatchObject({
      step: 'bokslut',
      action: 'close_year',
      by: 'agent',
      tool: 'gnubok_year_end_readiness',
    })
  })

  it('sends content blockers to the narrative door and the confirmation to the compliance door', () => {
    expect(
      arsredovisningNextStep(input({ issues: [{ code: 'AR-MANAGEMENT-DESCRIPTION', severity: 'error', section: 'management_report' }] })),
    ).toMatchObject({ step: 'content', action: 'fix_content', by: 'agent', tool: 'gnubok_update_arsredovisning_narrative' })
    expect(
      arsredovisningNextStep(input({ issues: [{ code: 'AR-MANAGEMENT-UNCONFIRMED', severity: 'error', section: 'management_report' }] })),
    ).toMatchObject({ step: 'content', action: 'confirm_content', tool: 'gnubok_update_arsredovisning_compliance' })
  })

  describe('the content step says upfront what a K2 year does not take', () => {
    const blocked = { issues: [{ code: 'AR-MANAGEMENT-DESCRIPTION', severity: 'error' as const, section: 'management_report' as const }] }
    const unconfirmed = { issues: [{ code: 'AR-MANAGEMENT-UNCONFIRMED', severity: 'error' as const, section: 'management_report' as const }] }

    it.each([
      ['fixing the content', blocked, 'fix_content'],
      ['confirming it', unconfirmed, 'confirm_content'],
    ])('K2, %s: no own notes, and where their content goes instead', (_name, workflow, action) => {
      const next = arsredovisningNextStep(input(workflow, { framework: 'k2' }))
      expect(next).toMatchObject({ step: 'content', action })
      expect(next?.instruction).toContain('K2: a note of your own cannot be added, and the only note text that can be rewritten is note 1')
      expect(next?.instruction).toContain('note_overrides.redovisningsprinciper_k2')
      // The free text a K2 year does have, by the names the narrative tool takes.
      expect(next?.instruction).toContain('förvaltningsberättelse texts: description (allmänt om verksamheten) or important_events (väsentliga händelser under räkenskapsåret)')
    })

    it.each([
      ['K3', 'k3'],
      ['a year whose framework could not be read', null],
    ])('%s: nothing says a note cannot be written', (_name, framework) => {
      for (const workflow of [blocked, unconfirmed]) {
        const next = arsredovisningNextStep(input(workflow, { framework }))
        expect(next?.step).toBe('content')
        expect(next?.instruction).not.toContain('cannot be added')
        expect(next?.instruction).not.toContain('K2:')
      }
    })
  })

  it('says where the säte comes from when the company details are fixed and when the document is confirmed', () => {
    const origin = "filled from SCB's register (Säteskommun) when the company is created"
    const fix = arsredovisningNextStep(input({ issues: [{ code: 'AR-COMPANY-REGISTERED-OFFICE', severity: 'error', section: 'company' }] }))
    expect(fix).toMatchObject({ step: 'scope', action: 'fix_company', tool: 'gnubok_update_company_settings' })
    expect(fix?.instruction).toContain(origin)
    expect(fix?.instruction).toContain('the user checks it against the bolagsordning')
    expect(fix?.instruction).toContain('REGISTERED_OFFICE_DIFFERS_FROM_REGISTER')

    const confirm = arsredovisningNextStep(input({ issues: [{ code: 'AR-MANAGEMENT-UNCONFIRMED', severity: 'error', section: 'management_report' }] }))
    expect(confirm?.action).toBe('confirm_content')
    expect(confirm?.instruction).toContain('Name the säte it prints (report.company.registered_office)')
    expect(confirm?.instruction).toContain(origin)
  })

  it('asks for the board, then its confirmation, then the lock', () => {
    expect(arsredovisningNextStep(input({ signers: [] }))).toMatchObject({ action: 'add_signer', tool: 'gnubok_add_arsredovisning_signature' })
    expect(arsredovisningNextStep(input({ signerRosterConfirmed: false }))).toMatchObject({ action: 'confirm_roster', tool: 'gnubok_update_arsredovisning_compliance' })
    expect(arsredovisningNextStep(input())).toMatchObject({ step: 'lock', action: 'lock_version', by: 'agent', tool: 'gnubok_create_arsredovisning_version' })
  })

  it('hands a K3 document to a person: it cannot be locked here', () => {
    expect(
      arsredovisningNextStep(input({ issues: [{ code: 'AR-K3-DRAFT-ONLY', severity: 'error', section: 'filing' }] })),
    ).toMatchObject({ step: 'lock', action: 'k3_draft_only', by: 'person', tool: null })
  })

  it('stages the BankID request for a locked version nobody has been sent, and never offers paper for one signer', () => {
    const next = arsredovisningNextStep(input(locked(), { version: V2, slots: [anna(), bo()] }))
    expect(next).toMatchObject({ step: 'signatures', by: 'agent', tool: 'gnubok_request_arsredovisning_signatures' })
    expect(next?.instruction).toContain('version 2')
    // A version is signed one way (ARSREDOVISNING_SIGNING_TRACK_MIXED): without BankID, the whole version goes another way.
    expect(next?.instruction).toContain('the whole version is signed another way')
    expect(next?.instruction).not.toMatch(/signs on paper instead, and a person records it/)
  })

  it('follows an open BankID request: the board signs in person', () => {
    const next = arsredovisningNextStep(
      input(locked('signed'), {
        version: V2,
        slots: [anna('signed', 'bankid'), bo()],
        signing: { available: true, track: 'bankid', open: true, latest: { state: 'open', declined_by: null } },
      }),
    )
    expect(next).toMatchObject({ step: 'signatures', by: 'person', tool: 'gnubok_get_signing_request' })
    expect(next?.instruction).toContain('1 of 2 signed')
  })

  it('offers a new request once the open one has run out, to those who have not signed and on BankID only', () => {
    const none = arsredovisningNextStep(
      input(locked(), { version: V2, slots: [anna(), bo()], signing: { available: true, track: 'none', open: false, latest: { state: 'expired', declined_by: null } } }),
    )
    expect(none).toMatchObject({ by: 'agent', tool: 'gnubok_request_arsredovisning_signatures' })
    const started = arsredovisningNextStep(
      input(locked('signed'), {
        version: V2,
        slots: [anna('signed', 'bankid'), bo()],
        signing: { available: true, track: 'bankid', open: false, latest: { state: 'expired', declined_by: null } },
      }),
    )
    expect(started).toMatchObject({ by: 'agent', tool: 'gnubok_request_arsredovisning_signatures' })
    expect(started?.instruction).toContain('only those who have not signed get a link')
    expect(started?.instruction).not.toMatch(/on paper/)
  })

  it('leaves a version signed on paper to a person: no tool attests a signature', () => {
    const next = arsredovisningNextStep(
      input(locked('signed'), { version: V2, slots: [anna('signed', 'paper_original'), bo()], signing: { available: true, track: 'manual', open: false, latest: null } }),
    )
    expect(next).toMatchObject({ step: 'signatures', action: 'register_signatures', by: 'person', tool: null })
    // The rest sign as the recorded signatures were made: paper and digital are never mixed on one version.
    expect(next?.instruction).toContain('the same way as the signatures already recorded')
    expect(next?.instruction).not.toMatch(/on paper or by another e-signature/)
  })

  it('hands the signing to a person when BankID signing is not open to the company, the way the page does', () => {
    const unavailable = { available: false, track: 'none' as const, open: false, latest: null }
    const next = arsredovisningNextStep(input(locked(), { version: V2, slots: [anna(), bo()], signing: unavailable }))
    expect(next).toMatchObject({ step: 'signatures', action: 'register_signatures', by: 'person', tool: null })
    expect(next?.instruction).toContain('not open to this company')
    expect(next?.instruction).toContain('the whole version the same way')
    // Negative control: the same version with BankID open is staged.
    expect(arsredovisningNextStep(input(locked(), { version: V2, slots: [anna(), bo()], signing: { ...unavailable, available: true } }))).toMatchObject({
      by: 'agent',
      tool: 'gnubok_request_arsredovisning_signatures',
    })
    // A version that already carries BankID signatures waits for BankID: paper is not combined with them.
    const started = arsredovisningNextStep(
      input(locked('signed'), {
        version: V2,
        slots: [anna('signed', 'bankid'), bo()],
        signing: { available: false, track: 'bankid', open: false, latest: { state: 'expired', declined_by: null } },
      }),
    )
    expect(started).toMatchObject({ by: 'person', tool: null })
    expect(started?.instruction).toContain('once it is open to the company again')
    // A request already sent is followed whatever the availability: signing it never asks.
    expect(
      arsredovisningNextStep(
        input(locked('signed'), {
          version: V2,
          slots: [anna('signed', 'bankid'), bo()],
          signing: { available: false, track: 'bankid', open: true, latest: { state: 'open', declined_by: null } },
        }),
      ),
    ).toMatchObject({ by: 'person', tool: 'gnubok_get_signing_request' })
    // After a decline, no new request is proposed where none can be sent.
    const declined = arsredovisningNextStep(
      input(locked(), { version: V2, slots: [anna(), bo()], signing: { available: false, track: 'none', open: false, latest: { state: 'declined', declined_by: 'Bo Berg' } } }),
    )
    expect(declined).toMatchObject({ action: 'resolve_decline', by: 'person' })
    expect(declined?.instruction).not.toContain('gnubok_request_arsredovisning_signatures')
  })

  it("turns to the revisor's påteckning once the board has signed, never a new BankID request", () => {
    // The version stays ready_for_signature until every slot is signed, the revisor's included
    // (complete_annual_report_version_signing); a request then has no pending board slot to send.
    const boardSigned = {
      version: V2,
      slots: [anna('signed', 'bankid'), bo('signed', 'bankid'), revisor()],
      signing: { available: true, track: 'bankid' as const, open: false, latest: { state: 'completed' as const, declined_by: null } },
    }
    const withoutOpinion = arsredovisningNextStep(input(locked('signed'), boardSigned))
    expect(withoutOpinion).toMatchObject({
      step: 'signatures',
      action: 'record_pateckning',
      by: 'agent',
      tool: 'gnubok_update_arsredovisning_compliance',
    })
    expect(withoutOpinion?.instruction).toContain('auditor_opinion')
    const withOpinion = arsredovisningNextStep(input(locked('signed'), { ...boardSigned, auditorOpinionGiven: true }))
    expect(withOpinion).toMatchObject({ step: 'signatures', action: 'record_pateckning', by: 'person', tool: null })
    expect(withOpinion?.instruction).toContain('advanced_e_signature')
    // On paper, the same påteckning step: the track does not decide it.
    const paper = arsredovisningNextStep(
      input(locked('signed'), {
        version: V2,
        slots: [anna('signed', 'paper_original'), bo('signed', 'paper_original'), revisor()],
        signing: { available: true, track: 'manual', open: false, latest: null },
        auditorOpinionGiven: true,
      }),
    )
    expect(paper).toMatchObject({ action: 'record_pateckning', by: 'person' })
  })

  it('stops at a declined slot with a person step: a declined signature never changes', () => {
    const next = arsredovisningNextStep(input(locked(), { version: V2, slots: [anna('declined'), bo()] }))
    expect(next).toMatchObject({ step: 'signatures', action: 'resolve_decline', by: 'person', tool: null })
    expect(next?.instruction).toContain('Anna Andersson (Styrelseledamot)')
    expect(next?.instruction).toContain('cannot become signed')
  })

  it('reports a BankID decline to the user instead of sending again', () => {
    const next = arsredovisningNextStep(
      input(locked('signed'), {
        version: V2,
        slots: [anna('signed', 'bankid'), bo()],
        signing: { available: true, track: 'bankid', open: false, latest: { state: 'declined', declined_by: 'Bo Berg' } },
      }),
    )
    expect(next).toMatchObject({ step: 'signatures', action: 'resolve_decline', by: 'person', tool: 'gnubok_get_signing_request' })
    expect(next?.instruction).toContain('Bo Berg declined')
    expect(next?.instruction).toContain('1 of 2 signed')
  })

  it('asks for the årsstämma once the board has signed, then the filing', () => {
    const signed = { ...locked('signed', 'signed'), signers: locked('signed').signers.map((s) => ({ ...s, status: 'signed' as const })) }
    expect(arsredovisningNextStep(input(signed, { version: { version_number: 2, status: 'signed' } }))).toMatchObject({
      step: 'agm',
      action: 'record_agm',
      by: 'agent',
      tool: 'gnubok_update_arsredovisning_narrative',
    })
    expect(arsredovisningNextStep(input({ ...signed, agmRecorded: true }, { version: { version_number: 2, status: 'signed' } }))).toMatchObject({
      step: 'filing',
      action: 'file',
    })
  })

  it('stages the filing when Accounted files and the board signed with BankID; otherwise a person files', () => {
    const signed = { ...locked('signed', 'signed'), signers: locked('signed').signers.map((s) => ({ ...s, status: 'signed' as const })), agmRecorded: true }
    const version = { version_number: 2, status: 'signed' } as const
    const bankid = arsredovisningNextStep(input(signed, { version, slots: [anna('signed', 'bankid'), bo('signed', 'bankid')] }))
    expect(bankid).toMatchObject({ step: 'filing', action: 'file', by: 'agent', tool: 'gnubok_file_arsredovisning' })
    expect(bankid?.instruction).toContain('styrelseledamot or VD')
    expect(bankid?.instruction).toContain('version.certificate_signer')
    // A signer who signed through an emailed link may have no Accounted login: the page files then.
    expect(bankid?.instruction).toContain('If they do not use Accounted')
    // Signed outside Accounted's BankID signing: the page files it, where the personnummer is typed.
    const paper = arsredovisningNextStep(input(signed, { version, slots: [anna('signed', 'paper_original'), bo('signed', 'paper_original')] }))
    expect(paper).toMatchObject({ step: 'filing', action: 'file', by: 'person', tool: null })
    expect(paper?.instruction).toContain('app_url')
    // Connected filing off (the release gate, the form, the framework or the eligibility): filed outside Accounted.
    const off = arsredovisningNextStep(input(signed, { version, slots: [anna('signed', 'bankid'), bo('signed', 'bankid')], connectedFiling: false }))
    expect(off).toMatchObject({ step: 'filing', action: 'file', by: 'person', tool: null })
    expect(off?.instruction).toContain('filing.connected_filing.reason')
  })

  it('follows the submission Bolagsverket holds until registrering, never a second filing', () => {
    const filed = { ...locked('signed', 'filed'), agmRecorded: true }
    const at = (status: string) =>
      arsredovisningNextStep(
        input(filed, { version: { version_number: 2, status: 'filed' }, submission: { status, handling_typ: 'arsredovisning_komplett' } }),
      )
    expect(at('uploaded')).toMatchObject({ step: 'registration', action: 'sign_certificate', by: 'person', tool: null })
    expect(at('uploaded')?.instruction).toContain('styrelseledamot or VD')
    expect(at('inkommen')).toMatchObject({ action: 'await_registration', by: 'bolagsverket' })
    expect(at('komplettering')).toMatchObject({ action: 'await_registration', by: 'bolagsverket' })
    expect(at('forelagd')).toMatchObject({ action: 'answer_bolagsverket', by: 'person' })
    expect(at('unknown')).toMatchObject({ action: 'check_upload', by: 'person' })
    expect(at('sending')).toMatchObject({ action: 'check_upload', by: 'person' })
    expect(at('avslutad')).toMatchObject({ action: 'closed_unregistered', by: 'person' })
    expect(at('registrerad')).toBeNull()
  })

  it('reports an upload whose outcome is unknown even before the version is marked filed', () => {
    const signed = { ...locked('signed', 'signed'), agmRecorded: true }
    expect(
      arsredovisningNextStep(
        input(signed, { version: { version_number: 2, status: 'signed' }, submission: { status: 'unknown', handling_typ: 'arsredovisning_komplett' } }),
      ),
    ).toMatchObject({ action: 'check_upload' })
    // A failed filing leaves the version signed: the next step is to file again.
    expect(
      arsredovisningNextStep(
        input(signed, { version: { version_number: 2, status: 'signed' }, submission: { status: 'error', handling_typ: 'arsredovisning_komplett' } }),
      ),
    ).toMatchObject({ action: 'file' })
  })

  it('asks for the revisionsberättelse an årsredovisning filed as kompletteras waits for, then follows it', () => {
    const filed = { ...locked('signed', 'filed'), agmRecorded: true }
    const at = (status: string, revisionsberattelse: string | null) =>
      arsredovisningNextStep(
        input(filed, {
          version: { version_number: 2, status: 'filed' },
          submission: { status, handling_typ: 'arsredovisning_kompletteras' },
          revisionsberattelse: revisionsberattelse ? { status: revisionsberattelse } : null,
        }),
      )
    // The fastställelseintyg first: nothing is filed until it is signed.
    expect(at('uploaded', null)).toMatchObject({ action: 'sign_certificate' })
    expect(at('uploaded', null)?.instruction).toContain('revisionsberättelse follows')
    expect(at('inkommen', null)).toMatchObject({ action: 'file_revisionsberattelse', by: 'person', tool: null })
    expect(at('inkommen', 'error')).toMatchObject({ action: 'file_revisionsberattelse' })
    expect(at('inkommen', 'uploaded')).toMatchObject({ action: 'sign_revisionsberattelse', by: 'person' })
    expect(at('inkommen', 'unknown')).toMatchObject({ action: 'check_upload', by: 'person' })
    expect(at('inkommen', 'inkommen')).toMatchObject({ action: 'await_registration', by: 'bolagsverket' })
    expect(at('komplettering', 'registrerad')).toMatchObject({ action: 'await_registration' })
    expect(at('forelagd', null)).toMatchObject({ action: 'answer_bolagsverket' })
  })

  it('is done once the version is registered', () => {
    expect(arsredovisningNextStep(input(locked('signed', 'registered'), { version: { version_number: 2, status: 'registered' } }))).toBeNull()
  })

  it('names only tools that exist', () => {
    const known = new Set(ALL_OPERATIONS.flatMap((op) => (op.mcp ? [op.mcp.name] : [])))
    // Hand-written MCP tools (src/extensions/general/mcp-server/server.ts) the steps name.
    for (const name of ['gnubok_year_end_readiness', 'gnubok_validate_arsredovisning']) known.add(name)
    const tools = new Set<string>()
    const collect = (next: ReturnType<typeof arsredovisningNextStep>) => {
      if (next?.tool) tools.add(next.tool)
    }
    collect(arsredovisningNextStep(input({ yearClosed: false })))
    collect(arsredovisningNextStep(input({ issues: [{ code: 'AR-COMPANY-REGISTERED-OFFICE', severity: 'error', section: 'company' }] })))
    collect(arsredovisningNextStep(input({ issues: [{ code: 'X', severity: 'error', section: 'agm' }] })))
    collect(arsredovisningNextStep(input(locked(), { version: V2, slots: [anna(), bo()] })))
    collect(
      arsredovisningNextStep(
        input(locked(), { version: V2, slots: [anna(), bo()], signing: { available: true, track: 'bankid', open: true, latest: { state: 'open', declined_by: null } } }),
      ),
    )
    collect(arsredovisningNextStep(input(locked('signed'), { version: V2, slots: [anna('signed', 'bankid'), bo('signed', 'bankid'), revisor()] })))
    const signed = { ...locked('signed', 'signed'), signers: locked('signed').signers.map((s) => ({ ...s, status: 'signed' as const })), agmRecorded: true }
    collect(arsredovisningNextStep(input(signed, { version: { version_number: 2, status: 'signed' }, slots: [anna('signed', 'bankid'), bo('signed', 'bankid')] })))
    expect([...tools].filter((tool) => !known.has(tool))).toEqual([])
    expect(tools).toContain('gnubok_file_arsredovisning')
    expect(tools.size).toBeGreaterThan(5)
  })
})
