/**
 * What the settings form saves of Swedbank's ids: the fields it rendered, and
 * of those only the changed ones, an emptied one as null.
 */
import { describe, expect, it } from 'vitest'
import { swedbankFileIdUpdates } from '../SwedbankFileIdsSettings'
import type { CompanySettings } from '@/types'

const stored = { swedbank_iso1_agreement_id: '065566778899B001', swedbank_signer_id: null } as CompanySettings

function form(values: Record<string, string>): FormData {
  const data = new FormData()
  for (const [name, value] of Object.entries(values)) data.set(name, value)
  return data
}

describe('swedbankFileIdUpdates', () => {
  it('sends the ISO 1.0 agreement number when it changed, and not when it did not', () => {
    expect(swedbankFileIdUpdates(form({ swedbank_iso1_agreement_id: ' 065566778899B002 ' }), stored)).toEqual({
      swedbank_iso1_agreement_id: '065566778899B002',
    })
    expect(swedbankFileIdUpdates(form({ swedbank_iso1_agreement_id: '065566778899B001', swedbank_signer_id: '' }), stored)).toEqual({})
  })

  it('clears an emptied number, and sends nothing for a field the page did not show', () => {
    expect(swedbankFileIdUpdates(form({ swedbank_iso1_agreement_id: '' }), stored)).toEqual({ swedbank_iso1_agreement_id: null })
    expect(swedbankFileIdUpdates(form({}), stored)).toEqual({})
  })
})
