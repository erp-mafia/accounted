/**
 * Change which 19xx ledger account a connected bank account books on, on any
 * bank connection (crm#1395, crm#1387, PH 211).
 *
 * The bank pickers set the ledger account when a bank is connected, and the
 * Enable Banking picker could change it later. An Open Payments connection
 * had no way back: its account step locks an account the company already
 * books ("Samma som förut"), and its settings row offered only Förnya and
 * Koppla bort. A customer who mapped the plusgiro account onto 1931 instead
 * of 1920 had to ask support, and so did the next six.
 *
 * This is the one provider-neutral door for that change. It reads the
 * connection's configuration, keeps every account switched on or off as it
 * is, gives the asked accounts their new ledger accounts and saves the whole
 * selection through save_bank_account_selection, the single writer of a bank
 * account's ledger account for every aggregator. The rules are the picker's:
 *   - a posted verifikat is never rewritten: what is booked stays on the old
 *     ledger account (the count is in the preview, so the UI can say so);
 *   - the cash account row is the bank account, so its unbooked transactions
 *     follow it to the new ledger account (they resolve their ledger account
 *     from the row when they are booked);
 *   - a ledger account held by another synced account of the same connection
 *     is traded: that account takes the mover's old one (a swap, in the
 *     preview as its own line);
 *   - an account that is not synced keeps its ledger account as a soft claim
 *     and yields it when a synced account asks for it, as in the picker;
 *   - a ledger account held elsewhere (another connection, another physical
 *     account) is refused by the database with a sentence naming that account;
 *   - a move that carries the account's invoice payee details to the row
 *     already on the new ledger account is owner/admin only, as every payee
 *     write is: a member is refused up front, on the preview too (crm#1683);
 *   - rows that end up on one account twice, once per channel (statement
 *     files on the new ledger account, the feed of the moved account), are
 *     folded to one per movement, as the import would have: planned before
 *     the save while the accounts are apart, set aside after it
 *     (lib/cash-accounts/move-twins.ts).
 * A dry run answers the moves with their counts and writes nothing.
 *
 * A synced account may also move onto a company card's liability account
 * (2480-2489, 2890, 2894, 2896, 2899, lib/cash-accounts/card-ledger.ts):
 * banks hand a credit card to the connection as one more account, and a
 * company that keeps the card's debt on 2890 or 2899 books it there. The
 * account then is a company card (cash_accounts kind 'card'; the save sets
 * the kind from the ledger), and moving it back onto 19xx makes it a bank
 * account again. Only an owner or admin decides that, as for a card added by
 * hand. The primary account, an account customers pay invoices to and an
 * account without an IBAN never become a card, a sibling never trades places
 * across the two kinds, and the chart row the card ledger needs is added
 * before the save.
 *
 * An account no bank connection holds (a payment service, a currency account,
 * an account fed by statement files) has no selection to save:
 * changeUnconnectedAccountLedger re-ledgers its row in place by the same
 * rules, inside the bank accounts' 1920-1999. The Stripe balance may also
 * book on 1686 (lib/cash-accounts/provider-balance.ts).
 */

import type { OperationContext, OperationOutcome } from '@/lib/operations/types'
import { requireCompanyAdmin } from '@/lib/operations/access'
import { isCashLedger } from '@/lib/bookkeeping/bank-leg'
import { CARD_LEDGER_RANGE_TEXT, isCardLedgerAccount } from '@/lib/cash-accounts/card-ledger'
import { isCashAccountBusy, retryWhileCashAccountBusy } from '@/lib/bookkeeping/cash-account-busy'
import { eventBus } from '@/lib/events/bus'
import { hasErrorEntry } from '@/lib/errors/structured-errors'
import { userFacingCode } from '@/lib/errors/user-facing'
import {
  readBankConfiguration,
  saveBankAccountSelection,
  type BankAccountSelection,
} from '@/lib/cash-accounts/configuration'
import { currencyKey, physicalAccountKey } from '@/lib/cash-accounts/ledger-slots'
import { bankAccountLabel, ibanLast4 } from '@/lib/cash-accounts/selection-refusal'
import { ensureChartAccount } from '@/lib/cash-accounts/invoice-payee'
import { isBankCashAccount } from '@/lib/cash-accounts/invoice-payee-rules'
import {
  isProviderBalanceLedger,
  PROVIDER_BALANCE_ACCOUNT,
  PROVIDER_BALANCE_DEFAULT_LEDGER,
  type PaymentProvider,
  type ProviderBalanceRow,
} from '@/lib/cash-accounts/provider-balance'
import {
  assertProviderBalanceOwner,
  ensureProviderBalanceAccount,
  isProviderOwnBalanceAccount,
  mayBookOnDefaultLedger,
  readOrPlanProviderBalance,
  readProviderBalanceAccount,
} from '@/lib/cash-accounts/provider-balance-read'
import { ensureManualCashAccount } from '@/lib/cash-accounts/service'
import { coveredFeedRows, FEED_CONNECTOR_IMPORT_SOURCES } from '@/lib/bookkeeping/feed-row-coverage'
import { fetchAllRows } from '@/lib/supabase/fetch-all'
import type { LedgerMoveTwinsPlan } from '@/lib/cash-accounts/move-twins'
import { LEDGER_MOVE_TWINS } from '@/lib/composition/ledger-move-twins'

const MAX_ACCOUNTS = 50

export interface LedgerChangeRequest {
  uid: string
  ledger_account: string
}

export interface LedgerChangeMove {
  uid: string
  name: string | null
  iban_last4: string | null
  currency: string
  cash_account_id: string | null
  /** The ledger account the account books on now; null when it has none yet. */
  from_ledger: string | null
  to_ledger: string
  /** Bank rows already booked on from_ledger: their verifikat stay there. */
  booked_rows: number
  /** Bank rows not booked yet: they book on to_ledger from now on. */
  unbooked_rows: number
  /** The account moves because another account asked for its ledger account. */
  swapped: boolean
}

