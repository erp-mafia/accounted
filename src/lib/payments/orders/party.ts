/**
 * Who pays and who signs: the PaymentPartyContext every provider call needs.
 * The signer's personnummer comes from lib/auth/bankid-signer.ts and is never
 * stored on the order or logged. A call to payments that already exist at the
 * bank sends the number they were created with (payment_batch_psus,
 * lib/auth/resource-psu.ts): several banks require the same PSU-ID on every
 * later call to a payment, its status in a decoupled flow included.
 * Otherwise the number the person typed leads, then the number on file for
 * the acting person.
 *
 * One installation differs (ownerSignsAccount): a self-hosted one that pays
 * through a connector key. The connector service holds such a key to a
 * company list and reaches a private bank agreement only with the BankID of
 * the person the listed number belongs to, so a sole trader's private
 * agreement is signed by its owner alone
 * (lib/bank-feed/private-account-holder.ts, readAccountOwner). There, for
 * anyone but another signatory and with nothing kept for the signing:
 *   - nothing typed: the server names the owner, since whoever prepared the
 *     payment may be someone else (issue #4875). Their twelve digits are the
 *     acting person's own number on file when its ten digits are the
 *     owner's, else the stored number as written (its stated century, or the
 *     usual guess);
 *   - a typed number whose ten digits are the owner's is taken as typed (the
 *     person knows the century), and is never remembered as the acting
 *     person's own (typedIsOwner, lib/payments/orders/signing.ts);
 *   - a typed number that is not the owner's is refused here, before
 *     anything is written or created at the bank;
 *   - an owner that cannot be read refuses a signing up front, with what to
 *     check, and a failed read is an error to try again. A call that starts
 *     no signing (a cancel, a status read) keeps the order above instead.
 * A signing start or restart there also says whether the screen should tell
 * that the owner's BankID completes it (holderSigns). Hosted, where a person
 * with a number on file is the one at the screen and the bank may take them
 * for an account that is not the owner's alone, keeps the order above.
 */

import { normalizeSignerPersonalNumber, signerPersonalNumberOnFile } from '@/lib/auth/bankid-signer'
import { companyOrgNumber } from '@/lib/company/org-number'
import { storedBatchPsu, storedBatchSigner, type StoredBatchSigner } from '@/lib/auth/resource-psu'
import type { OperationContext, OperationOutcome } from '@/lib/operations/types'
import { readAccountOwner } from '@/lib/bank-feed/private-account-holder'
import { psuAuthoriserIdFor } from '@/lib/bank-feed/psu-authoriser'
import { paymentsConnectorMode } from '@/lib/connect/instance/upstreams'
import { isSelfHosted } from '@/lib/env/public-flags'
import { sameOrgNumber } from '@/lib/invariants/org-number'
import type { PaymentPartyContext } from '@/lib/payments/initiation/provider'
import { paymentAccountContext, type DebtorSnapshot } from './debtor'

export interface SignerInput {
  /** Typed in the signing dialog; used when the person has no BankID login on file. */
  personalNumber: string | null
  ipAddress: string | null
  userAgent: string | null
  /**
   * Whether the number on file for the context's user may stand in when none
   * was typed, and be remembered for them after a signing start. True (the
   * default) for a session: the person signs for themselves. False on the
   * payment signing link (lib/payments/orders/signing-link-route.ts): the
   * context's user is the sender, whose number must never name the
   * firmatecknare's BankID, and the firmatecknare's number is never kept.
   * There only a typed number names the signer: the owner of a private
   * agreement is not named in its place either.
   */
  lookupOnFile?: boolean
  /** Typed in the signing dialog for Nordea Corporate Netbank; sent with a Nordea signing only, never stored. */
  psuAuthoriserId?: string | null
}

/**
 * Whether a payment from an account in this context is signed by the
 * company's owner alone: a private agreement, on a self-hosted installation
 * that pays through a connector key (the header). The payment route's own
 * predicate says the key; hosted pays through its own key too, so whether the
 * installation is self-hosted decides.
 */
export function ownerSignsAccount(accountContext: 'corporate' | 'private'): boolean {
  return accountContext === 'private' && isSelfHosted() && paymentsConnectorMode() !== null
}

const OWNER_UNREAD = "payment party: the company's number and legal form could not be read, so the account's owner is not known"

export async function buildPartyContext(
  ctx: OperationContext,
  order: { debtor_snapshot: DebtorSnapshot },
  signer: SignerInput,
  options: {
    requireSigner?: boolean
    /** The signing whose payments the call reaches: the PSU-ID they were created with leads, before the typed number or the one on file. */
    batchId?: string | null
    /**
     * No person's request is behind the call (an agent's cancel): the IP
     * address the signing was started from stands in for the person's, as on
     * the status sync's reads (payment_batch_psus). Never a guessed address.
     */
    unattended?: boolean
    /**
     * The call is another signatory's own signing of payments that wait for a
     * second signature, or the party of those payments around it: the bank
     * waits for that person's BankID, so their number goes, typed or on
     * file, and the owner of a private agreement is never named or checked.
     */
    otherSignatory?: boolean
  } = {},
): Promise<
  | {
      ok: true
      ctx: PaymentPartyContext
      storedPsu: boolean
      /**
       * On a signing start or restart that no number was typed for: the bank
       * waits for the owner of a private agreement (named here, or the number
       * the payments were kept with), so the screen says whose BankID
       * completes the signing. False everywhere else.
       */
      holderSigns: boolean
      /** The typed number is the owner's (its ten digits): it is never remembered as the acting person's own. */
      typedIsOwner: boolean
    }
  | { ok: false; outcome: OperationOutcome<never> }
