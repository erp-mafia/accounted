import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  advanceSuggestionReach,
  forgetNearSuggestions,
  nextSuggestionBatch,
  suggestionReachMarker,
  SUGGESTION_BATCH_SIZE,
  SUGGESTION_FIRST_REACH,
} from '../suggestion-batches'

const ids = (n: number, from = 0) => Array.from({ length: n }, (_, i) => `tx-${from + i}`)

describe('nextSuggestionBatch', () => {
  it('asks for the first rows of the list, in its order, one batch at most', () => {
    const shown = ids(400)
    expect(nextSuggestionBatch(shown, new Set(), SUGGESTION_FIRST_REACH)).toEqual(ids(SUGGESTION_BATCH_SIZE))
  })

  it('skips the rows already asked for, so a row is asked for once', () => {
    const shown = ids(400)
    const asked = new Set(ids(SUGGESTION_BATCH_SIZE))
    expect(nextSuggestionBatch(shown, asked, SUGGESTION_FIRST_REACH)).toEqual(ids(SUGGESTION_BATCH_SIZE, SUGGESTION_BATCH_SIZE))
    // A row past the 50th: the old list asked for the first 50 and left it blank.
    expect(nextSuggestionBatch(shown, asked, SUGGESTION_FIRST_REACH)).toContain('tx-75')
  })

  it('stops at the reach, and asks for nothing once the reach is answered', () => {
    const shown = ids(400)
    const asked = new Set(ids(SUGGESTION_FIRST_REACH))
    expect(nextSuggestionBatch(shown, asked, SUGGESTION_FIRST_REACH)).toEqual([])
    expect(nextSuggestionBatch(shown, asked, SUGGESTION_FIRST_REACH + SUGGESTION_BATCH_SIZE)).toEqual(
      ids(SUGGESTION_BATCH_SIZE, SUGGESTION_FIRST_REACH),
    )
  })

  it('asks first for the rows the reach took in last, where the person is after a jump', () => {
    const shown = ids(1000)
    const asked = new Set(ids(SUGGESTION_FIRST_REACH))
    const reach = 600
    expect(nextSuggestionBatch(shown, asked, reach)).toEqual(ids(SUGGESTION_BATCH_SIZE, reach - SUGGESTION_FIRST_REACH))
    // Once those are answered, the rows above them, from the top.
    const near = new Set([...asked, ...ids(SUGGESTION_FIRST_REACH, reach - SUGGESTION_FIRST_REACH)])
    expect(nextSuggestionBatch(shown, near, reach)).toEqual(ids(SUGGESTION_BATCH_SIZE, SUGGESTION_FIRST_REACH))
  })

  it('names the same next batch before and after a batch lands when the reach moved while it was in flight', () => {
    // Replays the stall: the first batch is in flight, the person jumps down
    // the list, the batch lands. The next batch is the same string before
    // and after the landing, so the effect must also run on the landing
    // itself (the asked set is one of its dependencies, checked below).
    const shown = ids(1000)
    const inFlight = nextSuggestionBatch(shown, new Set(), SUGGESTION_FIRST_REACH)
    expect(inFlight).toEqual(ids(SUGGESTION_BATCH_SIZE))
    const reach = 600
    const beforeLanding = nextSuggestionBatch(shown, new Set(), reach)
    const landed = new Set(inFlight)
    const afterLanding = nextSuggestionBatch(shown, landed, reach)
    expect(afterLanding.join(',')).toBe(beforeLanding.join(','))
    // A next batch is chosen once the effect runs: the rows where the person landed.
    expect(afterLanding).toEqual(ids(SUGGESTION_BATCH_SIZE, reach - SUGGESTION_FIRST_REACH))
  })

  it('asks a partial batch when the reach covers the end of the list', () => {
    expect(nextSuggestionBatch(ids(130), new Set(ids(SUGGESTION_FIRST_REACH)), 150)).toEqual(ids(30, SUGGESTION_FIRST_REACH))
    expect(nextSuggestionBatch(['b', 'd'], new Set(['a', 'c']), 3)).toEqual(['b', 'd'])
  })

  it('waits with a partial batch whose rows all lie in the last batch of the reach, below the screen', () => {
    // A booking shifted one unasked row into the reach at its far end.
    const asked = new Set(ids(SUGGESTION_FIRST_REACH - 1))
    expect(nextSuggestionBatch(ids(400), asked, SUGGESTION_FIRST_REACH)).toEqual([])
    // Once the reach moves on, it goes out with a full batch.
    expect(nextSuggestionBatch(ids(400), asked, SUGGESTION_FIRST_REACH + SUGGESTION_BATCH_SIZE)).toHaveLength(SUGGESTION_BATCH_SIZE)
  })

  it('asks a partial batch that holds a row above the last batch of the reach, where the person is', () => {
    // A new row arrived at the top of the list.
    const asked = new Set(ids(SUGGESTION_FIRST_REACH - 1, 1))
    expect(nextSuggestionBatch(ids(400), asked, SUGGESTION_FIRST_REACH)).toEqual(['tx-0'])
  })
})