export interface LedgerChangeView {
  connection_id: string
  moves: LedgerChangeMove[]
}

/** The change named by cash account: an account no connection holds has neither a connection nor a uid. */
export interface CashAccountLedgerChangeView {
  connection_id: string | null
  moves: Array<Omit<LedgerChangeMove, 'uid'> & { uid?: string }>
}

/** The fields of a bank_connections.accounts_data entry read here, for both aggregators. */
interface StoredAccount {
  uid: string
  name?: string | null
  iban?: string | null
  currency?: string | null
  enabled?: boolean | null
  ledger_account?: string | null
}

interface CashRow {
  id: string
  ledger_account: string
  bank_connection_id: string | null
  external_uid: string | null
  iban: string | null
  currency: string
  is_primary?: boolean | null
  invoice_payee?: boolean | null
}

type Failure = Extract<OperationOutcome<never>, { ok: false }>

function invalid(reason: string, extra: Record<string, unknown> = {}): Failure {
  return { ok: false, code: 'VALIDATION_ERROR', details: { field: 'accounts', reason, ...extra } }
}

/**
 * A refusal the selection save raised: the sentence naming the bank account
 * when it carries one (lib/cash-accounts/configuration.ts), else the
 * registered name, else a server error.
 */
function saveFailure(error: unknown): Failure {
  const named = userFacingCode(error)
  if (named) return { ok: false, code: named, error }
  const message = (error as { message?: unknown } | null)?.message
  if (typeof message === 'string' && hasErrorEntry(message)) return { ok: false, code: message }
  const code = (error as { code?: unknown } | null)?.code
  if (code === 'P0002') return { ok: false, code: 'NOT_FOUND' }
  if (typeof code === 'string' && hasErrorEntry(code)) return { ok: false, code }
  return { ok: false, code: 'INTERNAL_ERROR', error }
}

function storedAccounts(raw: unknown): StoredAccount[] {
  if (!Array.isArray(raw)) return []
  return raw.filter(
    (entry): entry is StoredAccount =>
      typeof entry === 'object' && entry !== null && typeof (entry as { uid?: unknown }).uid === 'string',
  )
}

/** The company's bank rows: how many of a cash account's rows are booked and unbooked. */
async function rowCounts(ctx: OperationContext, cashAccountId: string | null): Promise<{ booked: number; unbooked: number }> {
  if (!cashAccountId) return { booked: 0, unbooked: 0 }
  const [booked, unbooked] = await Promise.all([
    ctx.supabase.rpc('cash_account_booked_rows', { p_company_id: ctx.companyId, p_cash_account_id: cashAccountId }),
    ctx.supabase
      .from('open_bank_rows')
      .select('id', { count: 'exact', head: true })
      .eq('company_id', ctx.companyId)
      .eq('cash_account_id', cashAccountId),
  ])
  if (booked.error) throw booked.error
  if (unbooked.error) throw unbooked.error
  return { booked: Number(booked.data) || 0, unbooked: unbooked.count ?? 0 }
}

