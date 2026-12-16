/**
 * What a Kivra row says under itself when the mailbox could not be connected,
 * and what the person can do about it there.
 *
 * Only a firmatecknare may connect the company's Kivra mailbox, and the proof
 * is the register roles their own BankID brings (kivraOwnershipRefusal in
 * lib/digital-mailboxes/connect.ts). When that proof is what is missing, the
 * row asks for BankID itself and then connects again. Every other refusal is
 * the server's own sentence, which says who can connect instead.
 *
 * Pure: the row asks and renders, this decides. Who may connect is decided on
 * the server alone, at every connect.
 */
import type { KivraOwnershipRefusal } from '@/lib/digital-mailboxes/connect'

/** The connect was refused because no BankID login has shown the person's roles yet. */
const ROLES_UNREAD = 'DIGITAL_MAILBOX_SIGNATORY_BANKID_REQUIRED' satisfies KivraOwnershipRefusal

/**
 * bankid: BankID is what is missing, offered in the row; `why` says what came
 * before (nothing yet, an attempt that did not go through, BankID not
 * answering, another BankID than the one the account has). checking: BankID is done and the connect
 * runs again. register_late: the roles had still not arrived when it stopped
 * asking. other_account: the BankID belongs to another account. refused: the
 * server's sentence.
 */
export type KivraNotice =
  | { kind: 'bankid'; why: 'needed' | 'failed' | 'unavailable' | 'other_bankid' }
  | { kind: 'checking' }
  | { kind: 'register_late' }
  | { kind: 'other_account' }
  | { kind: 'refused'; message: string }

/** The notice for a refused connect. `canBankId`: this deployment has BankID; `afterBankId`: the person has just used it. */
export function kivraRefusalNotice(
  refusal: { code: string | null; message: string },
  { canBankId, afterBankId }: { canBankId: boolean; afterBankId: boolean },
): KivraNotice {
  if (refusal.code !== ROLES_UNREAD || !canBankId) return { kind: 'refused', message: refusal.message }
  return afterBankId ? { kind: 'register_late' } : { kind: 'bankid', why: 'needed' }
}

/** The notice once the BankID step has ended, from its error (none: it went through). */
export function kivraBankIdNotice(error: string | undefined): KivraNotice {
  if (!error) return { kind: 'checking' }
  if (error === 'already_linked') return { kind: 'other_account' }
  if (error === 'other_bankid_linked') return { kind: 'bankid', why: 'other_bankid' }
  return { kind: 'bankid', why: error === 'service_unavailable' ? 'unavailable' : 'failed' }
}

/** The pauses between the connects after BankID: the answer to BankID waits three seconds for the roles, and a slow read ends after it. */
export const KIVRA_ROLES_WAITS_MS: readonly number[] = [2_000, 4_000, 6_000]

/** What a connect came to: the answer, or the refusal's code and its sentence. */
type ConnectAnswer<T> = { ok: true; data: T } | { ok: false; code: string | null; message: string }

/**
 * Connects after BankID, again after each pause while the roles have not
 * arrived. Any other answer, yes or no, is final at once. `stopped`: the row
 * is gone, so nothing more is asked.
 */
export async function connectOnceRolesAreRead<T>(
  connect: () => Promise<ConnectAnswer<T>>,
  stopped: () => boolean,
  wait: (ms: number) => Promise<void> = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
): Promise<ConnectAnswer<T>> {
  let answer = await connect()
  for (const pause of KIVRA_ROLES_WAITS_MS) {
    if (answer.ok || answer.code !== ROLES_UNREAD) return answer
    await wait(pause)
    if (stopped()) return answer
    answer = await connect()
  }
  return answer
}
