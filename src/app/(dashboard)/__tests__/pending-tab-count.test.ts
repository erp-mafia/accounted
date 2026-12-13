/**
 * /pending, the Väntar tab's count: the chip was dropped while Väntar was the
 * open tab and came back on Historik, on the reasoning that the headline
 * carries the number on Väntar only. The headline stands on Historik too, so
 * the number blinked on and off with the tab and nothing else changed. The
 * count now stays on Väntar whichever tab is open, as on every other
 * segmented control. The page is not rendered in this suite (vitest runs in
 * `node` and the page needs the app around it), so its wiring is pinned on
 * the source and the control itself is rendered with the same options.
 */
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, it, expect } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'
import { SegmentedControl } from '@/components/ui/segmented-control'

const page = fs.readFileSync(path.resolve(__dirname, '../pending/page.tsx'), 'utf8')

describe('/pending tabs', () => {
  it('passes the Väntar count whichever tab is open', () => {
    const pendingTab = page.match(/\{ value: 'pending', label: t\('tab_pending'\),[^}]*\}/)
    expect(pendingTab).not.toBeNull()
    expect(pendingTab![0]).toContain('count: waitingCount')
    expect(pendingTab![0]).not.toContain('activeTab')
  })

  it('shows the count on the open Väntar tab', () => {
    for (const value of ['pending', 'history'] as const) {
      const html = renderToStaticMarkup(
        createElement(SegmentedControl<'pending' | 'history'>, {
          value,
          onChange: () => {},
          options: [
            { value: 'pending', label: 'Väntar', count: 75 },
            { value: 'history', label: 'Historik' },
          ],
        }),
      )
      const vantar = html.slice(html.indexOf('Väntar'), html.indexOf('Historik'))
      expect(vantar).toContain('75')
    }
  })
})