export async function changeBankAccountLedgers(
  ctx: OperationContext,
  input: { connectionId: string; accounts: LedgerChangeRequest[] },
  options: { dryRun?: boolean } = {},
): Promise<OperationOutcome<LedgerChangeView>> {
  const requests = input.accounts
  if (requests.length === 0) return invalid('none_given')
  if (requests.length > MAX_ACCOUNTS) return invalid('too_many')
  if (requests.some((r) => !isCashLedger(r.ledger_account) && !isCardLedgerAccount(r.ledger_account))) {
    return {
      ok: false,
      code: 'VALIDATION_ERROR',
      messageSv: `Ett bankkonto bokförs på ett konto i 1900-1999 och ett kreditkort på ${CARD_LEDGER_RANGE_TEXT}.`,
      messageEn: 'A bank account books on an account in 1900-1999 and a credit card on 2480-2489, 2890, 2894, 2896 or 2899.',
      details: { field: 'ledger_account', reason: 'not_a_bank_account' },
    }
  }
  if (new Set(requests.map((r) => r.uid)).size !== requests.length) return invalid('duplicate_account')
  if (new Set(requests.map((r) => r.ledger_account)).size !== requests.length) {
    return { ok: false, code: 'BANK_SELECTION_LEDGER_CONFLICT' }
  }

  let snapshot
  try {
    snapshot = await readBankConfiguration(ctx.supabase, ctx.companyId, input.connectionId)
  } catch (error) {
    return saveFailure(error)
  }
  const connection = snapshot.connection
  // A connection waiting for its first account choice is configured in its
  // picker, and an ended one has nothing to change until it is renewed.
  if (connection.status !== 'active') return { ok: false, code: 'BANK_LEDGER_CHANGE_NOT_ACTIVE' }

  const stored = storedAccounts(connection.accounts_data)
  const byUid = new Map(stored.map((a) => [a.uid, a]))
  for (const request of requests) {
    const account = byUid.get(request.uid)
    if (!account) return invalid('unknown_account', { uid: request.uid })
    // Switching an account on is the account choice, made in the picker.
    if (account.enabled === false) return invalid('not_synced', { uid: request.uid })
  }

  const { data: cashData, error: cashError } = await ctx.supabase
    .from('cash_accounts')
    .select('id, ledger_account, bank_connection_id, external_uid, iban, currency, is_primary, invoice_payee')
    .eq('company_id', ctx.companyId)
  if (cashError) return saveFailure(cashError)
  const cashRows = (cashData ?? []) as CashRow[]
  const ownRow = (uid: string) => cashRows.find((r) => r.bank_connection_id === connection.id && r.external_uid === uid) ?? null
  const currentLedger = (account: StoredAccount) => ownRow(account.uid)?.ledger_account ?? account.ledger_account ?? null

  // Where every synced account ends up: the asked ones on their new ledger
  // accounts, a sibling sitting on one of those on the mover's old one.
  const finalLedger = new Map<string, string>()
  const swapped = new Set<string>()
  for (const request of requests) finalLedger.set(request.uid, request.ledger_account)
  const asked = new Map(requests.map((r) => [r.ledger_account, r.uid]))
  for (const account of stored) {
    if (account.enabled === false || finalLedger.has(account.uid)) continue
    const ledger = currentLedger(account)
    if (!ledger) continue
    const mover = asked.get(ledger)
    if (!mover) {
      finalLedger.set(account.uid, ledger)
      continue
    }
    const freed = currentLedger(byUid.get(mover)!)
    if (!freed || asked.has(freed)) return { ok: false, code: 'BANK_SELECTION_LEDGER_CONFLICT' }
    finalLedger.set(account.uid, freed)
    swapped.add(account.uid)
  }
  const synced = [...finalLedger.values()]
  if (new Set(synced).size !== synced.length) return { ok: false, code: 'BANK_SELECTION_LEDGER_CONFLICT' }

  const changed = stored.filter((a) => finalLedger.has(a.uid) && finalLedger.get(a.uid) !== currentLedger(a))
  let moves: LedgerChangeMove[]
  try {
    moves = await Promise.all(
      changed.map(async (account): Promise<LedgerChangeMove> => {
        const row = ownRow(account.uid)
        const counts = await rowCounts(ctx, row?.id ?? null)
        return {
          uid: account.uid,
          name: account.name?.trim() || null,
          iban_last4: ibanLast4(account.iban) ?? null,
          currency: (account.currency ?? row?.currency ?? 'SEK').toUpperCase(),
          cash_account_id: row?.id ?? null,
          from_ledger: currentLedger(account),
          to_ledger: finalLedger.get(account.uid)!,
          booked_rows: counts.booked,
          unbooked_rows: counts.unbooked,
          swapped: swapped.has(account.uid),
        }
      }),
    )
  } catch (error) {
    return saveFailure(error)
  }

  const cardRefusal = await refuseCardMove(ctx, moves, cashRows)
  if (cardRefusal) return cardRefusal

  // A move onto a ledger account another row keeps carries the account's
  // invoice payee details to that row (crm#1445), and where customers are
  // told to pay is owner/admin only (cash_accounts_payee_admin_only). A member
  // is told so here, on the preview too and before anything is written,
  // instead of the database's generic refusal at the save (crm#1683).
  let payeeMove: LedgerChangeMove | null
  try {
    payeeMove = await moveCarryingPayee(ctx, connection.id, moves, cashRows, byUid)
  } catch (error) {
    return saveFailure(error)
  }
  if (payeeMove) {
    const denied = await requireCompanyAdmin(ctx, payeeAdminMessage(payeeMove, connection.bank_name))
    if (denied) return { ...denied, code: 'BANK_LEDGER_CHANGE_PAYEE_ADMIN_ONLY' }
  }

  const view: LedgerChangeView = { connection_id: connection.id, moves }
  if (options.dryRun) return { ok: true, dryRun: true, preview: { ...view } }
  if (moves.length === 0) return { ok: true, data: view }

  // The rows this move will put on one account that no import compared,
  // planned while the accounts are still apart (lib/cash-accounts/move-twins.ts).
  const twinPlans = await planMoveTwins(ctx, connection.id, moves, cashRows)

  // A card ledger the chart lacks is added first, as when a card is added by
  // hand: the save adds 19xx bank accounts only. Kept if the save refuses.
  try {
    for (const move of moves) {
      if (isCardLedgerAccount(move.to_ledger)) {
        await ensureChartAccount(ctx.supabase, ctx.companyId, ctx.userId, move.to_ledger, move.name ?? 'Företagskort')
      }
    }
  } catch (error) {
    return saveFailure(error)
  }

  const selections: BankAccountSelection[] = stored.map((account) => {
    const currency = (account.currency ?? 'SEK').toUpperCase()
    const ledger = finalLedger.get(account.uid)
    if (ledger) {
      // The row of the same physical account already on that ledger account
      // is kept (the picker's rule); a row of this connection that moves is
      // re-ledgered in place by the save.
      const physical = physicalAccountKey({ iban: account.iban, currency })
      const reuse = physical
        ? cashRows.find((r) => physicalAccountKey(r) === physical && r.ledger_account === ledger)?.id ?? null
        : null
      return { uid: account.uid, enabled: true, currency, ledger_account: ledger, reuse_cash_account_id: reuse }
    }
    // Not synced: it keeps its ledger account until a synced account takes it.
    const kept = account.ledger_account && !synced.includes(account.ledger_account) ? account.ledger_account : null
    return { uid: account.uid, enabled: false, currency, ...(kept ? { ledger_account: kept } : {}), reuse_cash_account_id: null }
  })

  // The save is one statement, rolled back whole when refused.
  // CASH_ACCOUNT_OPERATION_BUSY means another write to the company's bank
  // rows (a booking being numbered, a sync step) held a lock the bank guards
  // take without waiting: the same save a moment later goes through, so it is
  // tried again as the other bank-row writers do before the dialog says so
  // (crm#1702). A refusal that is not busy is answered at once.
  const attempt = await retryWhileCashAccountBusy(
    () => saveBankAccountSelection(ctx.supabase, ctx.companyId, ctx.userId, connection.id, snapshot.token, selections)
      .then((receipt) => ({ receipt }), (error: unknown) => ({ error })),
    (outcome) => 'error' in outcome && isCashAccountBusy(outcome.error),
  )
  if ('error' in attempt) return saveFailure(attempt.error)
  const saved = attempt.receipt
  try {
    await eventBus.emit({
      type: 'bank_connection.account_selection_changed',
      payload: {
        connectionId: connection.id,
        bankName: connection.bank_name,
        previousStatus: connection.status,
        newStatus: saved.status,
        enabledCount: synced.length,
        totalCount: stored.length,
        userId: ctx.userId,
        companyId: ctx.companyId,
        ledgerChanges: moves.map((m) => ({ cashAccountId: m.cash_account_id, uid: m.uid, from: m.from_ledger, to: m.to_ledger })),
      },
    })
  } catch (emitError) {
    ctx.log.error('bank ledger change event not emitted', {
      connectionId: connection.id,
      message: emitError instanceof Error ? emitError.message : String(emitError),
    })
  }
  ctx.log.info('bank account ledger changed', { connectionId: connection.id, moves: moves.length })
  await applyMoveTwins(ctx, connection.id, twinPlans)
  return { ok: true, data: view }
}

