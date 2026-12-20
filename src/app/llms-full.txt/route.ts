/**
 * /llms-full.txt: full docs concatenated for LLM ingestion.
 *
 * Sibling to /llms.txt (which is the concise discovery index). This is the
 * "ingest the whole thing in one HTTP call" surface: agents that need
 * deep context can fetch this once and parse instead of crawling every
 * docs page individually. What goes in, and in which order: buildLlmsFullMd.
 */

import { NextResponse } from 'next/server'
import { buildLlmsFullMd } from '@/lib/docs/source'
import { withPublicSecurityHeaders } from '@/lib/api/v1/security-headers'

export async function GET() {
  return new NextResponse(buildLlmsFullMd(), {
    status: 200,
    headers: withPublicSecurityHeaders({
      'Content-Type': 'text/markdown; charset=utf-8',
      'Cache-Control': 'public, max-age=300, s-maxage=300',
    }),
  })
}
