import type { SupabaseClient } from '@supabase/supabase-js'
import { createLogger } from '@/lib/logger'
import { switchStateFor, type CompanySwitchState, type SwitchConnection } from '@/lib/bank-feed/switch-campaign'
import { BANK_FILE_IMPORT_PATH, switchLinkFor } from '@/lib/bank-feed/switch-link'
import { BANK_SWITCH_HEADING } from './prompt'

const log = createLogger('agent.support')

function bankNames(connections: readonly SwitchConnection[]): string {
  const names = [...new Set(connections.map((c) => c.bank_name.trim()).filter((name) => name.length > 0))]
  return names.length > 0 ? names.join(', ') : 'en bank utan namn'
}

/**
 * Where the company stands in the switch from Enable Banking to Open
 * Payments, as lines for the support assistant's user turn: when the old
 * connection stops (or that it has stopped), which banks are switched and
 * where, and which go on as a file import. The same state the Att göra row,
 * the notice line and Kopplingar read (switchStateFor), with the same action
 * names. Null when there is nothing to say: the campaign is off, the company
 * is not admitted, or nothing is left to switch.
 */
export function bankSwitchLines(state: CompanySwitchState | null): string | null {
  if (!state || state.state === 'done') return null
  const lines = [`${BANK_SWITCH_HEADING}:`]
  lines.push(
    state.passed
      ? `- Den gamla bankkopplingen (Enable Banking) upphörde efter ${state.deadline}. Sedan dess hämtar den inga transaktioner, och en synkning genom den nekas.`
      : `- Den gamla bankkopplingen (Enable Banking) upphör efter ${state.deadline}. Därefter hämtar den inga transaktioner.`,
  )
  if (state.pending.length > 0) {
    lines.push(
      `- Byts till ny koppling med BankID under Inställningar → Källor → Bank: ${bankNames(state.pending)}. Länk: [Byt till ny koppling](${switchLinkFor(state)}).`,
    )
  }
  if (state.uncovered.length > 0) {
    lines.push(
      `- Nås inte av den nya kopplingen: ${bankNames(state.uncovered)}. Kontoutdrag därifrån importeras som fil. Länk: [Importera fil](${BANK_FILE_IMPORT_PATH}).`,
    )
  }
  return lines.join('\n')
}

/** The lines for one company, or null when there is nothing to say or the state cannot be read (the answer goes on without it). */
export async function loadBankSwitchLines(supabase: SupabaseClient, companyId: string): Promise<string | null> {
  try {
    return bankSwitchLines(await switchStateFor({ supabase, companyId }))
  } catch (err) {
    log.warn('bank switch state unavailable', { companyId, error: err instanceof Error ? err.message : String(err) })
    return null
  }
}
