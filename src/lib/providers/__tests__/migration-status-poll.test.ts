/**
 * The migration progress view reads a job's status every 2.5 s for the first
 * minute and every 10 s after that, reads nothing while its tab is hidden and
 * reads at once when it is shown again. The delay is a pure function of the
 * reads made; the view's wiring is pinned on its source (components are not
 * rendered in this suite, which runs in `node`).
 */
import { describe, it, expect } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'
import {
  MIGRATION_STATUS_FAST_POLL_MS,
  MIGRATION_STATUS_FAST_WINDOW_MS,
  MIGRATION_STATUS_SLOW_POLL_MS,
  migrationStatusPollDelay,
} from '@/lib/providers/migration-status-poll'

describe('migrationStatusPollDelay', () => {
  it('is 2.5 s for the reads of the first minute, then 10 s', () => {
    expect(MIGRATION_STATUS_FAST_POLL_MS).toBe(2_500)
    expect(MIGRATION_STATUS_SLOW_POLL_MS).toBe(10_000)
    expect(MIGRATION_STATUS_FAST_WINDOW_MS).toBe(60_000)
    expect(migrationStatusPollDelay(1)).toBe(2_500)
    expect(migrationStatusPollDelay(23)).toBe(2_500)
    expect(migrationStatusPollDelay(24)).toBe(10_000)
    expect(migrationStatusPollDelay(500)).toBe(10_000)
  })

  it('reads 24 times in the first minute, at a fraction of the reads over an hour', () => {
    let at = 0
    let reads = 0
    let inFirstMinute = 0
    while (at < 3_600_000) {
      reads += 1
      if (at < 60_000) inFirstMinute += 1
      at += migrationStatusPollDelay(reads)
    }
    expect(inFirstMinute).toBe(24)
    // At a steady 2.5 s an hour was 1 440 reads.
    expect(reads).toBeLessThan(1_440 / 3)
  })
})

describe('ProviderMigrationProgress polling', () => {
  const src = fs.readFileSync(
    path.resolve(__dirname, '../../../components/extensions/general/ProviderMigrationProgress.tsx'),
    'utf8',
  )
  const effect = src.slice(src.indexOf('async function poll()'), src.indexOf('}, [jobId, refresh])'))

  it('waits by the shared delay, never a fixed one', () => {
    expect(effect).toContain('migrationStatusPollDelay(polls)')
    expect(effect).not.toContain('}, 2500)')
  })

  it('reads nothing while the tab is hidden and reads at once when it is shown', () => {
    expect(effect).toContain("if (document.visibilityState !== 'visible') return")
    expect(effect).toContain("document.addEventListener('visibilitychange', onVisibilityChange)")
    expect(effect).toContain("document.removeEventListener('visibilitychange', onVisibilityChange)")
    const onShow = effect.slice(effect.indexOf('function onVisibilityChange()'))
    expect(onShow).toContain('reading || done')
    expect(onShow).toContain('void poll()')
  })

  it('keeps the 30 s nudge and stops for good on every stop condition', () => {
    expect(effect).toContain('if (Date.now() - lastNudge > 30_000) {')
    expect(effect).toMatch(/state === 'completed'\) \{\s*done = true/)
    expect(effect).toContain("if (data.data.job.state === 'needs_attention') { done = true; return }")
    expect(effect).toContain("if (failureEndsPolling(failure)) { done = true; setDisconnected('stopped'); return }")
  })
})
