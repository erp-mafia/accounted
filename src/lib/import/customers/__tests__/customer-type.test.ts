import { describe, expect, it } from 'vitest'
import { CustomerImportExecuteSchema } from '@/lib/api/schemas'
import { rowsForExecute } from '../../register-import-flow'
import { withPickedCustomerType } from '../customer-type'
import { parseCustomersFile } from '../parser'
import type { AnnotatedCustomerRow } from '../types'

/** The review rows of a semicolon-separated file, as the parse route answers them for an empty register. */
async function review(lines: string[]): Promise<AnnotatedCustomerRow[]> {
  const buffer = new TextEncoder().encode(lines.join('\n')).buffer as ArrayBuffer
  const { rows } = await parseCustomersFile(buffer, 'kunder.csv')
  return rows.map((r) => ({ ...r, duplicate_match: null, possible_duplicate: null }))
}

const accepted = (row: AnnotatedCustomerRow) =>
  CustomerImportExecuteSchema.safeParse({ rows: rowsForExecute([row], ['type_errors']), update_duplicates: false }).success

describe('withPickedCustomerType', () => {
  it('clears the error the old type gave, so the row can be imported', async () => {
    // "Företag" states a company, which the parser reads as a Swedish one.
    const [row] = await review(['Namn;Kundtyp;Land', 'Far East Pte. Ltd;Företag;SG'])
    expect(row.is_valid).toBe(false)
    expect(row.validation_errors.join(' ')).toMatch(/Ett svenskt företag måste ha landet Sverige/)
    expect(accepted(row)).toBe(false)

    const picked = withPickedCustomerType(row, 'non_eu_business')
    expect(picked).toMatchObject({
      customer_type: 'non_eu_business', customer_type_stated: 'type', country: 'SG', is_valid: true, validation_errors: [],
    })
    expect(accepted(picked)).toBe(true)
  })

  it('puts right a company in a file that only says it is not a private person', async () => {
    const [row] = await review(['Kundnummer;Namn;Privatperson;Ort;Land', '10;Far East Pte. Ltd;False;SG;SG'])
    // The country alone never makes a customer foreign: the type decides its VAT, so the user picks it.
    expect(row).toMatchObject({ customer_type: 'swedish_business', country: 'SG', is_valid: false })
    const picked = withPickedCustomerType(row, 'non_eu_business')
    expect(picked).toMatchObject({ country: 'SG', is_valid: true })
    expect(accepted(picked)).toBe(true)
  })

  it('shows the error of a pick the country does not allow, and takes it back with the next pick', async () => {
    const [row] = await review(['Namn;Kundtyp;Land', 'Far East Pte. Ltd;Företag;SG'])
    const eu = withPickedCustomerType(row, 'eu_business')
    expect(eu.validation_errors).toHaveLength(1)
    expect(eu.validation_errors[0]).toMatch(/Ett EU-företag måste ha ett land inom EU/)
    expect(withPickedCustomerType(eu, 'individual').is_valid).toBe(true)
  })

  it('keeps an error the type has nothing to do with', async () => {
    const [row] = await review(['Namn;Kundtyp;Land;E-post', 'Far East Pte. Ltd;Företag;SG;not-an-email', 'Other;Företag;SE;a@b.se'])
    const picked = withPickedCustomerType(row, 'non_eu_business')
    expect(picked.is_valid).toBe(false)
    expect(picked.validation_errors).toEqual([expect.stringMatching(/Ogiltig e-postadress/)])
  })

  it('asks for the country when a business outside the EU has none, instead of importing it as Sweden', async () => {
    const [row] = await review(['Namn;Kundtyp', 'Far East Pte. Ltd;Företag'])
    expect(row).toMatchObject({ country: 'SE', is_valid: true })
    const picked = withPickedCustomerType(row, 'non_eu_business')
    expect(picked.validation_errors.join(' ')).toMatch(/Land saknas/)
    expect(withPickedCustomerType(picked, 'swedish_business')).toMatchObject({ country: 'SE', is_valid: true })
  })

  it('takes the country from the VAT number when the file gives none', async () => {
    const [row] = await review(['Namn;Kundtyp;VAT-nummer', 'Muster GmbH;Företag;DE811234567'])
    expect(withPickedCustomerType(row, 'eu_business')).toMatchObject({ country: 'DE', is_valid: true })
  })

  it('judges the org number by the picked type', async () => {
    // Ten digits that are neither a Swedish company's number nor a person's.
    const [row] = await review(['Namn;Kundtyp;Orgnr;Land', 'Firma;Företag;8013321234;PL'])
    expect(row.validation_errors.join(' ')).toMatch(/Ogiltigt org-\/personnummer "8013321234" i kolumnen "Orgnr"/)
    expect(withPickedCustomerType(row, 'eu_business').is_valid).toBe(true)
    const person = withPickedCustomerType(row, 'individual')
    expect(person.validation_errors.join(' ')).toMatch(/En privatperson har inget organisationsnummer/)
    expect(accepted(person)).toBe(false)
  })
  it('refuses a personnummer as the org number of a foreign business, as the customer form does', async () => {
    const [row] = await review(['Namn;Kundtyp;Orgnr;Land', 'Firma;Företag;198001011234;SG'])
    const foreign = withPickedCustomerType(row, 'non_eu_business')
    expect(foreign.is_valid).toBe(false)
    expect(foreign.validation_errors).toHaveLength(1)
    expect(withPickedCustomerType(foreign, 'individual').is_valid).toBe(true)
  })

  it('keeps the error about an org number that is no number at all, once, whatever is picked', async () => {
    const [row] = await review(['Namn;Kundtyp;Orgnr;Land', 'Firma;Företag;8013 - - - - - - - 321234;SG', 'Exempel AB;Företag;5560217780;SE'])
    const about = (r: AnnotatedCustomerRow) => r.validation_errors.filter((e) => e.startsWith('Ogiltigt org-/personnummer'))
    expect(about(row)).toHaveLength(1)
    expect(about(withPickedCustomerType(row, 'non_eu_business'))).toHaveLength(1)
  })
})
