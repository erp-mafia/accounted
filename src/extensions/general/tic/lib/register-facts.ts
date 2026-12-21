import type { RegisterFacts, RegisterFactsOutcome, RegisterPerson } from '@/lib/company-lookup/register-facts'
import { stripPersonalNumbersDeep } from '@/lib/invariants/personal-number-strip'
import { toTicCallPurpose } from '@/lib/tic-budget/budget'
import { isLensDocumentInactive, isLensFirmRegistrationLapsed } from './lens-status'
import { lensRegistrationToOrgNumber, pickCompanyName, unavailableReason } from './lookup'
import { getBeneficialOwners, getCompanyStatus, getRepresentatives, searchCompanyByOrgNumber } from './tic-client'
import type { TicCallContext } from '@/lib/tic-budget/budget'
import {
  TICAPIError,
  type TICBeneficialOwnerNotificationRaw,
  type TICCompanyDocument,
  type TICCompanyPerson,
  type TICCompanyStatusEntry,
  type TICRepresentatives,
} from './tic-types'

/** The newest of the notifications, by the day it was made. */
export function latestNotification(notifications: readonly TICBeneficialOwnerNotificationRaw[]): TICBeneficialOwnerNotificationRaw | null {
  return [...notifications].sort((a, b) => (b.notificationDate ?? '').localeCompare(a.notificationDate ?? ''))[0] ?? null
}

type RawOwner = NonNullable<TICBeneficialOwnerNotificationRaw['bolagsverket_BeneficialOwner']>[number]

/** A beneficial owner's name as the register holds it; '' when it holds none. */
export function beneficialOwnerName(owner: RawOwner): string {
  const parts = [owner.firstName, owner.middleName, owner.lastName].map((p) => (p ?? '').trim()).filter((p) => p.length > 0)
  return parts.length > 0 ? parts.join(' ') : (owner.fallbackName ?? '').trim()
}

/**
 * The company's board and management from Lens. A sole trader struck off at
 * Bolagsverket has nobody registered there today: the innehavare Lens keeps
 * is former (isLensFirmRegistrationLapsed), so nothing is asked or paid for,
 * and a refetch has no unanswered section to fill from an older snapshot.
 */
export function representativesInForce(
  doc: Pick<TICCompanyDocument, 'companyId' | 'isCeased' | 'legalEntityType' | 'registrationNumber'>,
  ctx: TicCallContext,
): Promise<TICRepresentatives | null> {
  return isLensFirmRegistrationLapsed(doc) ? Promise.resolve(null) : getRepresentatives(doc.companyId, ctx)
}

/**
 * The company's registered business (verksamhetsföremål, from Bolagsverket).
 * Lens keeps a struck-off sole trader's as it keeps the innehavare: former.
 */
export function purposeInForce(
  doc: Pick<TICCompanyDocument, 'isCeased' | 'legalEntityType' | 'registrationNumber' | 'mostRecentPurpose'>,
): string | null {
  return isLensFirmRegistrationLapsed(doc) ? null : doc.mostRecentPurpose?.trim() || null
}

/** The positions held now: no end, or one still to come. */
export function currentPositions(people: readonly TICCompanyPerson[], nowIso: string): TICCompanyPerson[] {
  return people.filter((p) => !p.positionEnd || p.positionEnd > nowIso)
}

const day = (value: string | null | undefined): string | null => (value && /^\d{4}-\d{2}-\d{2}/.test(value) ? value.slice(0, 10) : null)

/** One entry per person or firm, with every position it holds, in the register's order. */
function peopleOf(rows: readonly TICCompanyPerson[], nowIso: string): RegisterPerson[] {
  const byName = new Map<string, RegisterPerson>()
  for (const row of currentPositions(rows, nowIso)) {
    const name = (row.roleByPersonName ?? row.roleByCompanyName ?? '').trim()
    const role = (row.positionDescription ?? row.positionType ?? '').trim()
    if (!name) continue
    const entry = byName.get(name) ?? { name, roles: [] }
    if (role && !entry.roles.includes(role)) entry.roles.push(role)
    byName.set(name, entry)
  }
  return [...byName.values()]
}

