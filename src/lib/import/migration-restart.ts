/**
 * Whether the books can start over clean, read for the doors that redo an
 * import.
 *
 * An import is redone in one of two ways. Replacing or undoing it (the SIE
 * import page, the provider migration's "importeras om", import history) is
 * a batch storno: every verifikat of the import stays in the ledger beside
 * its reversal, and the new file is booked under the next free numbers. Gör
 * om migrering (reset_company_for_migration, the Riskzon on the company
 * settings page) archives the company as it is and opens an empty copy, so
 * the new import starts from verifikat 1 with no storno. It is open for a
 * window after the company is created, and only once nothing can still
 * write into the company (company_migration_reset_snapshot names each
 * blocker).
 *
 * This module turns the snapshot into one answer for those doors: open, open
 * after the owner has cleared one or more steps of their own (a bank
 * connection, an integration, a running job), or closed and why. The import
 * page, the provider migration and import history show it beside every
 * replace and undo, and the SIE job refusals add its sentence
 * (offerMigrationRestart in sie-jobs.ts). Pure, so the browser shares it;
 * the server read is migration-restart-read.ts.
 */
import { formatDateLong } from '@/lib/utils'
import type {
  CompanyMigrationResetBlocker,
  CompanyMigrationResetBlockerCode,
  CompanyMigrationResetEligibility,
} from '@/types'

/**
 * Blockers the owner clears with a step of their own: disconnect, switch
 * off, or wait for a run to end. Every other blocker closes the self-service
 * restart for the company.
 */
const OWNER_STEPS: ReadonlySet<CompanyMigrationResetBlockerCode> = new Set([
  'live_bank_connections',
  'active_integrations_or_schedules',
  'imports_in_progress',
  'background_work_in_progress',
])

/**
 * Blockers that make the restart beside the point: a test company has its
 * own cleanup and an archived one is already out of use. Nothing is said.
 */
const SILENT: ReadonlySet<CompanyMigrationResetBlockerCode> = new Set([
  'sandbox_company',
  'company_already_archived',
  'company_not_found',
])

export type MigrationRestart =
  /** Gör om migrering can run now, until windowEndsAt. */
  | { state: 'open'; windowEndsAt: string }
  /** It can run once the owner has cleared these steps. */
  | { state: 'after_steps'; steps: CompanyMigrationResetBlocker[]; windowEndsAt: string }
  /** It cannot run for this company: the first blocker that closes it. */
  | { state: 'closed'; reason: CompanyMigrationResetBlocker; windowEndsAt: string }
  /** Nothing to say (a test company, an archived one). */
  | { state: 'none' }

/** The restart the eligibility snapshot allows. */
export function migrationRestartFrom(eligibility: CompanyMigrationResetEligibility): MigrationRestart {
  const blockers = eligibility.blockers ?? []
  const windowEndsAt = eligibility.window_ends_at
  if (blockers.some((blocker) => SILENT.has(blocker.code))) return { state: 'none' }
  const closing = blockers.find((blocker) => !OWNER_STEPS.has(blocker.code))
  if (closing) return { state: 'closed', reason: closing, windowEndsAt }
  if (blockers.length > 0) return { state: 'after_steps', steps: blockers, windowEndsAt }
  if (!eligibility.eligible) return { state: 'none' }
  return { state: 'open', windowEndsAt }
}

const RISKZON_PATH = 'Inställningar > Företaget > Företagsuppgifter > Riskzon'

const STEP_SV: Partial<Record<CompanyMigrationResetBlockerCode, string>> = {
  live_bank_connections: 'koppla från banken under Inställningar > Kopplingar > Bank',
  active_integrations_or_schedules:
    'stäng av kopplingar och automatiska körningar som fortfarande skapar data (webbshop, kassa, betaltjänst, Skatteverket, återkommande fakturor, periodiseringar)',
  imports_in_progress: 'vänta tills pågående import är klar',
  background_work_in_progress: 'vänta tills pågående bakgrundsjobb är klara',
}

const REASON_SV: Partial<Record<CompanyMigrationResetBlockerCode, (windowEndsAt: string) => string>> = {
  migration_window_expired: (windowEndsAt) =>
    `tiden för att göra om migreringen själv gick ut ${formatDateLong(windowEndsAt, 'sv')}`,
  locked_or_closed_periods: () => 'ett räkenskapsår är stängt eller bokföringen är låst',
  authority_submission_detected: () => 'en inlämning till Skatteverket eller Bolagsverket finns',
}

/**
 * The Swedish sentence a refusal of a replace or an undo ends with: the
 * clean restart and when it is open, the steps before it, or why it is
 * closed. Null when there is nothing to say.
 */
export function migrationRestartSentence(restart: MigrationRestart): string | null {
  switch (restart.state) {
    case 'open':
      return `Ska bokföringen i stället börja om från början, utan storno: Gör om migrering under ${RISKZON_PATH} ` +
        'arkiverar företaget som det är, med allt som bokförts i det, och ger en tom kopia att importera i, ' +
        `fram till ${formatDateLong(restart.windowEndsAt, 'sv')}.`
    case 'after_steps': {
      const steps = restart.steps.map((step) => STEP_SV[step.code]).filter((step): step is string => Boolean(step))
      if (steps.length === 0) return null
      return 'Ska bokföringen i stället börja om från början, utan storno, med Gör om migrering ' +
        `(${RISKZON_PATH}): ${joinSv(steps)} först.`
    }
    case 'closed': {
      const reason = REASON_SV[restart.reason.code]?.(restart.windowEndsAt)
      if (!reason) return null
      return `Att börja om från början med Gör om migrering går inte för företaget: ${reason}.`
    }
    case 'none':
      return null
  }
}

function joinSv(parts: string[]): string {
  if (parts.length <= 1) return parts.join('')
  return `${parts.slice(0, -1).join(', ')} och ${parts[parts.length - 1]}`
}
