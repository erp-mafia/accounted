import { NextResponse } from 'next/server'
import { withPublicSecurityHeaders } from '@/lib/api/v1/security-headers'
import { buildLlmsFullMd } from '@/lib/docs/source'

/** The whole docs in one file. docs.accounted.se/llms-full.txt forwards here. */
export const dynamic = 'force-static'

export function GET() {
  return new NextResponse(buildLlmsFullMd(), {
    headers: withPublicSecurityHeaders({
      'Content-Type': 'text/markdown; charset=utf-8',
      'Cache-Control': 'public, max-age=300, s-maxage=300',
    }),
  })
}