> {
  const orgNumber = await companyOrgNumber(ctx.supabase, ctx.companyId)
  if (!orgNumber) return { ok: false, outcome: { ok: false, code: 'PAYMENT_ORG_NUMBER_MISSING', details: { field: 'org_number', reason: 'missing' } } }

  const typed = normalizeSignerPersonalNumber(signer.personalNumber)
  if (signer.personalNumber && !typed) {
    return { ok: false, outcome: { ok: false, code: 'PAYMENT_SIGNER_PERSONAL_NUMBER_REQUIRED', details: { reason: 'invalid' } } }
  }
  const kept: StoredBatchSigner | null = !options.batchId
    ? null
    : options.unattended
      ? await storedBatchSigner(options.batchId)
      : { psuId: await storedBatchPsu(options.batchId), ipAddress: null }
  const stored = kept?.psuId ?? null
  const accountContext = paymentAccountContext(order.debtor_snapshot.psu_type)
  const ownNumberStandsIn = signer.lookupOnFile !== false
  // The acting person's own number on file, read at most once.
  let own: string | null | undefined
  const ownNumber = async (): Promise<string | null> => {
    if (own === undefined) own = ownNumberStandsIn ? await signerPersonalNumberOnFile(ctx.userId) : null
    return own
  }

  const ownerMode = !options.otherSignatory && ownerSignsAccount(accountContext)
  let named = typed
  let owner: string | null = null
  let typedIsOwner = false
  // Nothing is read when a number was kept for the signing, or on the signing
  // link without a typed number: there only a typed number names anyone.
  if (ownerMode && !stored && (typed || ownNumberStandsIn)) {
    const answer = await readAccountOwner(ctx.supabase, ctx.companyId)
    // A signing that would reach the service only to be refused there, and
    // fail its orders for good, is refused here. A call that starts no signing
    // goes on in the order above.
    if (!answer.read) {
      ctx.log.warn(OWNER_UNREAD)
      if (options.requireSigner) return { ok: false, outcome: { ok: false, code: 'TRANSIENT_ERROR' } }
    } else if (answer.owner === null) {
      if (options.requireSigner) return { ok: false, outcome: { ok: false, code: 'PAYMENT_PRIVATE_ACCOUNT_OWNER_UNKNOWN', details: { reason: answer.reason } } }
    } else {
      owner = answer.owner
      if (typed) {
        // The ten digits decide; the person who typed it knows the century.
        if (!sameOrgNumber(typed, owner)) return { ok: false, outcome: { ok: false, code: 'PAYMENT_SIGNER_NOT_ACCOUNT_HOLDER' } }
        typedIsOwner = true
      } else {
        const mine = await ownNumber()
        named = mine && sameOrgNumber(mine, owner) ? mine : owner
      }
    }
  }
  const personalNumber = stored ?? named ?? (await ownNumber())
  if (options.requireSigner && !personalNumber) {
    return { ok: false, outcome: { ok: false, code: 'PAYMENT_SIGNER_PERSONAL_NUMBER_REQUIRED' } }
  }
  const authoriser = psuAuthoriserIdFor(order.debtor_snapshot.bic, signer.psuAuthoriserId)
  if (!authoriser.ok) return { ok: false, outcome: { ok: false, code: 'VALIDATION_ERROR', details: { field: 'psu_authoriser_id', reason: 'invalid' } } }

  // Whether the screen says that the owner's BankID completes the signing: a
  // start or restart (requireSigner) that no number was typed for, in a
  // session, whose signer is the owner, named above or the number the
  // payments were kept with (a signing reopened later).
  let holderSigns = false
  if (ownerMode && options.requireSigner && !typed && ownNumberStandsIn && personalNumber) {
    if (stored) {
      const answer = await readAccountOwner(ctx.supabase, ctx.companyId)
      // The kept number signs either way: a failed read only leaves the screen untold.
      if (!answer.read) ctx.log.warn(OWNER_UNREAD)
      owner = answer.read ? answer.owner : null
    }
    holderSigns = owner !== null && sameOrgNumber(owner, personalNumber)
  }

  return {
    ok: true,
    storedPsu: stored !== null,
    holderSigns,
    typedIsOwner,
    ctx: {
      companyId: ctx.companyId,
      companyOrgNumber: orgNumber,
      accountContext,
      debtorBic: order.debtor_snapshot.bic,
      affiliatedAspspId: order.debtor_snapshot.affiliated_aspsp_id ?? null,
      signerPersonalNumber: personalNumber,
      psuIpAddress: signer.ipAddress ?? kept?.ipAddress ?? null,
      psuUserAgent: signer.userAgent,
      ...(authoriser.value ? { psuAuthoriserId: authoriser.value } : {}),
    },
  }
}
