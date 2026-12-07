/**
 * BOLAGET_COMPANY_IDS: the Bolaget registers (aktiebok, roles over time,
 * firmateckning, verkliga huvudmän) and their pages, API and MCP doors.
 * Unset = nobody, until the operators flip it.
 *
 * It rolls out per company, like SIGNING_ENABLED and ARKIV_COMPANY_IDS:
 * `*` opens it for every company, a comma-separated list of company ids for
 * those only. Every Bolaget wave reads this one variable, so the registers,
 * the meetings and the capital events switch on together.
 *
 * BOLAGET_REGISTERS_COMPANY_IDS, read the same way, opens the registers
 * alone (aktiebok, styrelse och firmateckning, verkliga huvudmän) for the
 * companies it names: the meetings, the capital events and the owner tax
 * stay on BOLAGET_COMPANY_IDS. A company in either list has the registers.
 *
 * Both also open for a company with an enabled row in company_features
 * (keys `bolaget` and `bolaget_registers`, lib/company-features), which
 * operators flip without a deploy.
 *
 * What the switch never stops: the rows already written. The aktiebok is a
 * statutory register (ABL 5:3): switching the surfaces off hides them, it
 * does not delete or change an entry.
 */
import { companyFeatureOn, companyFeatureRollout } from '@/lib/company-features/rollout'

type Env = Record<string, string | undefined>

export type BolagetRollout = 'all' | readonly string[]

/** The companies in the rollout: `'all'` for `*`, else the listed ids and the table's (lowercased, each once). */
export function bolagetRollout(env: Env = process.env): BolagetRollout {
  return companyFeatureRollout('bolaget', env)
}

/** The companies that have the registers alone (BOLAGET_REGISTERS_COMPANY_IDS), read like the rollout. */
export function bolagetRegistersRollout(env: Env = process.env): BolagetRollout {
  return companyFeatureRollout('bolaget_registers', env)
}

/** Whether the Bolaget registers are switched on for this company. */
export function isBolagetEnabled(companyId: string | null | undefined, env: Env = process.env): boolean {
  return companyFeatureOn('bolaget', companyId, env)
}

/**
 * Whether the registers (aktiebok, styrelse och firmateckning, verkliga
 * huvudmän) are switched on for this company: by the registers' own list or
 * by the whole rollout.
 */
export function isBolagetRegistersEnabled(companyId: string | null | undefined, env: Env = process.env): boolean {
  return companyFeatureOn('bolaget_registers', companyId, env) || companyFeatureOn('bolaget', companyId, env)
}

/** Whether either list names any company: the register operations exist only then. */
export function bolagetRegistersConfigured(env: Env = process.env): boolean {
  const named = (rollout: BolagetRollout) => rollout === 'all' || rollout.length > 0
  return named(bolagetRegistersRollout(env)) || named(bolagetRollout(env))
}
