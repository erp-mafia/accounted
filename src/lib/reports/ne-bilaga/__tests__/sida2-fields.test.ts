import { describe, expect, it } from 'vitest'
import officialNeFields from '../official-ne-fields.json'
import { NE_SIDA2_FIELD_CODES, NE_SIDA2_RUTOR, neSida2Writable } from '../sida2-fields'

type FieldTable = Record<string, { row: string | null; type: string }>

describe('NE sida 2 fält codes after R29', () => {
  it("match Skatteverket's field tables in every edition, with each field's type", () => {
    for (const [edition, table] of Object.entries(officialNeFields.tables)) {
      const fields = (table as { fields: FieldTable }).fields
      for (const ruta of NE_SIDA2_RUTOR) {
        const code = NE_SIDA2_FIELD_CODES[ruta]
        expect(fields[code]?.row, `${edition} ${ruta}`).toBe(ruta)
        // R39 (7712) and R41 (7713) are Numeriskt_A; the others Numeriskt_B.
        expect(fields[code]?.type, `${edition} ${ruta}`).toBe(ruta === 'R39' || ruta === 'R41' ? 'Numeriskt_A' : 'Numeriskt_B')
      }
    }
  })

  it('writes a non-zero whole amount, never a negative one in a Numeriskt_B field', () => {
    expect(neSida2Writable('R43', 25_000)).toBe(true)
    expect(neSida2Writable('R43', 0)).toBe(false)
    expect(neSida2Writable('R43', -1)).toBe(false)
    expect(neSida2Writable('R41', -1)).toBe(true)
    expect(neSida2Writable('R30', 10.5)).toBe(false)
  })
})