/**
 * Per move: the moving account against the accounts already on the ledger
 * account it moves to that the save can merge into it, i.e. not this
 * connection's (those trade places) and with no bank identity (an account of
 * statement files; one with the same IBAN was compared by every import, one
 * with another IBAN is another bank account). Never fails the move: a plan
 * that cannot be read is skipped and the rows stay as they are.
 */
async function planMoveTwins(
  ctx: OperationContext,
  connectionId: string,
  moves: LedgerChangeMove[],
  cashRows: CashRow[],
): Promise<LedgerMoveTwinsPlan[]> {
  const plans: LedgerMoveTwinsPlan[] = []
  for (const move of moves) {
    if (!move.cash_account_id) continue
    const targets = cashRows
      .filter((r) => r.ledger_account === move.to_ledger && r.id !== move.cash_account_id)
      .filter((r) => r.bank_connection_id !== connectionId && physicalAccountKey(r) === null)
      .map((r) => r.id)
    if (targets.length === 0) continue
    try {
      plans.push(await LEDGER_MOVE_TWINS.prepare(ctx.supabase, ctx.companyId, move.cash_account_id, targets))
    } catch (error) {
      ctx.log.warn('channel twins not planned for a ledger move', {
        connectionId,
        cashAccountId: move.cash_account_id,
        message: error instanceof Error ? error.message : String(error),
      })
    }
  }
  return plans
}

/** After the save: the planned copies now on one account are set aside. Never fails the move, which is done. */
async function applyMoveTwins(ctx: OperationContext, connectionId: string, plans: LedgerMoveTwinsPlan[]): Promise<void> {
  for (const plan of plans) {
    if (plan.setAside.length === 0 && plan.overBookedBuckets === 0) continue
    try {
      const setAside = plan.setAside.length > 0
        ? await LEDGER_MOVE_TWINS.apply(ctx.supabase, ctx.companyId, plan, { actorUserId: ctx.userId, correlationId: connectionId })
        : 0
      ctx.log.info('channel twins after a ledger move', {
        connectionId,
        planned: plan.setAside.length,
        setAside,
        overBookedBuckets: plan.overBookedBuckets,
      })
    } catch (error) {
      ctx.log.error('channel twins not set aside after a ledger move', {
        connectionId,
        planned: plan.setAside.length,
        message: error instanceof Error ? error.message : String(error),
      })
    }
  }
}

const CARD_ADMIN_MESSAGE = 'Bara företagets ägare eller en administratör kan bokföra ett konto i bankkopplingen som företagskort.'

/**
 * The refusal for a move that turns a synced account into a company card or
 * back, or moves a card between liability accounts, or null when there is
 * none. Who: an owner or admin, as for a card added by hand
 * (lib/cash-accounts/manage.ts); the database holds the same rule
 * (cash_accounts_card_admin_only, promote_psd2_cash_account). Which: the
 * account's own row moves in place onto a ledger account no other row holds
 * (the save would otherwise take that row over: a card read from statement
 * files would become this account, or a row left behind would keep the
 * card's IBAN), an account that becomes a card carries an IBAN (a renewed
 * connection finds the card by it), it is neither the primary nor where
 * customers pay invoices (a card is never either, cash_accounts_card_shape),
 * and no sibling trades places across the two kinds, which would make an
 * account nobody named a card or a bank account.
 */
