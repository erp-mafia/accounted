/**
 * Deleting a trip in the körjournal: a trip booked meanwhile is refused by
 * the route with its reason (409, the underlag is kept), and the page shows
 * that sentence as the save does, instead of a bare "could not be removed".
 * The row button waits while the delete runs, so a second press cannot reach
 * the route after the first removed the trip. Components are not rendered in
 * this suite (vitest runs in `node`), so the wiring is pinned on the source.
 */
import { describe, it, expect } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'

const page = fs.readFileSync(path.resolve(__dirname, '../mileage/page.tsx'), 'utf8')
const deleteBody = page.slice(
  page.indexOf('const deleteTrip = async'),
  page.indexOf('const openBook = ')
)

describe('körjournal delete', () => {
  it('shows the server sentence, with the old line as the fallback', () => {
    expect(deleteBody).toContain('await res.json().catch(() => null)')
    expect(deleteBody).toMatch(
      /getErrorMessage\(body, \{ locale: errorLocale, fallback: t\('delete_error'\) \}\)/
    )
  })

  it('reads the list again when the row on screen was out of date', () => {
    expect(deleteBody).toMatch(/res\.status === 404 \|\| res\.status === 409\) await loadTrips\(\)/)
  })

  it('runs one delete at a time and the row button waits for it', () => {
    expect(deleteBody).toContain('if (deletingId) return')
    expect(deleteBody).toContain('setDeletingId(trip.id)')
    expect(deleteBody).toMatch(/finally \{\s*setDeletingId\(null\)/)
    const button = page.slice(page.indexOf("aria-label={t('delete_trip')}"))
    expect(button.slice(0, 300)).toContain('loading={deletingId === trip.id}')
  })
})
