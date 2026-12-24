import { parseDecimalInput } from '@/lib/money'
import {
  isRegistrationRate,
  missingRegistrationSlots,
  registrationRates,
  registrationSlots,
  type VatRegistrationAccount,
  type VatRegistrationPurpose,
  type VatRegistrationSlot,
} from './vat-registration-rules'

/**
 * What the settings dialog for a VAT registration holds while it is edited
 * (components/settings/VatRegistrationDialog.tsx), as pure functions: the
 * accounts are one list, and the rows the dialog draws are read from it.
 */

/** One account in the form. An empty number is a row not filled in yet. */
export interface AccountDraft {
  id: string
  account_number: string
  purpose: VatRegistrationPurpose
  rate: number | null
  /** Null on a row the person added: the server gives it the default when nothing else has it. */
  is_default: boolean | null
}

export const slotKey = (slot: VatRegistrationSlot): string => `${slot.purpose}:${slot.rate ?? ''}`

const sameSlot = (a: VatRegistrationSlot, b: VatRegistrationSlot) => a.purpose === b.purpose && a.rate === b.rate

/** "21 9", "21, 9" or "20; 5,5" as rates in percent, the highest first; null when a part is not a rate. */
export function parseRegistrationRates(text: string): number[] | null {
  const parts = text.split(/[\s;%]+|,(?=\s|$)/).filter((part) => part !== '')
  const rates = parts.map(parseDecimalInput)
  if (rates.length === 0 || rates.some((rate) => rate === null || !isRegistrationRate(rate))) return null
  return registrationRates(rates as number[])
}

/** The rates as the field starts with them: "21 5,5". */
export function registrationRatesText(rates: readonly number[], locale: string): string {
  return rates
    .map((rate) => rate.toLocaleString(locale === 'en' ? 'en-US' : 'sv-SE', { maximumFractionDigits: 2 }))
    .join(' ')
}

/**
 * The form's accounts as rows: one per purpose and rate the registration
 * needs an account for, with the account chosen or null for one still to be
 * chosen, then every other account in it (a second one for the same purpose,
 * one for a rate no longer used, one VAT account per rate).
 */
export function accountRows(
  country: string,
  rates: readonly number[],
  drafts: readonly AccountDraft[],
): { needed: Array<{ slot: VatRegistrationSlot; draft: AccountDraft | null }>; others: AccountDraft[] } {
  const filled = drafts.filter((draft) => draft.account_number !== '')
  const missing = missingRegistrationSlots(
    country,
    rates,
    filled.map((draft) => ({ ...draft, is_default: draft.is_default ?? true })),
  )
  const taken = new Set<string>()
  const needed = registrationSlots(country, rates).flatMap((slot) => {
    const draft = drafts.find((candidate) => candidate.is_default === true && sameSlot(candidate, slot)) ?? null
    if (draft) taken.add(draft.id)
    // Filled by the rows below, such as one output VAT account per rate.
    if (!draft && !missing.some((candidate) => sameSlot(candidate, slot))) return []
    return [{ slot, draft }]
  })
  return { needed, others: drafts.filter((draft) => !taken.has(draft.id)) }
}

/** Every use an account can be given in the registration, for a row the person adds. */
export function accountUses(country: string, rates: readonly number[]): VatRegistrationSlot[] {
  return registrationSlots(country, rates).flatMap((slot) => {
    if (slot.purpose === 'input_vat') return [slot, { purpose: 'input_vat_self' as const, rate: null }]
    if ((slot.purpose === 'output_vat' || slot.purpose === 'output_vat_self') && rates.length > 1) {
      return [slot, ...rates.map((rate) => ({ purpose: slot.purpose, rate }))]
    }
    return [slot]
  })
}

/**
 * The accounts with another one placed on its slot's row. The account the
 * registration already had there stays in it, on a row of its own below: what
 * is booked on it is the country's, whichever account new documents take. It
 * leaves only when its row is removed.
 */
export function placeDraft(
  saved: readonly VatRegistrationAccount[],
  drafts: readonly AccountDraft[],
  placed: AccountDraft,
): AccountDraft[] {
  const current = drafts.find((draft) => draft.is_default === true && sameSlot(draft, placed))
  const stays =
    current !== undefined
    && current.account_number !== placed.account_number
    && saved.some((account) => account.account_number === current.account_number)
  return [
    ...drafts.filter(
      (draft) => draft !== current && !(draft.account_number === placed.account_number && sameSlot(draft, placed)),
    ),
    ...(stays ? [{ ...current, is_default: false }] : []),
    placed,
  ]
}

/**
 * The `accounts` of a save: what changed against the accounts the
 * registration has, those taken out first. An account on two rows is sent
 * twice, also when one of the rows has not changed: the save refuses it by
 * name.
 */
export function accountChanges(
  saved: readonly VatRegistrationAccount[],
  drafts: readonly AccountDraft[],
): Array<{ account_number: string; purpose: VatRegistrationPurpose | null; rate?: number | null; is_default?: boolean }> {
  const filled = drafts.filter((draft) => draft.account_number !== '')
  const onTwoRows = (draft: AccountDraft) =>
    filled.some((other) => other !== draft && other.account_number === draft.account_number)
  const removed = saved
    .filter((account) => !filled.some((draft) => draft.account_number === account.account_number))
    .map((account) => ({ account_number: account.account_number, purpose: null }))
  const changed = filled
    .filter(
      (draft) =>
        onTwoRows(draft)
        || !saved.some(
          (account) =>
            account.account_number === draft.account_number
            && sameSlot(account, draft)
            && account.is_default === draft.is_default,
        ),
    )
    .map(({ account_number, purpose, rate, is_default }) => ({
      account_number,
      purpose,
      rate,
      ...(is_default === null ? {} : { is_default }),
    }))
  return [...removed, ...changed]
}
