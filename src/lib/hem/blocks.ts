/**
 * The blocks of Hem as an overview (lib/env/hem-overview-switch.ts): which
 * there are, which a person sees and in what order. The choice is kept per
 * person and company (user_preferences.ui_state.hem_blocks). Pure and
 * browser-safe: what a block shows is read in app/(dashboard)/hem-blocks.tsx.
 */
import type { UserUiState } from '@/types'

/** Every block, in the order Anpassa lists them before anyone has moved one. */
export const HEM_BLOCK_IDS = ['month', 'bank', 'result', 'deadlines', 'tax_account', 'receivables', 'payables', 'vat', 'costs'] as const
export type HemBlockId = (typeof HEM_BLOCK_IDS)[number]

/** Shown until the person chooses. */
const DEFAULT_ON: readonly HemBlockId[] = ['month', 'bank', 'result', 'deadlines', 'tax_account']

/** The blocks with a chart or a list beside their figure take a row of their own. */
const FULL_ROW: ReadonlySet<HemBlockId> = new Set(['month', 'bank', 'result', 'costs'])

export interface HemBlockChoice {
  /** Every block once, in the person's order. */
  order: HemBlockId[]
  /** The ones shown. */
  on: HemBlockId[]
}

const isBlockId = (value: unknown): value is HemBlockId => HEM_BLOCK_IDS.includes(value as HemBlockId)
const known = (ids: readonly unknown[]): HemBlockId[] => [...new Set(ids.filter(isBlockId))]

export function defaultHemBlocks(): HemBlockChoice {
  return { order: [...HEM_BLOCK_IDS], on: [...DEFAULT_ON] }
}

/**
 * The person's choice for the company, or the default. A block this build does
 * not know is left out, and one added since the choice was made stands last,
 * switched off: Hem never grows by itself.
 */
export function storedHemBlocks(uiState: Pick<UserUiState, 'hem_blocks'> | null | undefined, companyId: string): HemBlockChoice {
  const stored = uiState?.hem_blocks?.[companyId]
  if (!stored) return defaultHemBlocks()
  const order = known(stored.order)
  return { order: [...order, ...HEM_BLOCK_IDS.filter((id) => !order.includes(id))], on: known(stored.on) }
}

/** What fills the blocks that a connection or imported books fill. */
export interface HemSources {
  /** The bank is connected, or its rows or a bank account of the books are here. */
  bank: boolean
  /** Something is booked, here or by an import. */
  books: boolean
  skatteverket: boolean
}

/**
 * The blocks with nothing to show while Kom igång is open: its steps are the
 * way to connect what fills them, so they wait instead of asking twice.
 */
export function waitingHemBlocks({ bank, books, skatteverket }: HemSources): HemBlockId[] {
  return [
    ...(bank || books ? [] : (['month', 'bank'] as const)),
    ...(books ? [] : (['result'] as const)),
    ...(skatteverket ? [] : (['tax_account'] as const)),
  ]
}

/** The blocks on the page, in order. */
export function shownHemBlocks({ order, on }: HemBlockChoice): HemBlockId[] {
  return order.filter((id) => on.includes(id))
}

export function toggleHemBlock(choice: HemBlockChoice, id: HemBlockId): HemBlockChoice {
  return { ...choice, on: choice.on.includes(id) ? choice.on.filter((other) => other !== id) : [...choice.on, id] }
}

/** The block one place up (-1) or down (1); unchanged at either end. */
export function moveHemBlock(choice: HemBlockChoice, id: HemBlockId, step: -1 | 1): HemBlockChoice {
  const from = choice.order.indexOf(id)
  const to = from + step
  if (from === -1 || to < 0 || to >= choice.order.length) return choice
  const order = [...choice.order]
  ;[order[from], order[to]] = [order[to], order[from]]
  return { ...choice, order }
}

/**
 * The blocks with the room each takes: two that take half a row stand side by
 * side, and one left without a neighbour takes the whole row.
 */
export function hemBlockRows(ids: readonly HemBlockId[]): Array<{ id: HemBlockId; full: boolean }> {
  const rows: Array<{ id: HemBlockId; full: boolean }> = []
  for (let i = 0; i < ids.length; i += 1) {
    const next = ids[i + 1]
    if (FULL_ROW.has(ids[i]) || next === undefined || FULL_ROW.has(next)) {
      rows.push({ id: ids[i], full: true })
    } else {
      rows.push({ id: ids[i], full: false }, { id: next, full: false })
      i += 1
    }
  }
  return rows
}