async function refuseCardMove(ctx: OperationContext, moves: LedgerChangeMove[], cashRows: CashRow[]): Promise<Failure | null> {
  const kindChanges = (move: LedgerChangeMove) => isCardLedgerAccount(move.to_ledger) !== isCardLedgerAccount(move.from_ledger)
  const cardMoves = moves.filter((move) => isCardLedgerAccount(move.to_ledger) || isCardLedgerAccount(move.from_ledger))
  if (cardMoves.length === 0) return null
  const denied = await requireCompanyAdmin(ctx, CARD_ADMIN_MESSAGE)
  if (denied) return denied
  for (const move of cardMoves) {
    const becomesCard = isCardLedgerAccount(move.to_ledger)
    if (move.swapped && kindChanges(move)) {
      return {
        ok: false,
        code: 'VALIDATION_ERROR',
        messageSv: `Ett annat konto i samma bankkoppling bokförs på det kontot, och bytet skulle göra det till ${becomesCard ? 'ett företagskort' : 'ett bankkonto'}. Byt det kontot för sig först. Inget sparades.`,
        messageEn: `Another account of the same bank connection books on that account, and the change would make it ${becomesCard ? 'a company card' : 'a bank account'}. Change that account on its own first. Nothing was saved.`,
        details: { field: 'ledger_account', reason: 'swap_changes_kind', ledger_account: move.to_ledger },
      }
    }
    // A sibling that trades places is the swap rule's, above or below. Any
    // other row on the ledger account would be taken over, a card moving
    // between liability accounts included.
    const holder = cashRows.find((r) => r.ledger_account === move.to_ledger && !moves.some((m) => m.cash_account_id === r.id))
    if (holder) {
      return {
        ok: false,
        code: 'VALIDATION_ERROR',
        messageSv: becomesCard
          ? `Ett annat konto bokförs redan på ${move.to_ledger}, till exempel ett kort som läses från kontoutdrag. Välj ett annat skuldkonto. Inget sparades.`
          : `Ett annat konto bokförs redan på ${move.to_ledger}. Välj ett ledigt konto i 1900-1999 för att göra kortet till ett bankkonto igen. Inget sparades.`,
        messageEn: becomesCard
          ? `Another account already books on ${move.to_ledger}, for example a card read from statement files. Choose another liability account. Nothing was saved.`
          : `Another account already books on ${move.to_ledger}. Choose a free account in 1900-1999 to make the card a bank account again. Nothing was saved.`,
        details: { field: 'ledger_account', reason: 'card_ledger_taken', ledger_account: move.to_ledger },
      }
    }
    if (!becomesCard) continue
    const row = move.cash_account_id ? cashRows.find((r) => r.id === move.cash_account_id) : undefined
    if (!row) return invalid('not_synced', { uid: move.uid })
    // A renewed connection, or one that takes over from another bank feed,
    // finds a card's row by its IBAN. Without one the card would land on a
    // new 19xx account then, so the account stays a bank account.
    if (kindChanges(move) && !row.iban && !move.iban_last4) {
      return {
        ok: false,
        code: 'VALIDATION_ERROR',
        messageSv: 'Kontot saknar IBAN, och när bankkopplingen förnyas känns ett kort igen på sitt IBAN. Därför kan kontot inte bokföras som företagskort. Inget sparades.',
        messageEn: 'The account has no IBAN, and a renewed bank connection recognises a card by its IBAN. So the account cannot be booked as a company card. Nothing was saved.',
        details: { field: 'ledger_account', reason: 'card_without_iban', ledger_account: move.to_ledger },
      }
    }
    if (row.is_primary || row.invoice_payee) {
      return {
        ok: false,
        code: 'VALIDATION_ERROR',
        messageSv: row.is_primary
          ? 'Det primära bankkontot kan inte bokföras som företagskort. Gör ett annat konto primärt under Konton och saldo först. Inget sparades.'
          : 'Ett konto som kunder betalar fakturor till kan inte bokföras som företagskort. Välj ett annat betalkonto för fakturorna först. Inget sparades.',
        messageEn: row.is_primary
          ? 'The primary bank account cannot be booked as a company card. Make another account primary under Accounts and balances first. Nothing was saved.'
          : 'An account customers pay invoices to cannot be booked as a company card. Choose another payment account for invoices first. Nothing was saved.',
        details: { field: 'ledger_account', reason: row.is_primary ? 'card_primary' : 'card_invoice_payee', ledger_account: move.to_ledger },
      }
    }
  }
  return null
}

const PAYEE_DEPENDENCIES = ['invoice-configuration', 'invoice-default']

async function retirementDependencies(ctx: OperationContext, cashAccountId: string): Promise<string[]> {
  const { data, error } = await ctx.supabase.rpc('cash_account_retirement_dependencies', {
    p_company_id: ctx.companyId,
    p_cash_account_id: cashAccountId,
  })
  if (error) throw error
  return Array.isArray(data) ? data.filter((d): d is string => typeof d === 'string') : []
}

/**
 * The first move whose save would carry the account's invoice payee details
 * and payee default onto the row already on its new ledger account, or null.
 * The conditions of that carry in promote_psd2_cash_account (20261102173000)
 * other than the role: the account's own row has payee details or the
 * default, the new ledger may be printed as payee (BAS 1920-1999) and the row
 * kept has none of its own. The row kept is the same physical account already
 * on that ledger, or a row with no bank connection and no IBAN (statement
 * files or typed in, crm#1445). A row of this connection trades places
 * instead, and a move the database refuses for everyone (another bank
 * account on the ledger, invoices naming the row, underlag on a
 * reconciliation, two sets of payee details) is left to that refusal.
 */
async function moveCarryingPayee(
  ctx: OperationContext,
  connectionId: string,
  moves: LedgerChangeMove[],
  cashRows: CashRow[],
  byUid: Map<string, StoredAccount>,
): Promise<LedgerChangeMove | null> {
  for (const move of moves) {
    if (!move.cash_account_id || !isBankCashAccount({ ledger_account: move.to_ledger })) continue
    const currency = currencyKey(byUid.get(move.uid)?.currency)
    const physical = physicalAccountKey({ iban: byUid.get(move.uid)?.iban, currency })
    const keeper = cashRows.find((r) =>
      r.ledger_account === move.to_ledger && r.id !== move.cash_account_id && r.bank_connection_id !== connectionId
      && ((physical !== null && physicalAccountKey(r) === physical)
        || (r.bank_connection_id === null && physicalAccountKey(r) === null && currencyKey(r.currency) === currency)))
    if (!keeper) continue
    const own = await retirementDependencies(ctx, move.cash_account_id)
    if (!own.some((d) => PAYEE_DEPENDENCIES.includes(d))) continue
    if (own.some((d) => d !== 'reconciliation' && !PAYEE_DEPENDENCIES.includes(d))) continue
    const kept = await retirementDependencies(ctx, keeper.id)
    if (kept.some((d) => PAYEE_DEPENDENCIES.includes(d))) continue
    return move
  }
  return null
}

