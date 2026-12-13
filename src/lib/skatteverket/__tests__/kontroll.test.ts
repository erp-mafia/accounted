import { describe, expect, it } from 'vitest'
import { kontrollErrorCount, kontrollErrors, readKontrollResultat } from '../kontroll'
import {
  KONTROLLERA_WARNING_ONLY,
  RAML_KONTROLLERA_POST,
  RAML_LAS_PUT,
  RAML_UTKAST_POST,
} from '@/tests/fixtures/skatteverket-momsdeklaration'

describe('readKontrollResultat', () => {
  it("reads the Kontrollera answer as the RAML gives it: status and resultat at the top level", () => {
    const kontroll = readKontrollResultat(RAML_KONTROLLERA_POST)

    expect(kontroll).toEqual({
      status: 'ERROR',
      resultat: [{ status: 'ERROR', kod: '49', beskrivning: 'Det måste finnas ett belopp i fält 49.' }],
    })
    expect(kontrollErrorCount(kontroll)).toBe(1)
    expect(kontrollErrors(kontroll).map((finding) => finding.kod)).toEqual(['49'])
  })

  it('reads the utkast and lås answers, which nest it under kontrollResultat', () => {
    expect(readKontrollResultat(RAML_UTKAST_POST)).toEqual({ status: 'OK', resultat: [] })
    expect(readKontrollResultat(RAML_LAS_PUT)).toEqual({ status: 'OK', resultat: [] })
  })

  it('still reads a Kontrollera answer nested the way it was once mocked', () => {
    const kontroll = readKontrollResultat({ kontrollResultat: RAML_KONTROLLERA_POST })

    expect(kontrollErrorCount(kontroll)).toBe(1)
  })

  it('keeps a rimlighetskontroll as a finding that is no error', () => {
    const kontroll = readKontrollResultat(KONTROLLERA_WARNING_ONLY)

    expect(kontroll?.status).toBe('WARNING')
    expect(kontroll?.resultat).toHaveLength(1)
    expect(kontroll?.resultat?.[0]).toMatchObject({ status: 'WARNING', kod: '10' })
    expect(kontrollErrorCount(kontroll)).toBe(0)
  })

  it('counts a status of ERROR without an itemised finding as one error', () => {
    expect(kontrollErrorCount(readKontrollResultat({ status: 'ERROR', resultat: [] }))).toBe(1)
    expect(kontrollErrorCount(readKontrollResultat({ status: 'ERROR' }))).toBe(1)
  })

  it('reads an OK answer as no finding', () => {
    const kontroll = readKontrollResultat({ status: 'OK', resultat: [] })

    expect(kontroll).toEqual({ status: 'OK', resultat: [] })
    expect(kontrollErrorCount(kontroll)).toBe(0)
  })

  it('drops findings it cannot read and writes a numeric kod as text', () => {
    const kontroll = readKontrollResultat({
      status: 'ERROR',
      resultat: [null, 'ERROR', { status: 'INFO', kod: '05' }, { status: 'ERROR', kod: 49, beskrivning: 7 }],
    })

    expect(kontroll?.resultat).toEqual([{ status: 'ERROR', kod: '49', beskrivning: '' }])
  })

  it('is null for an answer that carries no kontrollresultat', () => {
    expect(readKontrollResultat(null)).toBeNull()
    expect(readKontrollResultat('OK')).toBeNull()
    expect(readKontrollResultat([RAML_KONTROLLERA_POST])).toBeNull()
    expect(readKontrollResultat({ sparad: true, kontrollResultat: null })).toBeNull()
    expect(readKontrollResultat({ status: 'PENDING' })).toBeNull()
    expect(kontrollErrorCount(null)).toBe(0)
  })
})
