import { expect, it, vi } from 'vitest'
import { createElement, type ReactNode } from 'react'
import { renderInLocale, visibleText } from '@/tests/i18n-render'

const { REASON } = vi.hoisted(() => ({ REASON: 'Kunde inte skapa räkenskapsåret: Datumen överlappar Räkenskapsår 2025.' }))

vi.mock('@/components/ui/dialog', () => {
  const pass = ({ children }: { children?: ReactNode }) => createElement('div', null, children)
  return {
    Dialog: pass,
    DialogContent: pass,
    DialogHeader: pass,
    DialogTitle: pass,
    DialogDescription: pass,
    DialogFooter: pass,
    DialogFailure: pass,
    useDialogFailure: () => [REASON, () => {}],
  }
})
vi.mock('@/components/ui/use-toast', () => ({ useToast: () => ({ toast: () => {} }) }))
vi.mock('@/lib/reference-data/invalidate', () => ({ invalidateReferenceData: async () => {} }))

import CreatePeriodDialog from '../CreatePeriodDialog'

// The reason stood only in the footer of "created", which a refused year never reaches.
it('says why a fiscal year was not created in the form it was asked from', () => {
  const html = renderInLocale(
    createElement(CreatePeriodDialog, { open: true, onOpenChange: () => {}, entryDate: '2026-03-14', periods: [], onCreated: () => {} }),
    'sv',
  )
  expect(visibleText(html)).toContain(REASON)
})
