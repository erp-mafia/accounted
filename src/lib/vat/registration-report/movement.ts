import { MAX_CHAIN_WALK } from '@/lib/core/bookkeeping/correction-chain'
import { roundOre, sumOre } from '@/lib/money'
import type { VatRegistrationPurpose } from '@/lib/vat/vat-registration-rules'
import type { RegistrationSaleKind, RegistrationVoucher } from './types'

/** What one verifikat moves on a VAT registration's accounts, and what else it touches. */

export interface RegistrationAccount {
  account_number: string
  account_name: string
  purpose: VatRegistrationPurpose
  /** Percent. */
  rate: number | null
}

export interface RegistrationLine {
  account_number: string
  debit_amount: number | string | null
  credit_amount: number | string | null
}

export interface RegistrationEntry extends RegistrationVoucher {
  source_type: string | null
  reverses_id: string | null
  /** Every line of the verifikat, as booked. */
  lines: readonly RegistrationLine[]
  /** Lines the verifikat books on an accrual account and the return reads as the sale itself (readDeferredSaleLines). */
  deferred?: readonly RegistrationLine[]
}

export const SALE_KIND: Partial<Record<VatRegistrationPurpose, RegistrationSaleKind>> = {
  sales_local: 'local',
  sales_reverse_charge: 'reverse_charge',
  sales_eu: 'eu',
  sales_export: 'export',
}

const INPUT_PURPOSES: ReadonlySet<VatRegistrationPurpose> = new Set(['input_vat', 'input_vat_self'])

/** Whether accounts of the purpose hold VAT: neither sales nor the settlement account. */
export const isVatPurpose = (purpose: VatRegistrationPurpose): boolean =>
  purpose === 'output_vat' || purpose === 'output_vat_self' || INPUT_PURPOSES.has(purpose)

export function amount(value: number | string | null | undefined): number {
  const n = Number(value ?? 0)
  return Number.isFinite(n) ? n : 0
}

const creditOf = (line: RegistrationLine) => amount(line.credit_amount) - amount(line.debit_amount)

/** The side an account grows on: sales, output VAT and settlement in credit, input VAT in debit. */
export const accountSide = (purpose: VatRegistrationPurpose): 1 | -1 => (INPUT_PURPOSES.has(purpose) ? -1 : 1)

export type ByRate = Map<number | null, number>

export function add<K>(map: Map<K, number>, key: K, value: number): void {
  map.set(key, roundOre((map.get(key) ?? 0) + value))
}

/** Puts a value last in its key's list. */
export function append<K, V>(map: Map<K, V[]>, key: K, value: V): void {
  const list = map.get(key)
  if (list) list.push(value)
  else map.set(key, [value])
}

export interface Movement {
  /** 'kind|rate' of each sale. `gross`: its lines without their signs, more than the net when one takes off what another adds. */
  sales: Map<string, { kind: RegistrationSaleKind; rate: number | null; net: number; gross: number; lines: number; accounts: Set<string> }>
  output: ByRate
  owed: ByRate
  deductible: number
  settlement: number
  hasSettlementLine: boolean
  /** On each account's own side (accountSide), as booked. */
  byAccount: Map<string, number>
  /** On each account's own side, only what is read from an accrual account. */
  deferredByAccount: Map<string, number>
  accountsOf: Map<VatRegistrationPurpose, Set<string>>
  /** The accounts outside the registration the verifikat moves, with what each is credited. */
  counterparts: Map<string, number>
}

export function movementOf(entry: RegistrationEntry, accounts: ReadonlyMap<string, RegistrationAccount>): Movement {
  const movement: Movement = {
    sales: new Map(),
    output: new Map(),
    owed: new Map(),
    deductible: 0,
    settlement: 0,
    hasSettlementLine: false,
    byAccount: new Map(),
    deferredByAccount: new Map(),
    accountsOf: new Map(),
    counterparts: new Map(),
  }
  const read = (line: RegistrationLine, deferred: boolean) => {
    const credit = creditOf(line)
    const account = accounts.get(line.account_number)
    if (!account) {
      if (credit !== 0) add(movement.counterparts, line.account_number, credit)
      return
    }
    const { purpose, account_number: number } = account
    const own = accountSide(purpose) * credit
    add(deferred ? movement.deferredByAccount : movement.byAccount, number, own)
    movement.accountsOf.set(purpose, (movement.accountsOf.get(purpose) ?? new Set()).add(number))
    const kind = SALE_KIND[purpose]
    if (kind) {
      const rate = kind === 'local' ? account.rate : null
      const key = `${kind}|${rate}`
      const sale = movement.sales.get(key) ?? { kind, rate, net: 0, gross: 0, lines: 0, accounts: new Set<string>() }
      sale.net = roundOre(sale.net + credit)
      sale.gross = roundOre(sale.gross + Math.abs(credit))
      sale.lines += 1
      sale.accounts.add(number)
      movement.sales.set(key, sale)
    } else if (purpose === 'output_vat') add(movement.output, account.rate, credit)
    else if (purpose === 'output_vat_self') add(movement.owed, account.rate, credit)
    else if (purpose === 'settlement') {
      movement.settlement = roundOre(movement.settlement + credit)
      movement.hasSettlementLine ||= credit !== 0
    } else movement.deductible = roundOre(movement.deductible + own)
  }
  for (const line of entry.lines) read(line, false)
  for (const line of entry.deferred ?? []) read(line, true)
  return movement
}

export const totalOf = (byRate: ByRate) => sumOre([...byRate.values()])

export const vatMovements = (movement: Movement) => [...movement.output.values(), ...movement.owed.values(), movement.deductible]

/**
 * The verifikat a storno goes back to: the one it reverses or, when that is a
 * storno itself, what that one reversed. `direction`: whether it is taken back
 * (-1) or, by the storno of its storno, booked again (1). Any other verifikat
 * goes back to itself. `reverses`: what each verifikat of the chain reverses.
 */
export function rootOf(id: string, reverses: ReadonlyMap<string, string | null>): { id: string; direction: 1 | -1 } {
  let root: { id: string; direction: 1 | -1 } = { id, direction: 1 }
  for (let hop = 0; hop < MAX_CHAIN_WALK; hop++) {
    const next = reverses.get(root.id)
    if (!next) break
    root = { id: next, direction: root.direction === 1 ? -1 : 1 }
  }
  return root
}

/** By day, then as they are numbered. */
export const byDayAndNumber = (a: RegistrationVoucher, b: RegistrationVoucher): number =>
  a.entry_date.localeCompare(b.entry_date)
  || (a.voucher_series ?? '').localeCompare(b.voucher_series ?? '')
  || a.voucher_number - b.voucher_number
