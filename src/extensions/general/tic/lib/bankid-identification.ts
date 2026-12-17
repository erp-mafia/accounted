/**
 * The TIC side of a BankID identification without an account (contract:
 * lib/auth/bankid-identification.ts): an auth session, then the CompanyRoles
 * enrichment for it, the same register read the BankID login makes, kept in
 * memory and handed to the caller. Nothing is stored here.
 *
 * TIC hands a completed session's result out at most twice (#2471), so the
 * poll that sees the session complete takes the person from the poll itself
 * or collects once, and asks for the roles in the same call. A roles read that
 * fails leaves `companyRoles` null: the person is still identified.
 */
import { createLogger } from '@/lib/logger'
import { ownCompanyRoles } from '@/lib/company-lookup/own-firm'
import type {
  BankIdIdentificationServices,
  BankIdIdentified,
  BankIdIdentifyPoll,
  BankIdIdentifyResult,
  BankIdIdentifyStartInput,
  BankIdIdentifyStarted,
} from '@/lib/auth/bankid-identification'
import {
  cancelBankIdSession,
  collectBankIdResult,
  fetchEnrichmentData,
  pollBankIdSession,
  requestEnrichment,
  startBankIdAuth,
} from './bankid-client'
import type { BankIdUser, CompanyRole } from './bankid-types'
import { isGoneError, openPollAnswer, ticFailure } from './bankid-session-answers'
import { TICAPIError } from './tic-types'

const log = createLogger('tic-bankid-identification')

/**
 * The person's register roles for a completed session, or null when TIC could
 * not read them. Only CompanyRoles is asked for: nothing of SPAR is needed.
 * Another person's sole-trader firm is dropped (ownCompanyRoles), as the login
 * does.
 */
async function readCompanyRoles(sessionId: string, personalNumber: string): Promise<unknown[] | null> {
  try {
    const enrichment = await requestEnrichment(sessionId, ['CompanyRoles'])
    const status = String(enrichment.status ?? '').toLowerCase()
    const completed = status === 'completed' || status === 'partiallycompleted'
    const rolesRead = enrichment.completedTypes?.includes('CompanyRoles') ?? status === 'completed'
    if (!completed || !rolesRead || !enrichment.secureUrl) {
      log.warn('identification roles not usable', { status: enrichment.status, completedTypes: enrichment.completedTypes })
      return null
    }
    const data = await fetchEnrichmentData(enrichment.secureUrl)
    const roles = (data.companyRoles ?? []) as CompanyRole[]
    return ownCompanyRoles(roles, personalNumber)
  } catch (error) {
    log.warn('identification roles read failed', {
      statusCode: error instanceof TICAPIError ? error.statusCode : undefined,
      code: error instanceof TICAPIError ? error.code : undefined,
    })
    return null
  }
}

async function identified(sessionId: string, user: BankIdUser): Promise<BankIdIdentified> {
  return {
    personalNumber: user.personalNumber,
    givenName: user.givenName,
    surname: user.surname,
    companyRoles: await readCompanyRoles(sessionId, user.personalNumber),
  }
}

export async function startBankIdIdentification(input: BankIdIdentifyStartInput): Promise<BankIdIdentifyResult<BankIdIdentifyStarted>> {
  try {
    const session = await startBankIdAuth(input.endUserIp, input.userAgent)
    return {
      ok: true,
      data: {
        sessionId: session.sessionId,
        autoStartToken: session.autoStartToken,
        qrStartToken: session.qrStartToken,
        qrStartSecret: session.qrStartSecret,
      },
    }
  } catch (error) {
    return ticFailure(error)
  }
}

export async function pollBankIdIdentification(sessionId: string): Promise<BankIdIdentifyResult<BankIdIdentifyPoll>> {
  try {
    const poll = await pollBankIdSession(sessionId)
    const open = openPollAnswer(poll)
    if (open) return { ok: true, data: open }
    if (poll.user?.personalNumber) return { ok: true, data: { status: 'complete', identity: await identified(sessionId, poll.user) } }
    const collect = await collectBankIdResult(sessionId)
    if (collect.status === 'complete' && collect.user?.personalNumber) {
      return { ok: true, data: { status: 'complete', identity: await identified(sessionId, collect.user) } }
    }
    return { ok: true, data: { status: 'gone' } }
  } catch (error) {
    if (isGoneError(error)) return { ok: true, data: { status: 'gone' } }
    return ticFailure(error)
  }
}

export async function cancelBankIdIdentification(sessionId: string): Promise<BankIdIdentifyResult<null>> {
  try {
    await cancelBankIdSession(sessionId)
    return { ok: true, data: null }
  } catch (error) {
    if (isGoneError(error)) return { ok: true, data: null }
    return ticFailure(error)
  }
}

export const bankIdIdentificationServices: BankIdIdentificationServices = {
  startBankIdIdentification,
  pollBankIdIdentification,
  cancelBankIdIdentification,
}
