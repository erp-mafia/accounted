/**
 * The K3 case's årsredovisning: its texts and answers, the lock, the board's
 * signatures, the revisor's påteckning and the årsstämma. The texts, the
 * roster, the lock and the stämma go through the MCP tools. A signature
 * recorded by hand has no tool, on purpose (an agent never attests that a
 * person signed), so it goes through recordArsredovisningSignature, the
 * function the dashboard's route PATCH
 * /api/bookkeeping/fiscal-periods/:id/arsredovisning/signatures/:signatureId
 * calls, with the body parsed by that route's schema.
 *
 * The board signs with an e-signature made elsewhere rather than with BankID
 * (../bankid.ts), because such a signature carries the day it was made.
 * dateLock is the one write of the case that does not go through the product.
 */
import type { SupabaseClient } from '@supabase/supabase-js'
import { Pool } from 'pg'
import { SignatureTransitionSchema } from '@/lib/bokslut/arsredovisning/workflow-schemas'
import { recordArsredovisningSignature } from '@/lib/bokslut/arsredovisning/workflow-service'
import { createLogger } from '@/lib/logger'
import { TOOL_PG_DATABASE_URL } from '@/tests/tool-pg/client'
import type { Answer, SimDoors } from '../doors'
import { BOARD, CERTIFICATE_SIGNER, K2_YEAR, K3_YEARS, LOAN, REVALUATION, REVISOR } from './generate'

export interface K3AnnualReport {
  doors: SimDoors
  supabase: SupabaseClient
  companyId: string
  userId: string
  year: number
  fiscalPeriodId: string
}

/** What the loan still has to run beyond five years from the balansdag. */
export function longTermDebtOverFiveYears(year: number): number {
  const paidYears = year - K2_YEAR + 1
  return LOAN.amount - paidYears * LOAN.amortisation - 5 * LOAN.amortisation
}

const IMPORTANT_EVENTS: Record<number, string> = {
  2024: 'Bolaget tillämpar K3 från och med räkenskapsåret. Den första versionen av bolagets egenutvecklade styrsystem togs i bruk i juli. Byggnaden har skrivits ned sedan en värdering visat att dess värde var lägre än det redovisade värdet.',
  2025: 'Den andra versionen av bolagets egenutvecklade styrsystem togs i bruk i oktober. Marken har skrivits upp.',
}

/**
 * What the board writes and answers; the figures come from the books. An
 * answer with `applies: false` says that the matter does not concern the
 * company, which K3's document then leaves out.
 */
function texts(year: number, dividend: number) {
  const none = { applies: false }
  return {
    description: 'Bolaget utvecklar, bygger och driftsätter styrsystem för svensk industri från en egen verkstads- och kontorsbyggnad.',
    important_events: IMPORTANT_EVENTS[year],
    proposed_dividend: dividend,
    // Neither the register nor the ledger tells an uppskrivning from an acquisition: the company states it.
    ...(year === REVALUATION.year ? { fixed_asset_note_rows: { ByggnaderMark: { 'revaluation.arets': REVALUATION.amount } } } : {}),
    long_term_debt_over_five_years: longTermDebtOverFiveYears(year),
    long_term_debt_over_five_years_confirmed: true,
    // The säkerheter come from the register (loan_security), row by row.
    securities_pledged_confirmed: true,
    contingent_liabilities_confirmed: true,
    parent_company_confirmed: true,
    disclosure_answers: {
      'fb.externa_faktorer': { applies: true, text: 'Det högre ränteläget har påverkat värdet på bolagets byggnad och kostnaden för bolagets lån.' },
      'fb.speciella_omstandigheter': none,
      'fb.agare': { applies: true, text: `${BOARD.map((member) => `${member.firstName} ${member.lastName}`).join(' och ')} äger vardera 50 procent av aktierna och rösterna.` },
      'fb.agarstruktur': none,
      'fb.fortlevnad': { choice: 'tillampas' },
      'pr.intakter': { choice: 'tjanster' },
      'pr.leasing': none,
      'pr.bidrag': none,
      'pr.valuta': none,
      'not.avvikelser': none,
      'not.principbyte': none,
      'not.rattelse': none,
      'not.jamforelsetal': none,
      'not.exceptionella_poster': none,
      'not.arrangemang': none,
      'not.lan_ledande': none,
      'not.koncernataganden': none,
      'not.eventualforpliktelser_k3': { confirmed: true },
      'not.stallda_sakerheter_k3': { confirmed: true },
      'not.handelser_efter_balansdagen': none,
      'not.verkligt_varde': none,
      ...(year === REVALUATION.year
        ? {
            'not.uppskrivningar': { applies: true, text: 'Uppskrivningen av marken har efter avdrag för uppskjuten skatt satts av till uppskrivningsfonden. Hela beloppet är oavskrivet vid årets slut.' },
            'not.uppskrivningsfond': { applies: true, text: 'Avsättningen till uppskrivningsfonden är inte skattepliktig. Uppskjuten skatt har räknats av mot fonden.' },
          }
        : {}),
    },
  }
}

/** The texts first: saving them withdraws the confirmation the answers give. */
export async function writeAnnualReport(report: K3AnnualReport, dividend: number): Promise<void> {
  const { doors, year } = report
  const fiscal_period_id = report.fiscalPeriodId
  await doors.write('gnubok_update_arsredovisning_narrative', { fiscal_period_id, ...texts(year, dividend) })
  await doors.write('gnubok_update_arsredovisning_compliance', {
    fiscal_period_id,
    is_public_limited_company: false,
    is_in_liquidation: false,
    securities_traded_on_regulated_market: false,
    is_parent_company: false,
    previous_year_framework: year === K3_YEARS[0] ? 'k2' : 'k3',
    has_other_temporary_differences: true,
    reporting_currency: 'SEK',
    auditor_report_required: true,
    auditor_firm_name: REVISOR.firm,
    auditor_opinion: 'unmodified',
    dividend_prudence_confirmed: true,
    narrative_confirmed: true,
  })
}

