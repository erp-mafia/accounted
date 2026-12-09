import { describe, expect, it } from 'vitest'
import { readVatFilings, skvInstant, vatFilingAfterLock, vatLockOf } from '../inlamnat'
import { RAML_INLAMNAT_GET, inlamnadUppgift } from '@/tests/fixtures/skatteverket-momsdeklaration'

describe('skvInstant', () => {
  it('reads a time with Z or an offset as the instant it names', () => {
    expect(skvInstant('2025-09-06T09:14:39Z')).toBe('2025-09-06T09:14:39.000Z')
    expect(skvInstant('2025-09-06T11:14:39+02:00')).toBe('2025-09-06T09:14:39.000Z')
  })

  it("reads a time without a zone, like the RAML example's, as Swedish wall-clock time", () => {
    // Summer: Stockholm is two hours ahead of UTC.
    expect(skvInstant('2025-05-08T11:06:25.721357')).toBe('2025-05-08T09:06:25.721Z')
    // Winter: one hour.
    expect(skvInstant('2026-01-12T08:00:00')).toBe('2026-01-12T07:00:00.000Z')
    expect(skvInstant('2026-01-12T08:00')).toBe('2026-01-12T07:00:00.000Z')
  })

  it('reads nothing else', () => {
    for (const value of [null, undefined, 42, '', 'igår', '2026-02-30T10:00:00', '2026-01-12T25:00:00', '2026-01-12']) {
      expect(skvInstant(value)).toBeNull()
    }
  })
})

describe('readVatFilings', () => {
  it("reads Skatteverket's RAML example: the kvittensnummer and the filing time", () => {
    expect(readVatFilings(RAML_INLAMNAT_GET)).toEqual([
      { kvittensnummer: 'cedbf89f-a5ef-4cee-821f-a4cffcf6cc6c', filedAt: '2025-05-08T09:06:25.721Z' },
    ])
  })

  it('lists a corrected period newest first, whatever order Skatteverket gives', () => {
    const filings = readVatFilings([
      inlamnadUppgift('K-original', '2026-04-10T08:00:00Z'),
      inlamnadUppgift('K-rattelse', '2026-06-02T12:30:00Z'),
    ])
    expect(filings.map((filing) => filing.kvittensnummer)).toEqual(['K-rattelse', 'K-original'])
  })

  it('still reads one object, the shape this app once assumed, and the multi-read envelope', () => {
    expect(readVatFilings({ kvittensnummer: 'K-1', tidpunkt: '2026-11-02T11:55:43Z' })).toEqual([
      { kvittensnummer: 'K-1', filedAt: '2026-11-02T11:55:43.000Z' },
    ])
    expect(readVatFilings({ content: RAML_INLAMNAT_GET, access_denied: [] })).toHaveLength(1)
  })

  it('gives none for nothing on file or an unreadable answer', () => {
    expect(readVatFilings(null)).toEqual([])
    expect(readVatFilings('inlämnad')).toEqual([])
    expect(readVatFilings([])).toEqual([])
  })
})

describe('vatLockOf', () => {
  it('reads the lock the lock step stores, as JSON text or as an object', () => {
    const state = {
      status: 'draft_locked',
      lockedAt: '2026-06-01T10:00:00.000Z',
      kvittenserAtLock: ['K-original'],
      updatedAt: '2026-06-01T10:00:01.000Z',
    }
    const lock = { lockedAt: '2026-06-01T10:00:00.000Z', kvittenserAtLock: ['K-original'] }
    expect(vatLockOf(state)).toEqual(lock)
    expect(vatLockOf(JSON.stringify(state))).toEqual(lock)
  })

  it('takes updatedAt for a lock stored before lockedAt was, and no list', () => {
    expect(vatLockOf({ status: 'draft_locked', updatedAt: '2026-06-01T10:00:00.000Z' })).toEqual({
      lockedAt: '2026-06-01T10:00:00.000Z',
      kvittenserAtLock: null,
    })
  })

  it('holds no lock for any other state', () => {
    for (const state of [null, 'not json', { status: 'draft_saved' }, { status: 'signed' }]) {
      expect(vatLockOf(state)).toBeNull()
    }
  })
})

describe('vatFilingAfterLock', () => {
  const original = inlamnadUppgift('K-original', '2026-04-10T08:00:00Z')
  const correction = inlamnadUppgift('K-rattelse', '2026-06-02T12:30:00Z')

  it('a correction locked over a filed period is not signed while Skatteverket has only the earlier filing', () => {
    const lock = { lockedAt: '2026-06-01T10:00:00.000Z', kvittenserAtLock: ['K-original'] }
    expect(vatFilingAfterLock(readVatFilings([original]), lock)).toBeNull()
    expect(vatFilingAfterLock(readVatFilings([original, correction]), lock)).toMatchObject({
      kvittensnummer: 'K-rattelse',
    })
  })

  it('a first filing of the period settles a lock taken when nothing was on file', () => {
    const lock = { lockedAt: '2026-06-01T10:00:00.000Z', kvittenserAtLock: [] }
    expect(vatFilingAfterLock(readVatFilings([correction]), lock)).toMatchObject({ kvittensnummer: 'K-rattelse' })
  })

  it('a kvittensnummer on file at the lock never counts, even when its time reads later', () => {
    const lock = { lockedAt: '2026-06-01T10:00:00.000Z', kvittenserAtLock: ['K-original'] }
    const misdated = inlamnadUppgift('K-original', '2026-06-01T11:00:00Z')
    expect(vatFilingAfterLock(readVatFilings([misdated]), lock)).toBeNull()
  })

  it('without the list, a filing counts only when it was made after the lock time', () => {
    const lock = { lockedAt: '2026-06-01T10:00:00.000Z', kvittenserAtLock: null }
    expect(vatFilingAfterLock(readVatFilings([original]), lock)).toBeNull()
    expect(vatFilingAfterLock(readVatFilings([original, correction]), lock)).toMatchObject({
      kvittensnummer: 'K-rattelse',
    })
  })

  it("reads the RAML example's time without a zone as Swedish time, the earlier reading", () => {
    // 11:06:25 in Stockholm on 8 May 2025 is 09:06:25Z: filed before a lock at 10:00Z.
    const lock = { lockedAt: '2025-05-08T10:00:00.000Z', kvittenserAtLock: null }
    expect(vatFilingAfterLock(readVatFilings(RAML_INLAMNAT_GET), lock)).toBeNull()
  })

  it('a lock with neither a time nor the list takes any filing, as every lock did before', () => {
    const lock = { lockedAt: null, kvittenserAtLock: null }
    expect(vatFilingAfterLock(readVatFilings([original]), lock)).toMatchObject({ kvittensnummer: 'K-original' })
  })

  it('nothing on file settles nothing', () => {
    expect(vatFilingAfterLock([], { lockedAt: null, kvittenserAtLock: null })).toBeNull()
    expect(vatFilingAfterLock([], { lockedAt: '2026-06-01T10:00:00.000Z', kvittenserAtLock: [] })).toBeNull()
  })
})
