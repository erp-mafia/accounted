import { ombudAppointment } from '@/lib/skatteverket/ombud-appointment'
import type { SkatteverketOmbudServices } from '@/lib/skatteverket/ombud-access'
import { getConnection, getConnectionsOrThrow } from './lib/connection-store'
import { currentSkvEnvironment, hasOmbudReadAccessOrThrow, isSystemReadActive } from './lib/resolve-auth'

/**
 * What core asks this extension while a page renders: the ombud state, for
 * the surfaces (Hem, the reconnect notice, onboarding) that must stop asking
 * for BankID once reads run on the ombud grant. Contract in
 * lib/skatteverket/ombud-access.ts.
 *
 * Named in manifest.json as "pageServices", so it loads with the page and not
 * with the extension: import the modules that answer, never `./index`.
 */
export const pageServices = {
  isOmbudEnabled: async () => isSystemReadActive(),
  hasOmbudReadAccess: hasOmbudReadAccessOrThrow,
  getOmbudAppointment: async (companyId) =>
    ombudAppointment(await getConnection(companyId, currentSkvEnvironment())),
  getOmbudAppointments: async (companyIds) => {
    const rows = await getConnectionsOrThrow(companyIds, currentSkvEnvironment())
    return new Map(companyIds.map((companyId) => [companyId, ombudAppointment(rows.get(companyId) ?? null)]))
  },
} satisfies SkatteverketOmbudServices