/** The member's answer for that move: which account, from where to where, and who can make it. */
function payeeAdminMessage(move: LedgerChangeMove, bankName: string | null): string {
  const label = bankAccountLabel({ name: move.name, bank_name: bankName, iban_last4: move.iban_last4 })
  const account = label === 'ett annat bankkonto' ? 'bankkontot' : label
  return `Bytet av ${account} från ${move.from_ledger} till ${move.to_ledger} flyttar också betalningsuppgifterna för fakturor, `
    + 'och dem kan bara företagets ägare eller en administratör ändra. Inget sparades. Be en ägare eller administratör att göra bytet.'
}

export interface CashAccountLedgerRequest {
  cash_account_id: string
  ledger_account: string
}

type NamedCashRow = CashRow & { name: string | null }

/**
 * Re-ledger one account that no bank connection holds. The row is the
 * account, so its unbooked transactions, payee details and primary flag stay
 * with it and posted verifikat stay where they are, as for a synced account.
 * Both numbers are bank accounts (1920-1999): a till or a company card is
 * found by its own number and never moves. The one clearing account that
 * moves is a payment provider's balance (`balanceOf`, the Stripe balance):
 * between 1686 and the bank accounts, marked with its provider in the same
 * UPDATE so its feed follows it (lib/cash-accounts/provider-balance.ts);
 * onto 1686 only the company's first Stripe account's (`owner` names the
 * provider account of a balance not made yet). Feed rows the books hold on the old number keep any account from moving,
 * also a Stripe balance in another currency, which moves as a bank account.
 * A number any other row holds is taken; nothing is merged. The UPDATE carries
 * what was read, so an account a bank connection took over meanwhile, or one
 * already moved, is refused. audit_cash_accounts_routing logs the change.
 */
async function changeUnconnectedAccountLedger(
  ctx: OperationContext,
  account: NamedCashRow,
  toLedger: string,
  options: { dryRun?: boolean; balanceOf?: PaymentProvider; owner?: string | null },
): Promise<OperationOutcome<CashAccountLedgerChangeView>> {
  const { balanceOf } = options
  if (balanceOf) {
    if (!isProviderBalanceLedger(account.ledger_account) || !isProviderBalanceLedger(toLedger)) {
      return {
        ok: false,
        code: 'VALIDATION_ERROR',
        messageSv: 'Stripe-saldot kan bokföras på 1686 eller på ett bankkonto i 1920-1999.',
        messageEn: 'The Stripe balance can be booked on 1686 or on a bank account in 1920-1999.',
        details: { field: 'ledger_account', reason: 'not_a_provider_balance_account' },
      }
    }
    if (toLedger === PROVIDER_BALANCE_DEFAULT_LEDGER && account.ledger_account !== toLedger) {
      let first: boolean
      try {
        first = await mayBookOnDefaultLedger(ctx.supabase, ctx.companyId, balanceOf, { id: account.id || null, account: options.owner })
      } catch (readError) {
        return saveFailure(readError)
      }
      if (!first) {
        return {
          ok: false,
          code: 'VALIDATION_ERROR',
          messageSv: '1686 är saldokontot för företagets första Stripe-konto. Välj ett bankkonto i 1920-1999 för det här Stripe-kontots saldo.',
          messageEn: '1686 is the balance account of the company\'s first Stripe account. Choose a bank account in 1920-1999 for this Stripe account\'s balance.',
          details: { field: 'ledger_account', reason: 'provider_balance_default_ledger_taken' },
        }
      }
    }
  } else if (!isBankCashAccount(account) || !isBankCashAccount({ ledger_account: toLedger })) {
    return { ok: false, code: 'VALIDATION_ERROR', details: { field: 'ledger_account', reason: 'not_a_bank_account' } }
  }
  const view: CashAccountLedgerChangeView = { connection_id: null, moves: [] }
  if (account.ledger_account !== toLedger) {
    // Its own sentence: the registered one offers the next free number, which only a new account gets.
    const taken: Failure = {
      ok: false,
      code: 'CASH_ACCOUNT_LEDGER_TAKEN',
      messageSv: `${toLedger} används redan av ett annat bankkonto eller företagskort i företaget. Välj ett annat bokföringskonto.`,
      details: { ledger_account: toLedger },
    }
    const { data: holder, error: holderError } = await ctx.supabase
      .from('cash_accounts')
      .select('id')
      .eq('company_id', ctx.companyId)
      .eq('ledger_account', toLedger)
      .maybeSingle()
    if (holderError) return saveFailure(holderError)
    if (holder) return taken

    // Every account, not only the own-currency balance: a Stripe balance in
    // another currency moves by the bank-account rule above and carries the
    // same feed rows. An account without feed rows answers after one read.
    if (account.id) {
      let freed: string[]
      try {
        freed = await feedRowsTheMoveFrees(ctx, account.id, account.ledger_account, toLedger)
      } catch (error) {
        return saveFailure(error)
      }
      if (freed.length > 0) {
        return {
          ok: false,
          code: 'VALIDATION_ERROR',
          messageSv:
            `${freed.length} obokförda Stripe-rader ligger på dagar som bokföringen redan har på ${account.ledger_account}, så de går inte att bokföra där. `
            + `På ${toLedger} skulle de gå att bokföra en gång till. Koppla dem till verifikatet som har dem eller ignorera dem, och byt sedan konto.`,
          messageEn:
            `${freed.length} unbooked Stripe rows fall on days the books already hold on ${account.ledger_account}, so they cannot be booked there. `
            + `On ${toLedger} they could be booked a second time. Link them to the verifikat that holds them or ignore them, then change the account.`,
          details: { field: 'ledger_account', reason: 'rows_held_on_old_account', transaction_ids: freed },
        }
      }
    }

    try {
      const counts = await rowCounts(ctx, account.id || null)
      view.moves.push({
        name: account.name?.trim() || null,
        iban_last4: ibanLast4(account.iban) ?? null,
        currency: account.currency.toUpperCase(),
        // Null for a provider balance the feed has not created yet (changeProviderBalanceLedger).
        cash_account_id: account.id || null,
        from_ledger: account.ledger_account,
        to_ledger: toLedger,
        booked_rows: counts.booked,
        unbooked_rows: counts.unbooked,
        swapped: false,
      })
      if (!options.dryRun) {
        // A number the chart lacks gets its BAS name (1686), else the account's own.
        const fallbackName = balanceOf
          ? account.name?.trim() || PROVIDER_BALANCE_ACCOUNT[balanceOf].name
          : `Bankkonto ${account.currency.toUpperCase()}`
        await ensureChartAccount(ctx.supabase, ctx.companyId, ctx.userId, toLedger, fallbackName)
      }
    } catch (error) {
      return saveFailure(error)
    }

    if (!options.dryRun) {
      const { data: moved, error } = await retryWhileCashAccountBusy(
        async () => (balanceOf
          // The provider's balance is marked in the same UPDATE, so its feed follows it.
          ? ctx.supabase.from('cash_accounts').update({ ledger_account: toLedger, payment_provider: balanceOf })
          : ctx.supabase.from('cash_accounts').update({ ledger_account: toLedger }))
          .eq('company_id', ctx.companyId)
          .eq('id', account.id)
          .eq('ledger_account', account.ledger_account)
          .is('bank_connection_id', null)
          .select('id'),
        (outcome) => isCashAccountBusy(outcome.error),
      )
      // UNIQUE (company_id, ledger_account): another row took it since the read.
      // UNIQUE (company_id, payment_provider, currency): another account became the balance.
      if (error?.code === '23505') {
        return /cash_accounts_one_balance_per_provider/.test(error.message ?? '') ? { ok: false, code: 'BANK_CONFIGURATION_CHANGED' } : taken
      }
      if (error) return saveFailure(error)
      if ((moved ?? []).length === 0) return { ok: false, code: 'BANK_CONFIGURATION_CHANGED' }
      ctx.log.info('unconnected account ledger changed', { cashAccountId: account.id, from: account.ledger_account, to: toLedger })
    }
  }
  if (options.dryRun) return { ok: true, dryRun: true, preview: { ...view } }
  return { ok: true, data: view }
}

