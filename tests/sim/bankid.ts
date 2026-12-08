/**
 * BankID in the simulated company, faked only at the provider seam: where the
 * tic extension hands BankID to the signing ceremony
 * (lib/signing/bankid-provider.ts). Everything after it runs as it does for a
 * person at the /signera page: the ceremony's checks, the
 * record_signing_signature RPC, the evidence and the trigger that marks the
 * version signed.
 *
 * The person at the phone is named before each signature. The signature
 * carries the text the start asked BankID to show and the payload it asked it
 * to bind, as a real one does, so the ceremony's own binding checks decide.
 */
import { randomUUID } from 'node:crypto'
import type { SupabaseClient } from '@supabase/supabase-js'
import { extensionRegistry } from '@/lib/extensions/registry'
import type { Extension } from '@/lib/extensions/types'
import type { Logger } from '@/lib/logger'
import type { BankIdSignStartInput, BankIdSigningServices } from '@/lib/signing/bankid-provider'
import { pollSignature, resolveSignerByToken, startSignature } from '@/lib/signing/ceremony'

export interface SimBankIdHolder {
  givenName: string
  surname: string
  personalNumber: string
}

const sessions = new Map<string, { input: BankIdSignStartInput; holder: SimBankIdHolder }>()
let atThePhone: SimBankIdHolder | null = null

const base64 = (text: string) => Buffer.from(text, 'utf8').toString('base64')
const digits = (personalNumber: string) => personalNumber.replace(/\D/g, '')

/** Who answers the next BankID start on their phone; null for nobody. */
export function setSimBankIdHolder(holder: SimBankIdHolder | null): void {
  atThePhone = holder
}

export const simBankId: BankIdSigningServices = {
  async startBankIdSignature(input) {
    if (!atThePhone) return { ok: false, code: 'PROVIDER_ERROR' }
    const sessionId = randomUUID()
    sessions.set(sessionId, { input, holder: atThePhone })
    return {
      ok: true,
      data: {
        sessionId,
        autoStartToken: randomUUID(),
        qrStartToken: randomUUID(),
        qrStartSecret: randomUUID(),
        expiresAt: new Date(Date.now() + 180_000).toISOString(),
      },
    }
  },
  async pollBankIdSignature(sessionId) {
    const session = sessions.get(sessionId)
    if (!session) return { ok: true, data: { status: 'gone' } }
    sessions.delete(sessionId)
    const { input, holder } = session
    // An order locked to a personnummer is signed by that person only: anyone else's BankID fails it.
    if (input.personalNumber && digits(input.personalNumber) !== digits(holder.personalNumber)) return { ok: true, data: { status: 'failed', hintCode: null } }
    const xml =
      '<Signature xmlns="http://www.w3.org/2000/09/xmldsig#"><Object><bankIdSignedData>' +
      `<usrVisibleData charset="UTF-8" visible="wysiwys">${base64(input.userVisibleData)}</usrVisibleData>` +
      `<usrNonVisibleData>${base64(input.userNonVisibleData)}</usrNonVisibleData>` +
      '</bankIdSignedData></Object></Signature>'
    return {
      ok: true,
      data: {
        status: 'complete',
        signature: {
          personalNumber: holder.personalNumber,
          givenName: holder.givenName,
          surname: holder.surname,
          name: `${holder.givenName} ${holder.surname}`,
          completedAt: new Date().toISOString(),
          signatureXml: base64(xml),
          ocspResponse: base64('simulated OCSP response'),
        },
      },
    }
  },
  async cancelBankIdSignature(sessionId) {
    sessions.delete(sessionId)
    return { ok: true, data: null }
  },
}

const SWITCHES = {
  NEXT_PUBLIC_BANKID_ENABLED: 'true',
  SIGNING_ENABLED: 'true',
  SIGNING_ARSREDOVISNING_ENABLED: 'true',
}

/** BankID signing switched on, with the simulated provider in tic's place, while `run` runs. */
export async function withSimBankId<T>(run: () => Promise<T>): Promise<T> {
  const before = Object.fromEntries(Object.keys(SWITCHES).map((name) => [name, process.env[name]]))
  Object.assign(process.env, SWITCHES)
  const real = await extensionRegistry.get('tic')
  extensionRegistry.unregister('tic')
  extensionRegistry.register({
    ...(real ?? { id: 'tic', name: 'BankID (simulated)', version: '0' }),
    services: { ...real?.services, ...simBankId },
  } as Extension)
  try {
    return await run()
  } finally {
    extensionRegistry.unregister('tic')
    if (real) extensionRegistry.register(real)
    for (const [name, value] of Object.entries(before)) {
      if (value === undefined) delete process.env[name]
      else process.env[name] = value
    }
  }
}

/** A database refusal is thrown as a plain object: named by its step, so the build says which and why. */
async function step<T>(name: string, run: () => Promise<T>): Promise<T> {
  try {
    return await run()
  } catch (error) {
    throw error instanceof Error ? error : new Error(`${name}: ${JSON.stringify(error)}`)
  }
}

/** The signer opens their link and signs with BankID, as the /signera page drives the ceremony. */
export async function signThroughLink(
  service: SupabaseClient,
  link: string,
  holder: SimBankIdHolder,
  log: Logger,
): Promise<{ completed: boolean }> {
  const token = decodeURIComponent(new URL(link).pathname.split('/').pop() ?? '')
  const opened = await step('opening the link', () => resolveSignerByToken(service, token))
  if (!opened.ok) throw new Error(`the signing link did not open: ${opened.reason}`)
  setSimBankIdHolder(holder)
  try {
    const started = await step('starting BankID', () =>
      startSignature({ service, request: opened.request, signer: opened.signer, log }, { endUserIp: '127.0.0.1', userAgent: 'simulated company' }),
    )
    if (!started.ok) throw new Error(`BankID start refused: ${started.code}`)
    const polling = await step('reopening the link', () => resolveSignerByToken(service, token))
    if (!polling.ok) throw new Error(`the signing link stopped opening: ${polling.reason}`)
    const polled = await step('collecting the signature', () => pollSignature({ service, request: polling.request, signer: polling.signer, log }))
    if (!polled.ok) throw new Error(`BankID signature refused: ${polled.code} ${JSON.stringify(polled.details ?? {})}`)
    if (polled.dryRun) throw new Error('the BankID poll answered a dry run')
    if (polled.data.state !== 'signed') throw new Error(`BankID signature not recorded: ${JSON.stringify(polled.data)}`)
    return { completed: polled.data.completed === true }
  } finally {
    setSimBankIdHolder(null)
  }
}
