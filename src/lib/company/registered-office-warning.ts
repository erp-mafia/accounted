/**
 * A typed säte that differs from the register's: said, never refused.
 *
 * `company_settings.registered_office` is filled from SCB's Säteskommun
 * (./registered-office.ts) and stays editable, so a person or an agent can
 * store another one. The annual report prints what is stored, and it states
 * the seat the company has registered with Bolagsverket. A change of the
 * säte to something else than the register answers therefore goes through
 * with this note, said once where the change is first shown: under
 * `register_notes` in a dry run's preview (a staged proposal on the MCP and
 * v1 doors), and among the warnings of the settings page's save, which
 * shows it under the field.
 *
 * It is advisory. The register is asked best effort, so the same change can
 * get the note at one dry run and not at the next: the preview token leaves
 * `register_notes` out (settings.update's volatilePreviewKeys), and the
 * commit of a previewed change never asks the register, so the note can
 * neither make a pinned preview stale nor refuse or delay an approval.
 *
 * Client-safe (the settings page reads the warning with it). The lookup is
 * registeredOfficeUnlikeRegister in ./registered-office.ts.
 */
import type { OperationWarning } from '@/lib/operations/types'

export const REGISTERED_OFFICE_DIFFERS_FROM_REGISTER = 'REGISTERED_OFFICE_DIFFERS_FROM_REGISTER'

/** The top-level key of a settings dry run's preview that holds the note, beside what the preview token pins. */
export const REGISTER_NOTES_PREVIEW_KEY = 'register_notes'

/**
 * Where a stored säte comes from, for an agent asked to confirm or fix the
 * company details an annual report prints: the register's answer unless
 * somebody changed it, so never to be taken as what the company itself said.
 */
export const REGISTERED_OFFICE_ORIGIN =
  "The säte (registered_office in the company settings) is filled from SCB's register (Säteskommun) when the company is created, or when the årsredovisning page finds none stored; the company has typed it only if a person or an agent changed it since (Inställningar › Företaget › Företagsuppgifter). The årsredovisning states the seat registered with Bolagsverket, so the user checks it against the bolagsordning."

export interface RegisteredOfficeRegisterWarning extends OperationWarning {
  code: typeof REGISTERED_OFFICE_DIFFERS_FROM_REGISTER
  /** The säte the save stores. */
  registered_office: string
  /** SCB's Säteskommun for the company's org number. */
  register_registered_office: string
}

function officeKey(value: string | null | undefined): string {
  return (value ?? '').trim().replace(/\s+/g, ' ').toLocaleLowerCase('sv-SE')
}

/** Whether two säten read the same: letter case and spacing do not count. Two blanks are the same. */
export function sameRegisteredOffice(a: string | null | undefined, b: string | null | undefined): boolean {
  return officeKey(a) === officeKey(b)
}

export function registeredOfficeRegisterWarning(typed: string, register: string): RegisteredOfficeRegisterWarning {
  return {
    code: REGISTERED_OFFICE_DIFFERS_FROM_REGISTER,
    message_sv: `Registret (SCB) anger säte ${register}, inte ${typed}. Årsredovisningen ska ange det säte som är registrerat hos Bolagsverket: kontrollera bolagsordningen.`,
    message_en: `The register (SCB) gives the registered office (säte) as ${register}, not ${typed}. The annual report must state the seat registered with Bolagsverket, so check the bolagsordning (articles of association).`,
    registered_office: typed,
    register_registered_office: register,
  }
}

/** The warning among a save's warnings as a client receives them, or null. */
export function findRegisteredOfficeRegisterWarning(warnings: unknown): RegisteredOfficeRegisterWarning | null {
  if (!Array.isArray(warnings)) return null
  for (const warning of warnings as unknown[]) {
    if (!warning || typeof warning !== 'object') continue
    const candidate = warning as Partial<RegisteredOfficeRegisterWarning>
    if (
      candidate.code === REGISTERED_OFFICE_DIFFERS_FROM_REGISTER &&
      typeof candidate.registered_office === 'string' &&
      typeof candidate.register_registered_office === 'string'
    ) {
      return candidate as RegisteredOfficeRegisterWarning
    }
  }
  return null
}
