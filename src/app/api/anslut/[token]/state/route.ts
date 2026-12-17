import { NextResponse } from 'next/server'
import { privateNoStore } from '@/lib/api/private-no-store'
import { withClientLink } from '@/lib/clients/connect-link/route'
import { buildClientLinkView } from '@/lib/clients/connect-link/view'

/**
 * GET /api/anslut/:token/state: the link page as it stands for this
 * browser's sitting: each step and where the company is on it. Asked when the
 * person comes back to the tab, so a step finished elsewhere shows done.
 */
export const GET = withClientLink<{ token: string }>('client_link.state', { sitting: 'required' }, async (_request, ctx) => {
  const view = await buildClientLinkView(ctx.service, ctx.link, ctx.identity, ctx.log)
  return privateNoStore(NextResponse.json({ data: view }))
})
