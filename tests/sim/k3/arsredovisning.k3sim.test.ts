/**
 * The K3 case's two årsredovisningar against the answer key, read from the
 * iXBRL files as they were written: resultaträkning, balansräkning, the
 * changes in eget kapital with the transition's row, the kassaflödesanalys, the
 * anläggningsnot, the ställda säkerheter, the resultatdisposition and the
 * flerårsöversikt, both years of each. To the krona: the case has no öre.
 *
 * A mindre företag's K3 årsredovisning has no note on uppskjuten skatt (ÅRL
 * 5 kap. 36 §, K3 29.34-29.36 ask a större företag for one): the deferred tax
 * is judged in the balansräkning and in the year's tax.
 */
import fs from 'node:fs'
import { describe, expect, it } from 'vitest'
import { createToolPgClient } from '@/tests/tool-pg/client'
import { installSimClock, setSimDay } from '../clock'
import { SimDoors } from '../doors'
import { computeK3AnswerKey, expectedFacts } from './answer-key'
import type { K3State } from './build'
import { generateK3Company, K3_YEARS } from './generate'
import { readFacts } from './ixbrl-facts'
import { k3File, K3_STATE_FILE } from './paths'

const state = JSON.parse(fs.readFileSync(K3_STATE_FILE, 'utf8')) as K3State
const doors = new SimDoors(createToolPgClient(), state.companyId, state.userId)
const key = computeK3AnswerKey()

describe.each(K3_YEARS)('årsredovisning %i, K3', (year) => {
  const stated = readFacts(fs.readFileSync(k3File(year, 'xhtml'), 'utf8'))

  it.each(Object.entries(expectedFacts(key, year)))('states %s as %d', (name, amount) => {
    // A row with nothing on it may be left out; every copy of one that is there says the same.
    expect([...new Set(stated.get(name) ?? [0])]).toEqual([amount + 0])
  })

  it('passes the pre-flight of the filing', async () => {
    const meeting = generateK3Company().find((event) => event.type === 'annual_meeting' && event.year === year)!
    installSimClock()
    setSimDay(meeting.date)
    const { issues } = await doors.call('gnubok_validate_arsredovisning_ixbrl', {
      fiscal_period_id: state.fiscalPeriods[year],
      version_id: state.versions[year],
    })
    expect((issues as Array<{ severity: string }>).filter((issue) => issue.severity === 'error')).toEqual([])
  })
})
