/**
 * SegmentedControl, a segment whose count is 0: the count's room is kept so
 * the segments stand still when a count lands or reaches 0, but at 0 the room
 * stood empty and read as stray padding after the label (Att bokföra, Kvitto
 * hittat with no rows). Once the count is known the room holds the number,
 * 0 included; only while it is unknown is the room empty.
 */
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, it, expect } from 'vitest'
import { SegmentedControl } from '@/components/ui/segmented-control'

type Tab = 'all' | 'found' | 'none'

function render(found: number | undefined): string {
  return renderToStaticMarkup(
    createElement(SegmentedControl<Tab>, {
      value: 'all',
      onChange: () => {},
      options: [
        { value: 'all', label: 'Alla', count: 24 },
        { value: 'found', label: 'Kvitto hittat', count: found },
        { value: 'none', label: 'Utan räknare' },
      ],
    }),
  )
}

/** The markup of one segment, from its label to the next button. */
function segment(html: string, label: string): string {
  const start = html.indexOf(label)
  const end = html.indexOf('</button>', start)
  return html.slice(start, end)
}

describe('SegmentedControl count room', () => {
  it('shows 0 in the room of a segment whose count is 0', () => {
    expect(segment(render(0), 'Kvitto hittat')).toContain('>0</span>')
  })

  it('keeps the room empty while the count is not known', () => {
    const found = segment(render(undefined), 'Kvitto hittat')
    expect(found).toContain('min-w-5.5')
    expect(found).not.toContain('data-ph-mask')
  })

  it('shows a positive count as before', () => {
    expect(segment(render(3), 'Kvitto hittat')).toContain('>3</span>')
  })

  it('gives a segment without a count key no room', () => {
    expect(segment(render(0), 'Utan räknare')).not.toContain('min-w-5.5')
  })
})
