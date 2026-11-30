import { describe, expect, it } from 'vitest'
import { previewLineTexts } from '../preview-line-texts'

const line = (account_number: string, line_description: string) => ({ account_number, line_description, debit_amount: 1, credit_amount: null })

describe('previewLineTexts', () => {
  it('drops the run description every line repeats, keeping what the line itself says', () => {
    const { lines, redundant } = previewLineTexts({
      description: 'Lön 2026-11',
      lines: [line('7210', 'Lön 2026-11: Löner tjänstemän'), line('1930', 'Lön 2026-11: Nettolön')],
    })
    expect(lines.map((l) => l.line_description)).toEqual(['Löner tjänstemän', 'Nettolön'])
    expect(lines[0]).toMatchObject({ account_number: '7210', debit_amount: 1 })
    expect(redundant).toEqual(['Lön 2026-11'])
  })

  it('names the verifikat subtitle as redundant, so a line that only repeats it hides', () => {
    const { lines, redundant } = previewLineTexts({
      description: 'Lön 2026-11: Arbetsgivaravgifter',
      lines: [line('2731', 'Lön 2026-11: Arbetsgivaravgifter'), line('7510', 'Lön 2026-11: Avdrag regionalt stöd')],
    })
    expect(lines.map((l) => l.line_description)).toEqual(['Arbetsgivaravgifter', 'Avdrag regionalt stöd'])
    expect(redundant).toEqual(['Lön 2026-11', 'Arbetsgivaravgifter'])
  })

  it('leaves a text of another shape as it is', () => {
    const { lines } = previewLineTexts({
      description: 'Lön 2026-11',
      lines: [line('2920', 'Justering semesterlöneskuld'), line('7290', '')],
    })
    expect(lines.map((l) => l.line_description)).toEqual(['Justering semesterlöneskuld', ''])
  })
})
