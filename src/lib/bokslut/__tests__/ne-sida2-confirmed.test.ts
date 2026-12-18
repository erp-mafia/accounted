import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { NEDeclaration } from '@/lib/reports/ne-bilaga/types'

vi.mock('../enskild-firma/declaration-inputs', () => ({ loadNeDeclarationInputs: vi.fn() }))
vi.mock('../enskild-firma/ef-declaration-preview', () => ({ computeEfDeclarationPreview: vi.fn() }))

import { loadNeDeclarationInputs } from '../enskild-firma/declaration-inputs'
import { computeEfDeclarationPreview } from '../enskild-firma/ef-declaration-preview'
import { confirmedSida2Fields, neSida1Answers, withConfirmedNeSida2 } from '../enskild-firma/ne-sida2-confirmed'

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
    expect(result.warnings.at(-1)).toContain('R34 bekräftades med 19000 kr men är nu 20000 kr')
  })

  it('checks the confirmed figures against the declaration it files, not a second build', async () => {
    vi.mocked(loadNeDeclarationInputs).mockResolvedValue({ inputs: { confirmedSida2: { R43: 25_000 } }, source: 'saved' })
    vi.mocked(computeEfDeclarationPreview).mockResolvedValue({ rutor: RUTOR } as never)
    await withConfirmedNeSida2({} as never, 'co', 'fp', declaration)
    expect(vi.mocked(computeEfDeclarationPreview).mock.calls[0][4]).toBe(declaration)
  })

  it('files nothing from figures or answers carried from last year, nor without confirmations', async () => {
    vi.mocked(loadNeDeclarationInputs).mockResolvedValue({
      inputs: { priorYearSchablonavdrag: 18_000, category: 'passive', uppdragstagare: true },
      source: 'carried',
    })
    const carried = await withConfirmedNeSida2({} as never, 'co', 'fp', declaration)
    expect(carried.sida2Confirmed).toEqual([])
    expect(carried.sida1).toEqual({ passiv: false })
    vi.mocked(loadNeDeclarationInputs).mockResolvedValue({ inputs: {}, source: 'saved' })
    expect((await withConfirmedNeSida2({} as never, 'co', 'fp', declaration)).sida2Confirmed).toEqual([])
    expect(computeEfDeclarationPreview).not.toHaveBeenCalled()
  })
})

describe('neSida1Answers: the owner answers sida 1, Accounted assumes nothing', () => {
  it('states what the owner answered, and passiv from the egenavgift category', () => {
    expect(
      neSida1Answers({ category: 'passive', verksamhetensArt: 'Frisör', vanligtArsbokslut: false, uppdragstagare: true }),
    ).toEqual({ answers: { passiv: true, verksamhetensArt: 'Frisör', vanligtArsbokslut: false, uppdragstagare: true }, warnings: [] })
  })

  it('warns for each question not answered, quoting Skatteverket', () => {
    const { answers, warnings } = neSida1Answers({})
    expect(answers).toEqual({ passiv: false })
    expect(warnings).toHaveLength(2)
    expect(warnings[0]).toContain('Du som har gjort ett vanligt årsbokslut enligt allmänna principer ska kryssa i denna ruta.')
    expect(warnings[1]).toContain('Kryssa i ja-rutan om ditt årsbokslut har upprättats med hjälp av en uppdragstagare')
  })
})
