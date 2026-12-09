/**
 * The årsredovisning from the closed year to ready to file, as an agent takes
 * it with the `arsredovisning` skill: read gnubok_get_arsredovisning_status,
 * do the step it names, read it again. Every call goes through the MCP tools
 * (./doors.ts), staged and approved as a person would, and is written to the
 * build log in order, "årsredovisning <year>: <tool> → <answer>".
 *
 * Two acts are a person's and stay theirs: the board member signs with BankID
 * through their own link (./bankid.ts fakes only the provider), and the
 * fastställelseintyg is signed at Bolagsverket, which the simulated company
 * never reaches: the filing door answers that the integration is off.
 *
 * Postgres keeps its own clock (./clock.ts): the signing request and the
 * signatures carry the build's real day, so the signatures come after the
 * simulated årsstämma. The filing's own date checks would refuse that order;
 * the filing door is off here, and nothing else reads it.
 */
import type { SupabaseClient } from '@supabase/supabase-js'
import type { Logger } from '@/lib/logger'
import { signThroughLink, withSimBankId, type SimBankIdHolder } from './bankid'
import { withRealClock } from './clock'
import type { Answer, SimDoors } from './doors'
import { SIM_COMPANY, type SimPlan } from './generate'

export interface ArsredovisningFlow {
  doors: SimDoors
  supabase: SupabaseClient
  log: Logger
  plan: SimPlan
  year: number
  fiscalPeriodId: string
}

interface BoardMember extends SimBankIdHolder {
  name: string
  role: string
}

function board(plan: SimPlan): BoardMember[] {
  const owner = plan.employees.find((employee) => employee.owner)
  if (!owner) throw new Error('the simulated company has no owner')
  return [
    {
      name: `${owner.firstName} ${owner.lastName}`,
      role: SIM_COMPANY.boardRole,
      givenName: owner.firstName,
      surname: owner.lastName,
      personalNumber: owner.personnummer,
    },
  ]
}

function tracer(year: number): (line: string) => void {
  return (line) => console.log(`årsredovisning ${year}: ${line}`)
}

async function readStatus(flow: ArsredovisningFlow, trace: (line: string) => void): Promise<Answer> {
  const status = await flow.doors.call('gnubok_get_arsredovisning_status', { fiscal_period_id: flow.fiscalPeriodId })
  const next = status.next
  trace(
    `gnubok_get_arsredovisning_status → ${next ? `${next.step}, ${next.action}, by ${next.by}${next.tool ? `, ${next.tool}` : ''}` : 'registered'}`,
  )
  return status
}

function stopped(flow: ArsredovisningFlow, status: Answer): Error {
  return new Error(
    `the årsredovisning ${flow.year} stops at ${JSON.stringify(status.next)}; blockers ${JSON.stringify(status.blockers).slice(0, 1500)}`,
  )
}

