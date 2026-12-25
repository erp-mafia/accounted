import { roundOre } from '@/lib/money'

type Month = { status: string; amount: number }

/**
 * What is left of a periodisering: the schedule's total minus the months
 * already posted, and nothing once it is cancelled. The months not yet posted
 * share it when the schedule is re-planned (replanPendingInstallments), and
 * it is what "Ändra periodisering", the periodiseringar page and
 * gnubok_list_accrual_schedules show as left. A schedule whose credit or undo
 * left a storno undone is still active, and counted like any other active one.
 *
 * Client-safe; amounts are read with Number() since a numeric column can
 * arrive as text. Counted in whole öre: on a total near the numeric(15, 2)
 * ceiling a float sum of the posted months drifts by an öre, and the
 * re-plan's months would then not add up to the total.
 */
export function accrualRemaining(schedule: {
  status: string
  total_amount: number
  installments: readonly Month[]
}): number {
  if (schedule.status === 'cancelled') return 0
  return (wholeOre(schedule.total_amount) - postedOre(schedule.installments)) / 100
}

/** What the posted months add up to; with accrualRemaining it makes the total of a schedule that is not cancelled. */
export function accrualPosted(installments: readonly Month[]): number {
  return postedOre(installments) / 100
}

function postedOre(installments: readonly Month[]): number {
  return installments.filter((i) => i.status === 'posted').reduce((sum, i) => sum + wholeOre(i.amount), 0)
}

function wholeOre(amount: number): number {
  return Math.round(roundOre(Number(amount)) * 100)
}
