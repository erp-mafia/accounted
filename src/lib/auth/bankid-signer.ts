/**
 * The person who signs at a bank with BankID: a payment (lib/payments/orders)
 * today, and the bank consents of the connection layer when they land.
 *
 * The bank needs the signer's personnummer to know whose BankID to expect. It
 * comes from the person's own BankID login (bankid_identities) when they have
 * one, else from the number they typed once in this company and the bank
 * accepted (company_payment_signers, remembered after the first successful
 * signing start), else from what they type now. It is never stored on an order
 * or a connection, and never logged.
 *
 * The remembered number is kept per person and company (#4960): whoever
 * prepares the payments may have typed the number of the person who signs
 * beside them, and that person has nothing to do with the other companies.
 */

import { decryptStoredPersonalNumber, encryptPersonalNumberForStorage } from '@/lib/auth/bankid'
import { expandPersonnummerTo12, validatePersonnummer } from '@/lib/salary/personnummer-format'
import { createServiceClient } from '@/lib/supabase/server'
import { createLogger } from '@/lib/logger'
import { toError } from '@/lib/errors/to-error'

// Never given a personnummer: only the user id and the failure.
const log = createLogger('auth/bankid-signer')

/** A personnummer as the 12 digits (YYYYMMDDNNNN) a bank expects, or null when it is not a valid one. */
export function normalizeSignerPersonalNumber(raw: string | null | undefined): string | null {
  if (!raw) return null
  const full = expandPersonnummerTo12(raw)
  return full && validatePersonnummer(full).valid ? full : null
}

/**
 * The personnummer from the person's BankID login, or null when they have
 * none. A failed read is null too, logged: every caller then asks for more,
 * never less (a payment asks for the number, a member-locked signature is
 * refused as SIGNING_SIGNER_MISMATCH).
 */
export async function signerPersonalNumberFromBankIdLogin(userId: string): Promise<string | null> {
  try {
    const { data, error } = await createServiceClient()
      .from('bankid_identities')
      .select('personal_number_enc')
      .eq('user_id', userId)
      .maybeSingle()
    if (error) throw error
    const stored = (data as { personal_number_enc?: unknown } | null)?.personal_number_enc
    if (!stored) return null
    return normalizeSignerPersonalNumber(decryptStoredPersonalNumber(stored as string))
  } catch (err) {
    log.warn('signer personnummer from the BankID login not read', toError(err), { userId })
    return null
  }
}

/** The personnummer the person signed with in this company before and the bank accepted, or null. A failed read is null too, logged: the payment then asks for the number. */
export async function rememberedSignerPersonalNumber(userId: string, companyId: string): Promise<string | null> {
  try {
    const { data, error } = await createServiceClient()
      .from('company_payment_signers')
      .select('personal_number_enc')
      .eq('company_id', companyId)
      .eq('user_id', userId)
      .maybeSingle()
    if (error) throw error
    const stored = (data as { personal_number_enc?: unknown } | null)?.personal_number_enc
    if (!stored) return null
    return normalizeSignerPersonalNumber(decryptStoredPersonalNumber(stored as string))
  } catch (err) {
    log.warn('remembered signer personnummer not read', toError(err), { userId, companyId })
    return null
  }
}

/** The signer's personnummer on file: the BankID login first, else the one remembered in this company. */
export async function signerPersonalNumberOnFile(userId: string, companyId: string): Promise<string | null> {
  return (await signerPersonalNumberFromBankIdLogin(userId)) ?? (await rememberedSignerPersonalNumber(userId, companyId))
}

/**
 * Whether the person has a BankID login on file. Throws when it cannot be
 * read: a signing request locks a member's signature to their BankID login
 * when they have one (lib/signing/requests.ts), and a failed read taken as
 * "no login" would leave that signature unlocked.
 */
export async function hasBankIdLogin(userId: string): Promise<boolean> {
  const { data, error } = await createServiceClient().from('bankid_identities').select('user_id').eq('user_id', userId).maybeSingle()
  if (error) throw error
  return Boolean(data)
}

/**
 * Where the signer's number on file comes from: the person's own BankID login,
 * or the number typed and remembered in this company, which may be somebody
 * else's. Null when there is none and signing needs a typed one. For display
 * (signer_known, signer_remembered): a failed read is null, logged, and the
 * person is asked for the number the bank then checks.
 */
export async function signerSourceOnFile(userId: string, companyId: string): Promise<'bankid_login' | 'remembered' | null> {
  try {
    if (await hasBankIdLogin(userId)) return 'bankid_login'
    const { data, error } = await createServiceClient()
      .from('company_payment_signers')
      .select('user_id')
      .eq('company_id', companyId)
      .eq('user_id', userId)
      .maybeSingle()
    if (error) throw error
    return data ? 'remembered' : null
  } catch (err) {
    log.warn('whether a signer is on file was not read; asking for the number', toError(err), { userId, companyId })
    return null
  }
}

/**
 * Remember the number the person typed, once the bank accepted a signing start
 * with it: the next payment in this company asks for nothing. Encrypted like
 * the BankID login.
 *
 * The latest typed number is the one kept: the first may have been somebody
 * else's, and a remembered number is offered with a way to type another one,
 * never used without the person choosing it. A person with a BankID login
 * signs with that, so what they type is somebody else's and is not kept.
 */
export async function rememberSignerPersonalNumber(userId: string, companyId: string, personalNumber: string): Promise<void> {
  const normalized = normalizeSignerPersonalNumber(personalNumber)
  if (!normalized) return
  if (await hasBankIdLogin(userId)) return
  const { error } = await createServiceClient()
    .from('company_payment_signers')
    .upsert(
      { company_id: companyId, user_id: userId, personal_number_enc: encryptPersonalNumberForStorage(normalized) },
      { onConflict: 'company_id,user_id' },
    )
  if (error) throw error
}
