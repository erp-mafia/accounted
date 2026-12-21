import { describe, expect, it } from 'vitest'
import { resolveNavPlace } from '@/components/dashboard/nav-v3'
import { CAME_FROM_PARAM, KALLOR_HREF, cameFromForPage, cameFromOf, withCameFrom } from '../came-from'
import { WAYS_IN_HREF } from '../settings-sections'

describe('withCameFrom', () => {
  it('adds the origin, keeping the query and the fragment', () => {
    expect(withCameFrom('/settings/peppol', 'kallor')).toBe('/settings/peppol?fran=kallor')
    expect(withCameFrom('/import?mode=stripe', 'kallor')).toBe('/import?mode=stripe&fran=kallor')
    expect(withCameFrom('/settings/banking#konton', 'inkorg')).toBe('/settings/banking?fran=inkorg#konton')
  })

  it('leaves the link as it is without an origin', () => {
    expect(withCameFrom('/settings/peppol', null)).toBe('/settings/peppol')
  })
})

describe('cameFromOf', () => {
  it('reads only the origins it knows, never a path', () => {
    expect(cameFromOf('kallor')).toBe('kallor')
    expect(cameFromOf('installningar-kallor')).toBe('installningar-kallor')
    expect(cameFromOf('/att-gora/kallor')).toBeNull()
    expect(cameFromOf('https://example.com')).toBeNull()
    expect(cameFromOf('toString')).toBeNull()
    expect(cameFromOf(null)).toBeNull()
  })
})

describe('cameFromForPage', () => {
  it('knows Källor under Att göra and under Inställningar, and the Inkorg', () => {
    expect(cameFromForPage(KALLOR_HREF)).toBe('kallor')
    expect(cameFromForPage(WAYS_IN_HREF)).toBe('installningar-kallor')
    expect(cameFromForPage('/att-gora')).toBe('inkorg')
    expect(cameFromForPage('/settings/connections')).toBeNull()
  })
})

describe('the menu on a page opened from Källor', () => {
  it('keeps Att göra shown on a settings page and on Importera', () => {
    expect(resolveNavPlace('/settings/peppol', `${CAME_FROM_PARAM}=kallor`)?.area).toBe('todo')
    expect(resolveNavPlace('/import', `mode=stripe&${CAME_FROM_PARAM}=kallor`)?.area).toBe('todo')
  })

  it('lights the Inkorg row for a page opened from the Inkorg', () => {
    expect(resolveNavPlace('/settings/banking', `${CAME_FROM_PARAM}=inkorg`)).toEqual({ area: 'todo', href: '/att-gora' })
  })

  it('leaves a page opened from Inställningar › Källor in Inställningar, and every other page where its URL puts it', () => {
    expect(resolveNavPlace('/settings/peppol', `${CAME_FROM_PARAM}=installningar-kallor`)?.area).not.toBe('todo')
    expect(resolveNavPlace('/settings/peppol', `${CAME_FROM_PARAM}=nowhere`)).toEqual(resolveNavPlace('/settings/peppol'))
  })
})
