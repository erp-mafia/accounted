import { NextResponse } from 'next/server'
import { withPublicSecurityHeaders } from '@/lib/api/v1/security-headers'
import { buildSourcePages } from '@/lib/docs/source'

/**
 * One docs page as Markdown: /docs/source/pages/reference/invoices.md. The
 * pages are those of /docs/source/index.json, prebuilt at every deploy.
 *
 * A catch-all because Next.js does not match a folder named `[slug].md`.
 */
export const dynamic = 'force-static'
export const dynamicParams = false

export function generateStaticParams() {
  return buildSourcePages().map((page) => ({ path: `${page.path}.md`.split('/') }))
}

export async function GET(_request: Request, { params }: { params: Promise<{ path: string[] }> }) {
  const name = (await params).path.join('/')
  const page = buildSourcePages().find((p) => `${p.path}.md` === name)
  if (!page) return new NextResponse('Not found', { status: 404 })
  return new NextResponse(page.markdown, {
    headers: withPublicSecurityHeaders({
      'Content-Type': 'text/markdown; charset=utf-8',
      'Cache-Control': 'public, max-age=300, s-maxage=300',
    }),
  })
}
