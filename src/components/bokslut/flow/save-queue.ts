import type { ComplianceUpdateInput, NarrativeUpdateInput } from '@/lib/bokslut/arsredovisning/workflow-schemas'

/**
 * The order the årsredovisning flow's saves land in, shared by every step.
 *
 * A step saves through the routes the one-page årsredovisning uses, and the
 * routes store whatever arrives last. A step that is left and opened again is
 * a new instance of it, while a save the old one made can still be on the
 * way, so the order cannot be kept inside a step: saves to one route for one
 * year queue here, and the save made last lands last whichever step made it.
 *
 * What the saves sent is kept here too, until the report has been read again
 * after the last of them: a step opened again shows it at once, and holds its
 * approval back until the read is in.
 */

/** What a year's saves sent and the report does not show yet, by the route that stores it. */
export interface FlowSaveFields {
  compliance: Partial<ComplianceUpdateInput>
  narrative: Partial<NarrativeUpdateInput>
}

export type FlowSaveRoute = keyof FlowSaveFields

/** A year's saves, as the steps show them. */
export interface FlowSaves {
  /** From a save sent until the report has been read again after the year's last save. */
  saving: boolean
  sent: FlowSaveFields
}

export const NO_FLOW_SAVES: FlowSaves = { saving: false, sent: { compliance: {}, narrative: {} } }

// The tail of each queue, by year and route: settles when its last save has.
const queues = new Map<string, Promise<void>>()

/**
 * Run `save` once every save queued before it to the same route for the same
 * year has settled, and answer what it answers. A save that fails does not
 * hold up the next one.
 */
export function enqueueFlowSave<T>(periodId: string, route: FlowSaveRoute, save: () => Promise<T>): Promise<T> {
  const key = `${periodId}/${route}`
  const run = (queues.get(key) ?? Promise.resolve()).then(save)
  const settled = run.then(
    () => undefined,
    () => undefined, // Safe to ignore: whoever queued the save is answered with its failure; the queue only waits for it.
  )
  queues.set(key, settled)
  void settled.then(() => {
    if (queues.get(key) === settled) queues.delete(key)
  })
  return run
}

interface YearSaves {
  /** Saves queued or on the way. */
  sending: number
  /** Reads of the report queued or running. */
  reading: number
  /** The tail of the year's reads, which run one after another. */
  reads: Promise<void>
  sent: FlowSaveFields
  view: FlowSaves
}

// Only years with a save or a read still running are kept.
const years = new Map<string, YearSaves>()
const listeners = new Set<() => void>()

/** The year's saves now: NO_FLOW_SAVES when nothing is on the way. The same object until something changes. */
export function flowSaves(periodId: string): FlowSaves {
  return years.get(periodId)?.view ?? NO_FLOW_SAVES
}

/** Be told when any year's saves change (useSyncExternalStore). */
export function subscribeFlowSaves(listener: () => void): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

function changed(periodId: string, year: YearSaves) {
  if (year.sending === 0 && year.reading === 0) years.delete(periodId)
  else year.view = { saving: true, sent: year.sent }
  for (const listener of listeners) listener()
}

/**
 * A save has landed. The year's last one starts a read of the report, after
 * any read already running, so the last read in is one taken after the last
 * save; what was sent is let go when no save or read is left.
 */
function landed(periodId: string, readBack: () => Promise<void>): Promise<void> {
  const year = years.get(periodId)
  if (!year) return Promise.resolve()
  year.sending -= 1
  if (year.sending > 0) return Promise.resolve()
  year.reading += 1
  const read = year.reads
    .then(readBack)
    .then(
      () => undefined,
      () => undefined, // Safe to ignore: readBack tells the person itself when the read fails.
    )
    .then(() => {
      year.reading -= 1
      changed(periodId, year)
    })
  year.reads = read
  return read
}

/**
 * Send one of a year's saves: it waits its turn on its route
 * (enqueueFlowSave), what it sends shows in flowSaves(periodId) until the
 * report has been read again after the year's last save, and `readBack` reads
 * it. Answers what `save` answers, once the save has landed and the read it
 * started, if any, is in.
 */
export function sendFlowSave<R extends FlowSaveRoute, T>(
  periodId: string,
  route: R,
  fields: FlowSaveFields[R],
  { save, readBack }: { save: () => Promise<T>; readBack: () => Promise<void> },
): Promise<T> {
  let year = years.get(periodId)
  if (!year) {
    year = { sending: 0, reading: 0, reads: Promise.resolve(), sent: NO_FLOW_SAVES.sent, view: NO_FLOW_SAVES }
    years.set(periodId, year)
  }
  year.sending += 1
  const sent: Record<string, unknown> = { ...year.sent[route], ...fields }
  // A comparison-figure save changes only the posts it names
  // (comparison-figures.ts): what an earlier save sent for the other posts is
  // still on its way and stays shown.
  const earlierFigures = (year.sent[route] as FlowSaveFields['narrative']).comparison_figures
  const figures = (fields as FlowSaveFields['narrative']).comparison_figures
  if (earlierFigures && figures) sent.comparison_figures = { ...earlierFigures, ...figures }
  year.sent = { ...year.sent, [route]: sent }
  changed(periodId, year)
  return enqueueFlowSave(periodId, route, save).finally(() => landed(periodId, readBack))
}
