import { readFileSync } from 'node:fs'
import path from 'node:path'
import yaml from 'js-yaml'
import { describe, expect, it } from 'vitest'
import { matches } from '../../src/lib/cron/schedule'

/**
 * The cron sidecar starts every job due in a minute at the same moment:
 * supercronic forks `/bin/sh -c "curl ..."` for each one and parks a thread
 * waiting on it, and every process and thread counts against the container's
 * pids_limit. At 30 the limit no longer covered the crontab: with 14 jobs due
 * at hh:45, half of them failed with "fork/exec /bin/sh: resource temporarily
 * unavailable", and the busiest minutes start more than 20. A job that loses
 * that race waits for its next slot, an hour or a day later.
 *
 * Measured on the sidecar: about two tasks per running job (curl and the
 * thread waiting on it) on top of supercronic's own threads, which grow with
 * the largest burst so far. Four per job at the busiest minute covers both
 * with room to spare, and a job added to vercel.json that tips the busiest
 * minute over the limit fails here instead of in an install.
 */
const TASKS_PER_JOB = 4

const ROOT = process.cwd()
const read = (file: string) => readFileSync(path.join(ROOT, file), 'utf8')

type ComposeFile = { services: Record<string, { pids_limit?: number | string }> }

/** The most jobs the crontab starts in one minute. Day fields are ignored: those jobs may coincide. */
function busiestMinute(crontab: string): number {
  const perMinute = new Map<number, number>()
  for (const raw of crontab.split('\n')) {
    const line = raw.trim()
    const fields = line.split(/\s+/)
    if (line === '' || line.startsWith('#') || fields.length < 6 || fields[0].includes('=')) continue
    const minutes = matches(fields[0], 0, 59)
    const hours = matches(fields[1], 0, 23)
    if (minutes === null || hours === null) throw new Error(`cannot read the schedule of: ${line}`)
    for (const hour of hours) {
      for (const minute of minutes) {
        const slot = hour * 60 + minute
        perMinute.set(slot, (perMinute.get(slot) ?? 0) + 1)
      }
    }
  }
  return Math.max(0, ...perMinute.values())
}

describe('docker-compose.yml: the cron sidecar can start its busiest minute', () => {
  const compose = yaml.load(read('docker-compose.yml')) as ComposeFile
  const busiest = busiestMinute(read('docker/crontab.self-hosted'))

  it('reads a busiest minute from the crontab', () => {
    expect(busiest).toBeGreaterThan(1)
  })

  it(`allows ${TASKS_PER_JOB} tasks per job due in the busiest minute`, () => {
    const limit = Number(compose.services.cron.pids_limit)
    expect(Number.isInteger(limit), 'the cron service sets no pids_limit').toBe(true)
    expect(limit).toBeGreaterThanOrEqual(TASKS_PER_JOB * busiest)
  })
})
