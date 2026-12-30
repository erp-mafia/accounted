import { RUN_SEEN_DAYS } from '@/lib/agent-skills/unattended-run'
import { nextWeeklyRunDay, ROUTINE_DAYS, routineTime, type RoutineDay, type WeeklyRun } from '@/lib/agent-skills/routine'

/** What Hem's first block says about the bank rows besides the pick itself (first-thing.ts). */
export interface FirstThingFacts {
  /** The bank rows still to book, and every bank row in the company. */
  bankRows: { open: number; total: number }
  skatteverketConnected: boolean
  nextDeadline: { title: string; dueDate: string } | null
  /** Own verifikat booked today. */
  bookedToday: number
  /** An agent prepared proposals within JUST_PREPARED_HOURS: what it left is the person's. */
  justPrepared: boolean
  /** The weekly run this person has asked Claude for (standingWeeklyRun), or null: it can be offered. */
  weekly: WeeklyRun | null
  /** The day it comes round next (YYYY-MM-DD), once a scheduled run has been seen here; else null. */
  nextRunDay: string | null
}

/**
 * The weekly run that stands: the choice this person made (ui_state), while a
 * scheduled run has been seen lately or Claude took the request so recently
 * that the first one can still be ahead. Otherwise null, and it is offered
 * again: the text was never sent, the schedule never confirmed, or it has
 * stopped.
 */
export function standingWeeklyRun({ choice, askedAt, begun, runSeen, now }: {
  choice: { day: string; time: string } | null | undefined
  /** When they asked (ISO, ui_state.weekly_run_answered). */
  askedAt: string | null | undefined
  /** Claude has begun the bookkeeping since they asked (hasBookkeepRunSince): pressing alone schedules nothing. */
  begun: boolean
  runSeen: boolean
  now: Date
}): WeeklyRun | null {
  if (!choice || !(ROUTINE_DAYS as readonly string[]).includes(choice.day)) return null
  const awaited = begun && askedAt ? now.getTime() - Date.parse(askedAt) < RUN_SEEN_DAYS * 86_400_000 : false
  return runSeen || awaited ? { day: choice.day as RoutineDay, time: routineTime(choice.time) } : null
}

/** Claude holds the schedule: the next run is named only when a scheduled one has reached Accounted. */
export function nextRunDayOf(weekly: WeeklyRun | null, runSeen: boolean, now: Date): string | null {
  return weekly && runSeen ? nextWeeklyRunDay(weekly, now) : null
}