describe('forgetNearSuggestions', () => {
  const shown = ids(1000)

  it('forgets the rows near the person after a booking, so they are asked once more', () => {
    const asked = new Set(ids(300))
    const next = forgetNearSuggestions(asked, shown, 300)
    // The last SUGGESTION_FIRST_REACH rows of the reach, nothing else.
    expect(ids(SUGGESTION_FIRST_REACH, 200).every((id) => !next.has(id))).toBe(true)
    expect(ids(200).every((id) => next.has(id))).toBe(true)
    expect(next.size).toBe(300 - SUGGESTION_FIRST_REACH)
    // Asked again nearest first: the next batch is the first of those rows.
    expect(nextSuggestionBatch(shown, next, 300)).toEqual(ids(SUGGESTION_BATCH_SIZE, 200))
  })

  it('at the top of the list forgets the first rows only', () => {
    const next = forgetNearSuggestions(new Set(ids(SUGGESTION_FIRST_REACH)), shown, SUGGESTION_FIRST_REACH)
    expect(next.size).toBe(0)
  })

  it('is bounded by the window whatever the reach, and keeps the same set when nothing near was asked', () => {
    const asked = new Set(ids(1000))
    expect(asked.size - forgetNearSuggestions(asked, shown, 900).size).toBe(SUGGESTION_FIRST_REACH)
    const elsewhere = new Set(ids(50))
    expect(forgetNearSuggestions(elsewhere, shown, 600)).toBe(elsewhere)
  })
})

describe('suggestionReachMarker', () => {
  it('names no row when the reach covers the list', () => {
    expect(suggestionReachMarker(ids(SUGGESTION_FIRST_REACH), SUGGESTION_FIRST_REACH)).toBeNull()
    expect(suggestionReachMarker(ids(10), SUGGESTION_FIRST_REACH)).toBeNull()
  })

  it("names the first row of the reach's last batch, a batch ahead of the reach's end", () => {
    const shown = ids(400)
    expect(suggestionReachMarker(shown, SUGGESTION_FIRST_REACH)).toBe(`tx-${SUGGESTION_FIRST_REACH - SUGGESTION_BATCH_SIZE}`)
    expect(suggestionReachMarker(shown, SUGGESTION_FIRST_REACH + SUGGESTION_BATCH_SIZE)).toBe(`tx-${SUGGESTION_FIRST_REACH}`)
  })
})

describe('advanceSuggestionReach', () => {
  const shown = ids(1000)

  it('keeps the reach while its marker is below the screen', () => {
    expect(advanceSuggestionReach(shown, SUGGESTION_FIRST_REACH, () => false)).toBe(SUGGESTION_FIRST_REACH)
  })

  it('moves a batch further when the marker comes on screen', () => {
    const onScreen = new Set([`tx-${SUGGESTION_FIRST_REACH - SUGGESTION_BATCH_SIZE}`])
    expect(advanceSuggestionReach(shown, SUGGESTION_FIRST_REACH, (id) => onScreen.has(id))).toBe(
      SUGGESTION_FIRST_REACH + SUGGESTION_BATCH_SIZE,
    )
  })

  it('moves past every marker a jump went by, in one step', () => {
    // Rows up to tx-620 are on screen or above it.
    const reached = (id: string) => Number(id.slice(3)) <= 620
    expect(advanceSuggestionReach(shown, SUGGESTION_FIRST_REACH, reached)).toBe(700)
  })

  it('stops at the end of the list', () => {
    expect(advanceSuggestionReach(ids(120), SUGGESTION_FIRST_REACH, () => true)).toBe(SUGGESTION_FIRST_REACH + SUGGESTION_BATCH_SIZE)
  })
})