/**
 * The account's unbooked feed rows the booking guard refuses on the
 * number the account leaves but would let through on the one it moves to:
 * their days are in the books on the old number (a hand-entered
 * samlingsverifikat there), and nothing on the new one says so. Moved, they
 * could be booked a second time. coveredFeedRows is the guard's own rule, so
 * the move and the guard agree; a day the migrated ledger holds counts on
 * every number and frees nothing.
 */
async function feedRowsTheMoveFrees(
  ctx: OperationContext,
  cashAccountId: string,
  fromLedger: string,
  toLedger: string,
): Promise<string[]> {
  const rows = await fetchAllRows<{ id: string; date: string; import_source: string | null }>(({ from, to }) =>
    ctx.supabase
      .from('open_bank_rows')
      .select('id, date, import_source')
      .eq('company_id', ctx.companyId)
      .eq('cash_account_id', cashAccountId)
      .in('import_source', [...FEED_CONNECTOR_IMPORT_SOURCES])
      .order('date')
      .order('id')
      .range(from, to),
  )
  if (rows.length === 0) return []
  const heldOn = async (ledger: string) =>
    new Set((await coveredFeedRows(ctx.supabase, ctx.companyId, rows, () => ledger)).flatMap((c) => c.transaction_ids))
  const [before, after] = await Promise.all([heldOn(fromLedger), heldOn(toLedger)])
  return rows.filter((row) => before.has(row.id) && !after.has(row.id)).map((row) => row.id)
}

const LEDGER_ADMIN_MESSAGE = 'Bara företagets ägare eller en administratör kan byta bokföringskonto på ett bankkonto.'

/**
 * The same change, named by the cash accounts an agent lists
 * (gnubok_list_cash_accounts) instead of the connection's account uids: the
 * door of operation cash-accounts.change-ledgers (crm#1663) and of the Konton
 * list. Either every named account is synced by one bank connection
 * (changeBankAccountLedgers), or it is one account no connection holds
 * (changeUnconnectedAccountLedger). Owner/admin only, on a dry run too, so a
 * stage is refused up front and the approval checks the approving user.
 */
