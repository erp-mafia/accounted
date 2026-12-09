import { describe, expect, it } from 'vitest'
import type { ApiKeyScope } from '@/lib/auth/scope-catalog'
import { getEndpointForOperation } from '@/lib/api/v1/registry'
// Side-effect import: populates the endpoint registry from every v1 route file.
import '@/lib/api/v1/load-routes'
import type { NavGateContext } from '../nav-gates'
import {
  MOBILE_SCREEN_DOORS,
  MOBILE_TILE_MENU_ROWS,
  menuRowsFor,
  mobileTilesFor,
  type MobileTileInputs,
} from '../mobile-tiles'

function nav(overrides: Partial<NavGateContext> = {}): NavGateContext {
  return {
    entityType: 'aktiebolag',
    surface: { hidden: [], notForLegalForm: [] },
    dimensionsEnabled: false,
    salesOrdersEnabled: false,
    quotesEnabled: true,
    hasWebshop: false,
    hasMileage: false,
    hasExpenseClaims: false,
    hasPosSales: false,
    hasSpend: false,
    arkivEnabled: false,
    agentsEnabled: false,
    inkorgV2Enabled: true,
    autogiroEnabled: false,
    capabilities: [],
    hiddenNavHrefs: new Set(),
    ...overrides,
  }
}

const APP_SCOPES: ApiKeyScope[] = [
  'companies:read',
  'documents:read',
  'documents:write',
  'invoices:read',
  'invoices:write',
  'customers:read',
  'articles:read',
]

function inputs(overrides: Partial<MobileTileInputs> = {}): MobileTileInputs {
  return { nav: nav(), role: 'owner', keyScopes: APP_SCOPES, writeRefusal: null, testKey: false, ...overrides }
}

const ids = (i: MobileTileInputs) => mobileTilesFor(i).map((t) => t.id)

describe('mobileTilesFor', () => {
  it('opens capture, inbox and invoices for an owner with an app key', () => {
    expect(mobileTilesFor(inputs())).toEqual([
      { id: 'capture' },
      { id: 'inbox' },
      { id: 'invoices', can_create: true, can_send: true },
    ])
  })

  it.each(['admin', 'member'])('opens the same tiles for %s', (role) => {
    expect(ids(inputs({ role }))).toEqual(['capture', 'inbox', 'invoices'])
  })

  it('opens the inbox either way the company has it: the Inkorg page or the Underlag workspace', () => {
    expect(ids(inputs({ nav: nav({ inkorgV2Enabled: false }) }))).toEqual(['capture', 'inbox', 'invoices'])
  })

  it('gives a viewer the reading tiles only: no capture, no create or send', () => {
    const tiles = mobileTilesFor(inputs({ role: 'viewer', writeRefusal: 'ROLE_READ_ONLY' }))
    expect(tiles).toEqual([{ id: 'inbox' }, { id: 'invoices', can_create: false, can_send: false }])
  })

  it('gives the invoicing-only role invoices and nothing of the inbox, whatever the key holds', () => {
    expect(mobileTilesFor(inputs({ role: 'invoicer' }))).toEqual([
      { id: 'invoices', can_create: true, can_send: true },
    ])
  })

  it('opens no capture for a key without documents:write', () => {
    const keyScopes = APP_SCOPES.filter((s) => s !== 'documents:write')
    expect(ids(inputs({ keyScopes }))).toEqual(['inbox', 'invoices'])
  })

  it('reads invoices:draft from a key holding invoices:write, and tells create from send', () => {
    const draftOnly = inputs({ keyScopes: ['invoices:read', 'invoices:draft'] })
    expect(mobileTilesFor(draftOnly)).toEqual([{ id: 'invoices', can_create: true, can_send: false }])
  })

  it('opens neither capture nor inbox where the inbox module is switched off', () => {
    const off = nav({ surface: { hidden: ['inbox'], notForLegalForm: [] } })
    expect(ids(inputs({ nav: off }))).toEqual(['invoices'])
  })

  it('opens no invoices tile where the invoicing module is switched off', () => {
    const off = nav({ surface: { hidden: ['invoicing'], notForLegalForm: [] } })
    expect(ids(inputs({ nav: off }))).toEqual(['capture', 'inbox'])
  })

  it('closes the writes on a read-only connection and on a test key', () => {
    expect(ids(inputs({ writeRefusal: 'CONNECTION_READ_ONLY' }))).toEqual(['inbox', 'invoices'])
    const testKey = mobileTilesFor(inputs({ testKey: true }))
    expect(testKey).toEqual([{ id: 'inbox' }, { id: 'invoices', can_create: false, can_send: false }])
  })

  it('follows a brand that hides the page', () => {
    const hidden = nav({ hiddenNavHrefs: new Set(['/invoices']) })
    expect(ids(inputs({ nav: hidden }))).toEqual(['capture', 'inbox'])
  })

  it('opens nothing for a key with no scope the screens need', () => {
    expect(mobileTilesFor(inputs({ keyScopes: ['reports:read'] }))).toEqual([])
  })
})

describe('the tiles follow real menu rows and real endpoints', () => {
  it('names only hrefs that are rows of the web menu', () => {
    for (const [tile, hrefs] of Object.entries(MOBILE_TILE_MENU_ROWS)) {
      for (const href of hrefs) {
        expect(menuRowsFor([href]).length, `${tile}: ${href} is no menu row`).toBeGreaterThan(0)
      }
    }
  })

  it('holds each screen door to the operation, method and scope the v1 registry has', () => {
    for (const door of Object.values(MOBILE_SCREEN_DOORS)) {
      const endpoint = getEndpointForOperation(door.operation, door.method)
      expect(endpoint, `${door.method} ${door.operation} is not a registered v1 endpoint`).toBeDefined()
      expect(endpoint?.scope).toBe(door.scope)
    }
  })
})
