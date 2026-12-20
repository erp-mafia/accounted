/**
 * A proposal's title as the queue shows it (useProposalTitle, read by the
 * /pending list, the review's head and queue, and the dialogs): in the
 * viewer's language when the row carries its message, the stored Swedish
 * title for a row staged before the message existed. Rendered under both
 * catalogues, as a browser gets it.
 */
import { describe, expect, it } from 'vitest'
import { createElement } from 'react'
import { renderInLocale, visibleText } from '@/tests/i18n-render'
import { stagedTitle } from '@/lib/pending-operations/staged-title'
import { useProposalTitle, type ProposalTitleSource } from '../proposal-title'

function Title({ op }: { op: ProposalTitleSource }) {
  const proposalTitle = useProposalTitle()
  return createElement('h2', null, proposalTitle(op))
}

const read = (op: ProposalTitleSource, locale: 'sv' | 'en') => visibleText(renderInLocale(createElement(Title, { op }), locale)).join(' ')

/** A row as staged and read back: the stored text and the message as JSON round-trips it. */
function staged(withMessage: boolean): ProposalTitleSource {
  const title = stagedTitle('categorize_transaction')`Kategorisera: ${'Kontorsvaruhuset'} ${-245} ${'SEK'}`
  return { title: title.text, ...(withMessage ? { title_i18n: JSON.parse(JSON.stringify(title.message)) as unknown } : {}) }
}

describe('the proposal title in the queue', () => {
  it('reads in English for an English viewer', () => {
    expect(read(staged(true), 'en')).toBe('Categorize: Kontorsvaruhuset -245 SEK')
  })

  it('reads exactly as stored for a Swedish viewer', () => {
    expect(read(staged(true), 'sv')).toBe('Kategorisera: Kontorsvaruhuset -245 SEK')
  })

  it('shows the stored title of a row staged before the message existed', () => {
    expect(read(staged(false), 'en')).toBe('Kategorisera: Kontorsvaruhuset -245 SEK')
  })

  it('shows a categorisation without the raw amount its title was staged with, in either language', () => {
    const op = { ...staged(true), operation_type: 'categorize_transaction' }
    expect(read(op, 'sv')).toBe('Kategorisera: Kontorsvaruhuset')
    expect(read(op, 'en')).toBe('Categorize: Kontorsvaruhuset')
    expect(read({ ...staged(false), operation_type: 'categorize_transaction' }, 'en')).toBe('Kategorisera: Kontorsvaruhuset')
  })

  it('shows the stored title when the catalogue does not know the key', () => {
    expect(read({ title: 'Ny kund: Acme AB', title_i18n: { key: 'not_a_title', values: ['Acme AB'] } }, 'en')).toBe('Ny kund: Acme AB')
  })
})