/** The entries the register marks red or yellow, newest first, each text once. */
function remarksOf(rows: readonly TICCompanyStatusEntry[]): NonNullable<RegisterFacts['remarks']> {
  const seen = new Set<string>()
  return rows
    .filter((s) => s.statusColor === 'red' || s.statusColor === 'yellow')
    .sort((a, b) => (b.statusDate ?? '').localeCompare(a.statusDate ?? ''))
    .flatMap((s) => {
      const text = (s.companyStatusDescription?.name_SE ?? s.statusDescription ?? '').trim()
      if (!text || seen.has(text)) return []
      seen.add(text)
      return [{ text, date: day(s.statusDate) }]
    })
}

/**
 * The register's answers as core keeps them. The notification in force is the
 * newest one, also when it names nobody (the company has said it has no
 * beneficial owner): an older one's owners are never shown as today's.
 * Built field by field, so a personnummer the register sends beside a name
 * stays here, and one written into a free text is replaced.
 */
export function mapRegisterFacts(
  doc: TICCompanyDocument,
  answers: {
    people: readonly TICCompanyPerson[] | null
    statuses: readonly TICCompanyStatusEntry[] | null
    notifications: readonly TICBeneficialOwnerNotificationRaw[]
  },
  orgNumber: string,
  nowIso: string = new Date().toISOString(),
): RegisterFacts {
  const inForce = latestNotification(answers.notifications)
  return stripPersonalNumbersDeep<RegisterFacts>({
    name: pickCompanyName(doc),
    org_number: lensRegistrationToOrgNumber(doc.registrationNumber) ?? orgNumber,
    active: !isLensDocumentInactive(doc),
    business: purposeInForce(doc),
    signatories: doc.mostRecentSignatory?.signatureDescription?.trim() || null,
    remarks: answers.statuses ? remarksOf(answers.statuses) : null,
    people: answers.people ? peopleOf(answers.people, nowIso) : null,
    beneficial_owners: {
      statement: inForce?.statusDescription?.trim() || null,
      registered_on: day(inForce?.fromDate) ?? day(inForce?.notificationDate),
      owners: (inForce?.bolagsverket_BeneficialOwner ?? []).flatMap((o) => {
        const name = beneficialOwnerName(o)
        return name ? [{ name, extent: o.extentDescription?.trim() || null }] : []
      }),
    },
  })
}

/**
 * The facts as core asks for them (REGISTER_FACTS_SERVICE): the search
 * document and three detail calls. The board or the status may fail and leave
 * its part null; without the beneficial owners there is no answer. The
 * register's own failures, a spent budget among them, are `unavailable` with
 * the reason, never a throw.
 */
export async function fetchRegisterFactsOutcome(
  orgNumber: string,
  charge: { purpose?: unknown } = {},
): Promise<RegisterFactsOutcome> {
  const ctx = { purpose: toTicCallPurpose(charge.purpose) }
  try {
    const doc = await searchCompanyByOrgNumber(orgNumber, ctx)
    if (!doc) return { status: 'not_found' }
    // First and alone: when it fails, the other two calls are not spent.
    const owners = await getBeneficialOwners(doc.companyId, ctx)
    const [people, statuses] = await Promise.allSettled([representativesInForce(doc, ctx), getCompanyStatus(doc.companyId, ctx)])
    return {
      status: 'found',
      facts: mapRegisterFacts(
        doc,
        {
          people: people.status === 'fulfilled' ? (people.value?.representatives ?? []) : null,
          statuses: statuses.status === 'fulfilled' ? (statuses.value ?? []) : null,
          notifications: Array.isArray(owners) ? owners : [],
        },
        orgNumber,
      ),
    }
  } catch (error) {
    if (error instanceof TICAPIError) return { status: 'unavailable', reason: unavailableReason(error.code) }
    throw error
  }
}
