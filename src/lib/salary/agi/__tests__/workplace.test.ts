import { describe, expect, it } from 'vitest'
import { agiWorkplaceFields, workplaceAnswerIssue, workplaceEditPatch, workplaceModeOf } from '../workplace'

describe('workplaceAnswerIssue', () => {
  it('takes one tjänsteställe with its ort, several without an address, or nothing', () => {
    expect(workplaceAnswerIssue({ workplace_street: 'Storgatan 1', workplace_city: 'Sundsvall' })).toBeNull()
    expect(workplaceAnswerIssue({ workplace_several: true })).toBeNull()
    expect(workplaceAnswerIssue({})).toBeNull()
    expect(workplaceAnswerIssue({ workplace_street: null, workplace_city: null, workplace_several: false })).toBeNull()
  })

  it('refuses a street without its ort and an ort without its street (S_186, S_187)', () => {
    expect(workplaceAnswerIssue({ workplace_street: 'Storgatan 1' })).toMatchObject({ path: ['workplace_city'] })
    expect(workplaceAnswerIssue({ workplace_city: 'Sundsvall', workplace_street: null })).toMatchObject({ path: ['workplace_street'] })
  })

  it('refuses an address next to several tjänsteställen', () => {
    expect(workplaceAnswerIssue({ workplace_street: 'Storgatan 1', workplace_city: 'Sundsvall', workplace_several: true })).toMatchObject({
      path: ['workplace_street'],
    })
  })
})

describe('agiWorkplaceFields', () => {
  it('states the one tjänsteställe and the arbetsställenummer', () => {
    expect(agiWorkplaceFields({ workplace_street: 'Storgatan 1', workplace_city: 'Sundsvall', arbetsstallenummer: 12 })).toEqual({
      address: { street: 'Storgatan 1', city: 'Sundsvall' },
      arbetsstallenummer: 12,
    })
  })

  it('leaves the address out for several tjänsteställen, for no answer and for half an address', () => {
    expect(agiWorkplaceFields({ workplace_several: true, arbetsstallenummer: 0 })).toEqual({ address: null, arbetsstallenummer: 0 })
    expect(agiWorkplaceFields({})).toEqual({ address: null, arbetsstallenummer: null })
    expect(agiWorkplaceFields(undefined)).toEqual({ address: null, arbetsstallenummer: null })
    expect(agiWorkplaceFields({ workplace_street: 'Storgatan 1', workplace_city: null }).address).toBeNull()
  })

  it('never states an arbetsställenummer the schema cannot hold', () => {
    expect(agiWorkplaceFields({ arbetsstallenummer: 100000 }).arbetsstallenummer).toBeNull()
    expect(agiWorkplaceFields({ arbetsstallenummer: -1 }).arbetsstallenummer).toBeNull()
  })
})

describe('workplaceModeOf and workplaceEditPatch', () => {
  const stored = { workplace_street: 'Storgatan 1', workplace_city: 'Sundsvall', workplace_several: false, arbetsstallenummer: null }

  it('reads the stored answer', () => {
    expect(workplaceModeOf(stored)).toBe('single')
    expect(workplaceModeOf({ workplace_several: true })).toBe('several')
    expect(workplaceModeOf({})).toBe('')
    expect(workplaceModeOf(null)).toBe('')
  })

  it('sends nothing when nothing changed', () => {
    expect(workplaceEditPatch('single', { street: 'Storgatan 1', city: 'Sundsvall', arbetsstallenummer: '' }, stored)).toEqual({})
    expect(workplaceEditPatch('', { street: '', city: '', arbetsstallenummer: '' }, {})).toEqual({})
  })

  it('sends the address and the number that changed', () => {
    expect(workplaceEditPatch('single', { street: 'Kyrkogatan 2 ', city: 'Sundsvall', arbetsstallenummer: '42' }, stored)).toEqual({
      workplace_street: 'Kyrkogatan 2',
      arbetsstallenummer: 42,
    })
  })

  it('clears the address for several tjänsteställen and when the answer is taken back', () => {
    expect(workplaceEditPatch('several', { street: '', city: '', arbetsstallenummer: '' }, stored)).toEqual({
      workplace_several: true,
      workplace_street: null,
      workplace_city: null,
    })
    expect(workplaceEditPatch('', { street: '', city: '', arbetsstallenummer: '' }, { workplace_several: true })).toEqual({ workplace_several: false })
  })

  it('sends a number the field cannot hold as typed, for the server to refuse', () => {
    expect(workplaceEditPatch('', { street: '', city: '', arbetsstallenummer: '12a' }, {})).toEqual({ arbetsstallenummer: '12a' })
  })
})