export async function changeCashAccountLedgers(
  ctx: OperationContext,
  input: { accounts: CashAccountLedgerRequest[] },
  options: { dryRun?: boolean } = {},
): Promise<OperationOutcome<CashAccountLedgerChangeView>> {
  const denied = await requireCompanyAdmin(ctx, LEDGER_ADMIN_MESSAGE)
  if (denied) return denied
  const requests = input.accounts
  if (requests.length === 0) return invalid('none_given')
  if (requests.length > MAX_ACCOUNTS) return invalid('too_many')
  const ids = [...new Set(requests.map((r) => r.cash_account_id))]
  if (ids.length !== requests.length) return invalid('duplicate_account')

  const { data, error } = await ctx.supabase
    .from('cash_accounts')
    .select('id, name, ledger_account, bank_connection_id, external_uid, iban, currency')
    .eq('company_id', ctx.companyId)
    .in('id', ids)
  if (error) return saveFailure(error)
  const rows = new Map(((data ?? []) as NamedCashRow[]).map((r) => [r.id, r]))
  const missing = ids.find((id) => !rows.has(id))
  if (missing) return { ok: false, code: 'CASH_ACCOUNT_NOT_FOUND', details: { cash_account_id: missing } }
  // An account no connection holds is its own save, so it is named alone: two
  // such saves, or one beside a connection's, could not be all or nothing.
  const unconnected = ids.find((id) => !rows.get(id)!.bank_connection_id)
  if (unconnected) {
    if (ids.length > 1) return invalid('unconnected_account_alone', { cash_account_id: unconnected })
    // A Stripe balance in kronor, of any of the company's Stripe accounts,
    // moves by the provider's rule and keeps its feed.
    let balanceOf: PaymentProvider | undefined
    try {
      if (await isProviderOwnBalanceAccount(ctx.supabase, ctx.companyId, 'stripe', unconnected)) balanceOf = 'stripe'
    } catch (readError) {
      return saveFailure(readError)
    }
    return changeUnconnectedAccountLedger(ctx, rows.get(unconnected)!, requests[0].ledger_account, { ...options, balanceOf })
  }
  // Held by a connection that does not sync it: nothing there to save it on.
  const unsynced = ids.find((id) => !rows.get(id)!.external_uid)
  if (unsynced) return invalid('not_bank_connected', { cash_account_id: unsynced })
  const connections = new Set(ids.map((id) => rows.get(id)!.bank_connection_id!))
  if (connections.size > 1) return invalid('several_connections')

  return changeBankAccountLedgers(
    ctx,
    {
      connectionId: [...connections][0],
      accounts: requests.map((r) => ({ uid: rows.get(r.cash_account_id)!.external_uid!, ledger_account: r.ledger_account })),
    },
    options,
  )
}

/**
 * Which ledger account a payment provider's balance books on from now on,
 * named by the provider instead of by a cash account: the door of the Stripe
 * panel, which shows the choice before the feed has created the account. An
 * account that exists moves as changeCashAccountLedgers moves it. One the
 * feed has not created yet (no row has arrived) is answered on a dry run as
 * a move from where the feed would create it (1686 for the company's first
 * Stripe account, a free-use bank account for a further one) with nothing on
 * it, and the change creates it there and then moves it, so the very first
 * sync reads the balance the chosen account carries. `owner` names the
 * provider account (Stripe's acct_ id) whose balance it is, for a company
 * that may connect several; without it, the balance that names none.
 * Owner/admin only, on a dry run too.
 */
export async function changeProviderBalanceLedger(
  ctx: OperationContext,
  provider: PaymentProvider,
  toLedger: string,
  options: { dryRun?: boolean; owner?: { account: string; label: string | null } } = {},
): Promise<OperationOutcome<CashAccountLedgerChangeView>> {
  const denied = await requireCompanyAdmin(ctx, LEDGER_ADMIN_MESSAGE)
  if (denied) return denied
  const { owner } = options
  const moveOptions = { dryRun: options.dryRun }
  let account: ProviderBalanceRow | null
  let { name } = PROVIDER_BALANCE_ACCOUNT[provider]
  const { currency } = PROVIDER_BALANCE_ACCOUNT[provider]
  let startLedger: string | null = PROVIDER_BALANCE_DEFAULT_LEDGER
  try {
    if (owner) {
      const read = await readOrPlanProviderBalance(ctx.supabase, ctx.companyId, { provider, ...owner })
      account = read.account
      startLedger = read.ledger
      name = read.name ?? name
    } else {
      account = await readProviderBalanceAccount(ctx.supabase, ctx.companyId, provider)
    }
  } catch (error) {
    return saveFailure(error)
  }
  if (account) {
    return changeCashAccountLedgers(ctx, { accounts: [{ cash_account_id: account.id, ledger_account: toLedger }] }, moveOptions)
  }
  if (!startLedger) {
    return {
      ok: false,
      code: 'VALIDATION_ERROR',
      messageSv: 'Stripe-saldot behöver ett eget konto, men alla konton 1931-1959 används redan.',
      messageEn: 'The Stripe balance needs an account of its own, but every account in 1931-1959 is taken.',
      details: { field: 'ledger_account', reason: 'no_free_provider_balance_account' },
    }
  }

  const unborn: NamedCashRow = {
    id: '',
    name,
    ledger_account: startLedger,
    bank_connection_id: null,
    external_uid: null,
    iban: null,
    currency,
  }
  // The rules and the counts without writing, also before a real change.
  const preview = await changeUnconnectedAccountLedger(ctx, unborn, toLedger, {
    dryRun: true, balanceOf: provider, owner: owner?.account ?? null,
  })
  if (!preview.ok || options.dryRun) return preview
  // A planned number (1686 for the company's first Stripe account, a free one
  // for a further account) is held by nothing until the account exists:
  // confirming it makes the account now, so another account's balance cannot
  // move onto the number before the first sync. Without `owner` the balance
  // that names none keeps 1686 as it always has, storing nothing.
  const kept = { ok: true as const, data: { connection_id: null, moves: [] } }
  if (!owner && toLedger === startLedger) return kept
  let created: { id: string; ledger: string }
  try {
    if (owner) {
      created = await ensureProviderBalanceAccount(ctx.supabase, ctx.companyId, { provider, ...owner, userId: ctx.userId }, currency, ctx.log)
    } else {
      // With no balance that names none, an account found on 1686 that names
      // a Stripe account is that account's balance, not this one.
      const id = await ensureManualCashAccount(
        ctx.supabase, ctx.companyId, PROVIDER_BALANCE_DEFAULT_LEDGER, currency, name, {},
        (found) => assertProviderBalanceOwner(ctx.supabase, ctx.companyId, found, null),
      )
      created = { id, ledger: PROVIDER_BALANCE_DEFAULT_LEDGER }
    }
  } catch (error) {
    return saveFailure(error)
  }
  if (created.ledger === toLedger) return kept
  return changeCashAccountLedgers(ctx, { accounts: [{ cash_account_id: created.id, ledger_account: toLedger }] }, moveOptions)
}