/** From the texts to a version the board has signed with BankID. */
export async function signArsredovisning(flow: ArsredovisningFlow): Promise<void> {
  const trace = tracer(flow.year)
  const fiscal_period_id = flow.fiscalPeriodId
  const members = board(flow.plan)
  const links = new Map<string, string>()
  let fixedCompany = false
  await withSimBankId(async () => {
    for (let steps = 0; steps < 12; steps += 1) {
      const status = await readStatus(flow, trace)
      const next = status.next
      switch (next?.action) {
        case 'fix_company': {
          // The säte the årsredovisning prints: the company's facts say Stockholm. Once; again is a finding.
          if (fixedCompany) throw stopped(flow, status)
          fixedCompany = true
          await flow.doors.write('gnubok_update_company_settings', { registered_office: SIM_COMPANY.address.city })
          trace(`gnubok_update_company_settings registered_office ${SIM_COMPANY.address.city} → approved`)
          break
        }
        case 'add_signer': {
          const listed = new Set((status.signers as Answer[]).map((slot) => slot.signer_name))
          for (const member of members.filter((candidate) => !listed.has(candidate.name))) {
            await flow.doors.write('gnubok_add_arsredovisning_signature', { fiscal_period_id, signer_name: member.name, role: member.role })
            trace(`gnubok_add_arsredovisning_signature ${member.name} (${member.role}) → approved`)
          }
          break
        }
        case 'confirm_roster':
          await flow.doors.write('gnubok_update_arsredovisning_compliance', { fiscal_period_id, signer_roster_confirmed: true })
          trace('gnubok_update_arsredovisning_compliance signer_roster_confirmed → approved')
          break
        case 'confirm_content':
          await flow.doors.write('gnubok_update_arsredovisning_compliance', { fiscal_period_id, narrative_confirmed: true })
          trace('gnubok_update_arsredovisning_compliance narrative_confirmed → approved')
          break
        case 'lock_version': {
          const signer = members[0]
          const lock = {
            fiscal_period_id,
            action: 'finalize',
            certificate_signer: { first_name: signer.givenName, last_name: signer.surname, role: signer.role },
          }
          const dryRun = await flow.doors.call('gnubok_create_arsredovisning_version', { ...lock, dry_run: true })
          const contentHash = dryRun.preview?.content_hash as string | undefined
          trace(`gnubok_create_arsredovisning_version dry run → content_hash ${String(contentHash).slice(0, 12)}`)
          const version = await flow.doors.write('gnubok_create_arsredovisning_version', { ...lock, expected_content_hash: contentHash })
          trace(`gnubok_create_arsredovisning_version finalize, fastställelseintyg by ${signer.name} → version ${version.version_number} ${version.status}, approved`)
          break
        }
        case 'register_signatures': {
          if (next.by === 'agent' && next.tool === 'gnubok_request_arsredovisning_signatures') {
            const pending = (status.signers as Answer[]).filter((slot) => slot.status === 'pending')
            // Made on the real day: Postgres checks the links' expiry against its own clock.
            const request = await withRealClock(() =>
              flow.doors.write('gnubok_request_arsredovisning_signatures', {
                fiscal_period_id,
                version_id: status.version.annual_report_version_id,
                signers: pending.map((slot) => ({ signature_id: slot.signature_id })),
              }),
            )
            for (const signer of request.signers as Answer[]) if (signer.url) links.set(signer.annual_report_signature_id, signer.url)
            trace(`gnubok_request_arsredovisning_signatures → ${request.status}, ${links.size} link(s) for the board, approved`)
            break
          }
          if (next.by === 'person' && next.tool === 'gnubok_get_signing_request') {
            const followed = await flow.doors.call('gnubok_get_signing_request', { signing_request_id: status.signing_request.signing_request_id })
            trace(`gnubok_get_signing_request → ${followed.state}, ${(followed.signers as Answer[]).filter((s) => s.status === 'signed').length} of ${followed.signers.length} signed`)
            for (const slot of (status.signers as Answer[]).filter((candidate) => candidate.status === 'pending')) {
              const member = members.find((candidate) => candidate.name === slot.signer_name)
              const link = links.get(slot.signature_id)
              if (!member || !link) throw new Error(`no link or BankID for ${slot.signer_name}`)
              const signed = await withRealClock(() => signThroughLink(flow.supabase, link, member, flow.log))
              trace(`BankID, simulated at the provider: ${member.name} signs through their link → signed${signed.completed ? ', the version is signed' : ''}`)
            }
            break
          }
          throw stopped(flow, status)
        }
        case 'record_agm':
          return
        default:
          throw stopped(flow, status)
      }
    }
    throw new Error(`the årsredovisning ${flow.year} made no progress in 12 steps`)
  })
}

/**
 * The årsstämma: its date and decision, the decision booked on the day, the
 * files, and the filing as far as the simulated company goes.
 */
export async function holdAnnualMeeting(flow: ArsredovisningFlow, date: string, result: number): Promise<void> {
  const trace = tracer(flow.year)
  const fiscal_period_id = flow.fiscalPeriodId
  const before = await readStatus(flow, trace)
  if (before.next?.action !== 'record_agm') throw stopped(flow, before)

  // The board proposed "balanseras i ny räkning" and the stämma approved it.
  await flow.doors.write('gnubok_update_arsredovisning_narrative', { fiscal_period_id, agm_date: date, agm_disposition_outcome: 'proposal_approved' })
  trace(`gnubok_update_arsredovisning_narrative agm_date ${date}, proposal_approved → approved`)

  // No dividend: the year's result moves from 2098 to balanserat resultat.
  if (result !== 0) {
    const amount = Math.abs(result)
    const [debit, credit] = result > 0 ? ['2098', '2091'] : ['2091', '2098']
    const posted = await flow.doors.write('gnubok_create_voucher', {
      entry_date: date,
      description: `Årsstämmans beslut om ${flow.year} års resultat`,
      lines: [
        { account_number: debit, debit_amount: amount },
        { account_number: credit, credit_amount: amount },
      ],
    })
    trace(`gnubok_create_voucher ${date} D ${debit} / K ${credit} ${amount} → ${posted.voucher_number ?? posted.journal_entry_id}, approved`)
  }

  const files = await flow.doors.call('gnubok_get_arsredovisning_files', { fiscal_period_id })
  const links = files.files as Answer[]
  const bytes = links.filter((file) => typeof file.app_url !== 'string' || 'bytes' in file || 'content' in file)
  if (links.length === 0 || bytes.length > 0) throw new Error(`the files are not links: ${JSON.stringify(files).slice(0, 800)}`)
  trace(`gnubok_get_arsredovisning_files → ${links.length} links (${links.map((file) => file.kind).join(', ')}), no bytes`)

  const after = await readStatus(flow, trace)
  if (after.next?.step !== 'filing' || after.next?.action !== 'file') throw stopped(flow, after)
  try {
    await flow.doors.call('gnubok_file_arsredovisning', { fiscal_period_id, annual_report_version_id: after.version.annual_report_version_id })
  } catch (error) {
    const code = (error as { code?: string }).code
    if (code !== 'EXTENSION_DISABLED' && code !== 'BOLAGSVERKET_NOT_RELEASED') throw error
    trace(`gnubok_file_arsredovisning → ${code}, nothing staged: ready to file, and Bolagsverket is never reached from here`)
    return
  }
  throw new Error('gnubok_file_arsredovisning staged a filing in the simulated company')
}
