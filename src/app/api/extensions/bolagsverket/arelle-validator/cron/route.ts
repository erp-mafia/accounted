import { NextResponse } from 'next/server'
import { withCronContext } from '@/lib/api/with-cron-context'
import {
  ARELLE_PROBE_TIMEOUT_MS,
  ArelleValidatorDownError,
  probeArelleValidator,
} from '@/lib/bokslut/ixbrl/validate/arelle-probe'
import { filingReleaseEnabled } from '@/lib/env/bolagsverket-filing-release'

/** The instance check may take ARELLE_PROBE_TIMEOUT_MS; the rest is the ledger and the answer. */
export const maxDuration = 300

/**
 * GET /api/extensions/bolagsverket/arelle-validator/cron: every 15 minutes.
 *
 * The alarm for the Arelle validator that connected filing depends on
 * (lib/bokslut/ixbrl/validate/arelle-probe.ts). When the validator is down or
 * refuses this application's token, every filing stops with
 * BOLAGSVERKET_ARELLE_UNAVAILABLE; this run then fails with what is wrong
 * (token missing, token mismatch, unreachable, unavailable, unexpected
 * answer). It fails as well when the validator runs an older rule than this
 * application expects (outdated): that stops no filing, but leaves filing to
 * the older rule until the validator is deployed. A failed run is logged at
 * error level for the error tracker, and the cron watch (lib/cron/watch.ts)
 * mails it to the team with that text, at most once per 6 hours while it
 * lasts.
 *
 * Quiet where there is nothing to watch: without the extension (the
 * wrapper's skip), without connected filing released, or without a
 * validator address, the run answers 200 skipped, so self-hosted and
 * development installations raise no alarm.
 */
export const GET = withCronContext(
  'cron.arelle_validator_probe',
  async (_request, ctx) => {
    if (!filingReleaseEnabled()) {
      ctx.log.info('connected filing is not released: validator check skipped')
      return NextResponse.json({ data: { skipped: true, reason: 'filing_not_released' } })
    }
    const url = process.env.BOLAGSVERKET_ARELLE_VALIDATOR_URL
    if (!url) {
      ctx.log.info('no Arelle validator configured: validator check skipped')
      return NextResponse.json({ data: { skipped: true, reason: 'validator_not_configured' } })
    }

    const result = await probeArelleValidator({
      url,
      token: process.env.BOLAGSVERKET_ARELLE_VALIDATOR_TOKEN,
      timeoutMs: ARELLE_PROBE_TIMEOUT_MS,
    })
    if (!result.ok) throw new ArelleValidatorDownError(result)

    ctx.log.info('Arelle validator instance check passed', { samples: result.samples, seconds: result.seconds })
    return NextResponse.json({ data: result })
  },
  { requireExtension: 'bolagsverket' },
)
