import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { NEDeclaration } from '@/lib/reports/ne-bilaga/types'

vi.mock('../enskild-firma/declaration-inputs', () => ({ loadNeDeclarationInputs: vi.fn() }))
vi.mock('../enskild-firma/ef-declaration-preview', () => ({ computeEfDeclarationPreview: vi.fn() }))

import { loadNeDeclarationInputs } from '../enskild-firma/declaration-inputs'
import { computeEfDeclarationPreview } from '../enskild-firma/ef-declaration-preview'
import { confirmedSida2Fields, withConfirmedNeSida2 } from '../enskild-firma/ne-sida2-confirmed'

const RUTOR = { R30: 0, R31: 0, R32: 0, R34: 20_000, R36: 0, R37: 0, R38: 0, R39: 0, R40: 18_000, R41: 21_000, R43: 25_000 }

describe('confirmedSida2Fields: the confirmed sida 2 figures that still hold', () => {
  it('keeps a figure the owner confirmed while it equals the preview, in the form order', () => {
    expect(confirmedSida2Fields({ R43: 25_000, R34: 20_000 }, RUTOR)).toEqual({
      fields: [
        { ruta: 'R34', amount: 20_000 },
        { ruta: 'R43', amount: 25_000 },
      ],
      moved: [],
    })
  })

  it('leaves out a figure that moved since it was confirmed, and names it', () => {
    expect(confirmedSida2Fields({ R43: 24_000, R40: 18_000 }, RUTOR)).toEqual({
      fields: [{ ruta: 'R40', amount: 18_000 }],
      moved: [{ ruta: 'R43', confirmed: 24_000, now: 25_000 }],
    })
  })

  it('carries nothing the owner did not confirm', () => {
    expect(confirmedSida2Fields({}, RUTOR)).toEqual({ fields: [], moved: [] })
  })
})

describe('withConfirmedNeSida2: the declaration both SRU doors file', () => {
  const declaration = { warnings: ['befintlig'] } as unknown as NEDeclaration
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it("adds this year's confirmed figures that hold, and warns for one that moved", async () => {
    vi.mocked(loadNeDeclarationInputs).mockResolvedValue({ inputs: { confirmedSida2: { R43: 25_000, R34: 19_000 } }, source: 'saved' })
    vi.mocked(computeEfDeclarationPreview).mockResolvedValue({ rutor: RUTOR } as never)
    const result = await withConfirmedNeSida2({} as never, 'co', 'fp', declaration)
    expect(result.sida2Confirmed).toEqual([{ ruta: 'R43', amount: 25_000 }])
    expect(result.warnings[0]).toBe('befintlig')
    expect(result.warnings[1]).toContain('R34 bekräftades med 19000 kr men är nu 20000 kr')
  })

  it('files nothing more from figures carried from last year or without confirmations', async () => {
    vi.mocked(loadNeDeclarationInputs).mockResolvedValue({ inputs: { priorYearSchablonavdrag: 18_000 }, source: 'carried' })
    expect(await withConfirmedNeSida2({} as never, 'co', 'fp', declaration)).toBe(declaration)
    vi.mocked(loadNeDeclarationInputs).mockResolvedValue({ inputs: {}, source: 'saved' })
    expect(await withConfirmedNeSida2({} as never, 'co', 'fp', declaration)).toBe(declaration)
    expect(computeEfDeclarationPreview).not.toHaveBeenCalled()
  })
})
