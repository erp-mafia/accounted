import { NextResponse } from 'next/server'
import { withPublicSecurityHeaders } from '@/lib/api/v1/security-headers'
import { buildSourceIndex } from '@/lib/docs/source'

/** The sidebar and the page list docs.accounted.se is built from. Prebuilt at every deploy. */
export const dynamic = 'force-static'

export function GET() {
  return NextResponse.json(buildSourceIndex(), {
    headers: withPublicSecurityHeaders({ 'Cache-Control': 'public, max-age=300, s-maxage=300' }),
  })
}