/**
 * The lock's day in the company's life. The product dates a lock by
 * Postgres's own clock, and nothing moves it: the lock
 * (create_annual_report_version_with_signatures) stamps finalized_at with
 * now(), the trigger enforce_annual_report_signature_version_state refuses a
 * signature dated before that day or after Postgres's today, and
 * enforce_annual_report_version_immutability refuses any later change to
 * finalized_at. No route, tool or setting takes a lock date, and the sim clock
 * (../clock.ts) moves only this process's Date. Locked on the build's own
 * day, the board could sign no earlier than that day and the stämma come no
 * earlier than the signatures (AR-AGM-BEFORE-SIGNATURES), so the stämma that
 * decided the dividend the 2025 books paid in June 2025 would be held long
 * after it. So this one UPDATE sets the immutability trigger aside, in one
 * transaction, in the case's throwaway database; every other trigger runs.
 *
 * No figure in the files depends on it: the lock froze the version's content
 * (report_data, ixbrl_data, content_hash) before, the UPDATE writes
 * finalized_at alone, and no document reads it. The documents print the
 * signatures' signed_at, the stämma's date and the day they are made
 * (version-ixbrl.ts, file-service.ts).
 */
async function dateLock(versionId: string, day: string): Promise<void> {
  const pool = new Pool({ connectionString: TOOL_PG_DATABASE_URL })
  const client = await pool.connect()
  try {
    await client.query('BEGIN')
    await client.query('ALTER TABLE public.annual_report_versions DISABLE TRIGGER enforce_annual_report_version_immutability')
    const moved = await client.query('UPDATE public.annual_report_versions SET finalized_at = $2 WHERE id = $1', [versionId, `${day}T06:00:00Z`])
    if (moved.rowCount !== 1) throw new Error(`no version ${versionId} to date`)
    await client.query('ALTER TABLE public.annual_report_versions ENABLE TRIGGER enforce_annual_report_version_immutability')
    await client.query('COMMIT')
  } catch (error) {
    await client.query('ROLLBACK')
    throw error
  } finally {
    client.release()
    await pool.end()
  }
}

async function slots(report: K3AnnualReport): Promise<Answer[]> {
  const { signatures } = await report.doors.call('gnubok_list_arsredovisning_signatories', { fiscal_period_id: report.fiscalPeriodId })
  return signatures as Answer[]
}

async function sign(report: K3AnnualReport, versionId: string, slot: Answer, day: string): Promise<void> {
  const recorded = await recordArsredovisningSignature(
    { supabase: report.supabase, companyId: report.companyId, userId: report.userId, log: createLogger('sim-k3') },
    report.fiscalPeriodId,
    slot.signature_id,
    SignatureTransitionSchema.parse({
      status: 'signed',
      annual_report_version_id: versionId,
      signing_method: 'advanced_e_signature',
      evidence_reference: `archive:arsredovisning-${report.year}`,
      signed_at: `${day}T09:00:00.000Z`,
    }),
    { dryRun: false },
  )
  if (!recorded.ok) throw new Error(`the signature of ${slot.signer_name} (${slot.role}) was refused: ${recorded.code} ${JSON.stringify(recorded.details ?? {})}`)
}

/** The roster, the lock, and the board's signatures on the day. Answers the locked version. */
export async function lockAndSign(report: K3AnnualReport, day: string): Promise<string> {
  const { doors } = report
  const fiscal_period_id = report.fiscalPeriodId
  for (const member of BOARD) {
    await doors.write('gnubok_add_arsredovisning_signature', { fiscal_period_id, signer_name: `${member.firstName} ${member.lastName}`, role: member.role })
  }
  await doors.write('gnubok_add_arsredovisning_signature', { fiscal_period_id, signer_name: REVISOR.name, role: REVISOR.role })
  await doors.write('gnubok_update_arsredovisning_compliance', { fiscal_period_id, signer_roster_confirmed: true })

  const lock = {
    fiscal_period_id,
    action: 'finalize',
    certificate_signer: { first_name: CERTIFICATE_SIGNER.firstName, last_name: CERTIFICATE_SIGNER.lastName, role: CERTIFICATE_SIGNER.role },
  }
  const dryRun = await doors.call('gnubok_create_arsredovisning_version', { ...lock, dry_run: true })
  const version = await doors.write('gnubok_create_arsredovisning_version', { ...lock, expected_content_hash: dryRun.preview?.content_hash })
  const versionId = version.annual_report_version_id as string
  await dateLock(versionId, day)
  for (const slot of await slots(report)) if (slot.role !== REVISOR.role) await sign(report, versionId, slot, day)
  return versionId
}

/** The revisor's hänvisning to the revisionsberättelse (ABL 9 kap. 28 §), once the board has signed. */
export async function giveAuditorStatement(report: K3AnnualReport, versionId: string, day: string): Promise<void> {
  const slot = (await slots(report)).find((candidate) => candidate.role === REVISOR.role)
  if (!slot) throw new Error(`no slot for the revisor in ${report.year}`)
  await sign(report, versionId, slot, day)
}

/** The årsstämma's date and decision, as the fastställelseintyg states them. */
export async function recordMeeting(report: K3AnnualReport, day: string): Promise<void> {
  await report.doors.write('gnubok_update_arsredovisning_narrative', {
    fiscal_period_id: report.fiscalPeriodId,
    agm_date: day,
    agm_disposition_outcome: 'proposal_approved',
  })
}
