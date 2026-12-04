/**
 * The proposal drawer on Att göra sets the underlag a proposal rests on in a
 * fixed column beside it, as the full-page review does, and the page widens
 * the drawer for it. A person checking an agent's proposal sees the file
 * without scrolling past the proposal; a proposal with no underlag keeps the
 * one narrow column it had.
 */
import fs from 'node:fs'
import path from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import type { PendingOperation } from '@/types'

vi.mock('next-intl', () => ({
  useTranslations: () =>
    Object.assign((key: string, values?: Record<string, unknown>) => (values ? `${key} ${JSON.stringify(values)}` : key), { has: () => true }),
  useLocale: () => 'sv',
}))

// A static render runs no effect: the rows of a batch are read as nothing yet.
vi.mock('../use-rows-underlag', () => ({
  useRowsUnderlag: () => ({ results: new Map(), reading: false, askedForRest: false, readRest: () => {} }),
}))

vi.mock('next/navigation', () => ({ useRouter: () => ({ push: () => {}, replace: () => {}, refresh: () => {} }) }))

const { ProposalReviewDrawerBody, REVIEW_DRAWER_CLASS, REVIEW_DRAWER_WIDE_CLASS, drawerSetsUnderlagBeside } = await import('../ProposalReview')
// The underlag viewer's toolbar has tooltips: the app's root layout provides their context.
const { TooltipProvider } = await import('@/components/ui/tooltip-provider')

const DOC = '11111111-1111-4111-8111-111111111111'
const TX = '44444444-4444-4444-8444-444444444444'
const COLUMNS = '@[700px]:grid-cols-'

function op(fields: Record<string, unknown>): PendingOperation {
  return {
    id: '99999999-9999-4999-8999-999999999999',
    status: 'pending',
    risk_level: 'low',
    title: 'Förslag',
    created_at: '2026-12-01T10:00:00Z',
    params: {},
    preview_data: {},
    ...fields,
  } as unknown as PendingOperation
}

function render(proposal: PendingOperation): string {
  return renderToStaticMarkup(
    createElement(TooltipProvider, null, createElement(ProposalReviewDrawerBody, { op: proposal, origin: null, retrieved: null })),
  )
}

/** Where the proposal's own section starts in the markup. */
function proposalAt(html: string): number {
  const at = Math.max(html.indexOf('review_posts_heading'), html.indexOf('review_proposal_heading'))
  expect(at).toBeGreaterThan(-1)
  return at
}

describe('the proposal drawer sets the underlag beside the proposal', () => {
  it('a verifikat proposal with its file has the file in the first column, before the proposal', () => {
    const proposal = op({
      operation_type: 'create_voucher',
      params: { document_id: DOC },
      preview_data: { document_file_name: 'kvitto.pdf' },
    })
    expect(drawerSetsUnderlagBeside(proposal)).toBe(true)
    const html = render(proposal)
    expect(html).toContain(COLUMNS)
    // The viewer names the file; it comes before what the proposal posts.
    const file = html.indexOf('kvitto.pdf')
    expect(file).toBeGreaterThan(-1)
    expect(file).toBeLessThan(proposalAt(html))
    // Sticky beside the proposal, under it on a narrow drawer.
    expect(html).toContain('@[700px]:sticky')
    expect(html).toContain('order-last')
  })

  it('a categorisation keeps the place of its bank row underlag while it is read', () => {
    const proposal = op({ operation_type: 'categorize_transaction', params: { transaction_id: TX }, preview_data: {} })
    expect(drawerSetsUnderlagBeside(proposal)).toBe(true)
    const html = render(proposal)
    expect(html).toContain(COLUMNS)
    const slot = html.indexOf('preview_link_document_heading')
    expect(slot).toBeGreaterThan(-1)
    expect(slot).toBeLessThan(proposalAt(html))
  })

  it('a proposal that rests on no underlag keeps one narrow column', () => {
    const proposal = op({ operation_type: 'create_customer', params: {}, preview_data: { name: 'Kund AB' } })
    expect(drawerSetsUnderlagBeside(proposal)).toBe(false)
    const html = render(proposal)
    expect(html).not.toContain(COLUMNS)
    expect(html).not.toContain('preview_link_document_heading')
  })
})

describe('the drawer widens for the underlag', () => {
  it('is 640px, and 1120px (the booking dialog with its document) when the underlag stands beside', () => {
    expect(REVIEW_DRAWER_CLASS).toBe('w-[640px]')
    expect(REVIEW_DRAWER_WIDE_CLASS).toBe('w-[1120px]')
  })

  it('the Att göra page picks the width by the same rule as the body', () => {
    const page = fs.readFileSync(path.resolve(__dirname, '../../../app/(dashboard)/pending/page.tsx'), 'utf8')
    expect(page).toContain(
      'className={detailOp && drawerSetsUnderlagBeside(detailOp) ? REVIEW_DRAWER_WIDE_CLASS : REVIEW_DRAWER_CLASS}',
    )
    expect(page).not.toContain('<SlideOverContent aria-describedby={undefined} className="w-[640px]">')
  })
})