describe('Bankrader asks for suggestions in batches', () => {
  const root = join(__dirname, '../../../..')
  const page = readFileSync(join(root, 'src/app/(dashboard)/transactions/page.tsx'), 'utf8')
  const route = readFileSync(join(root, 'src/app/api/transactions/suggest-categories/route.ts'), 'utf8')

  it('the route reads the batch size the page asks in', () => {
    expect(route).toContain('transaction_ids.slice(0, SUGGESTION_BATCH_SIZE)')
    expect(page).toContain('nextSuggestionBatch(suggestionShownIds, suggestionsAsked, suggestionReach)')
    expect(page).not.toMatch(/\.slice\(0, 50\)/)
  })

  it('merges every answer into what is there instead of replacing it', () => {
    expect(page).toContain('setTemplateSuggestions((prev) => ({ ...prev, ...data.template_suggestions }))')
    // The salary hints merge as one read would give them: one leg, one row.
    expect(page).toContain('setSalaryPayouts((prev) => mergeSalaryRunPayouts(prev, data.salary_payouts ?? {}, (id) => rows.get(id)))')
    expect(page).toContain('setSalaryRunsToBook((prev) => ({ ...prev, ...data.salary_runs_to_book }))')
    expect(page).not.toMatch(/setTemplateSuggestions\(data\./)
    expect(page).not.toMatch(/setSalaryPayouts\(data\./)
    expect(page).not.toMatch(/setSalaryRunsToBook\(data\./)
  })

  it('keeps one batch in flight, cancellable, and stops a scope on a failed one', () => {
    expect(page).toContain('if (suggestionRunRef.current) return')
    // The landing of a batch runs the effect again even when the next key is the same string.
    expect(page).toContain('}, [companyId, suggestionBatchKey, suggestionScope, suggestionsAsked, suggestionsStoppedIn, tabVisible, transactions])')
    expect(page).toContain('signal: controller.signal')
    expect(page).toContain('if (controller.signal.aborted) return')
    expect(page).toContain('setSuggestionsStoppedIn(scope)')
    expect(page).toContain('suggestionsStoppedIn === suggestionScope')
    expect(page).toContain('!tabVisible')
  })

  it('asks the rows near the person again after a booking: once per booking, once per batch booking', () => {
    const finish = page.slice(page.indexOf('function finishBooking('), page.indexOf('async function runCategorize('))
    expect(finish).toContain('if (journalEntryCreated && !silent) askNearSuggestionsAgain()')
    const batch = page.slice(page.indexOf('async function handleBatchCategorize('), page.indexOf('async function undoBatchCategorize('))
    expect(batch.match(/askNearSuggestionsAgain\(\)/g)).toHaveLength(1)
    expect(batch).toContain('if (undoableIds.length > 0) askNearSuggestionsAgain()')
    // A batch asked before the booking lands without marking its rows asked.
    expect(page).toContain('if (!askedBeforeABooking) for (const id of ids) next.add(id)')
  })

  it('cancels the batch in flight at the company switch, with the rest of the page state', () => {
    const block = page.slice(page.indexOf('if (scopeCompanyId !== companyId) {'))
    const body = block.slice(0, block.indexOf('\n  }\n'))
    expect(body).toContain('suggestionRunRef.current?.controller.abort()')
    expect(body).toContain('setTemplateSuggestions({})')
    expect(body).toContain('setDirectBooking(null)')
    expect(body).toContain('setSuggestionsAsked(new Set())')
  })
})
