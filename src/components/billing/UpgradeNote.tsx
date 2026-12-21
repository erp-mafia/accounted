import Link from 'next/link'
import { useTranslations } from 'next-intl'
import { LockClosedIcon } from '@/components/icons'
import { cn } from '@/lib/utils'
import { isSelfHosted } from '@/lib/env/public-flags'

/**
 * Inline paywall note for a feature that is visible but not entitled.
 * The feature stays on screen, disabled; this note explains why and links to
 * /settings/billing. Copy mirrors CAPABILITY_BLOCKED_MESSAGE_SV.
 *
 * On a SELF-HOST the note never mentions a subscription or links to the
 * hosted Stripe billing page: the only capabilities that can be blocked
 * there are the connector ones (everything local is always on), and their
 * remedy is a connector key or the instance's own upstream credentials.
 * Copy mirrors CAPABILITY_BLOCKED_MESSAGE_SELF_HOSTED_SV.
 */
export function UpgradeNote({
  children,
  className,
  linkLabel,
}: {
  children?: React.ReactNode
  className?: string
  /** The link's text; common.upgrade unless the caller words it. */
  linkLabel?: string
}) {
  const t = useTranslations('common')
  const frame = (content: React.ReactNode) => (
    <div
      className={cn(
        'flex items-start gap-2.5 rounded-lg bg-secondary/40 px-3 py-2.5 text-sm text-muted-foreground bg-control shadow-raised',
        className,
      )}
    >
      <LockClosedIcon className="h-4 w-4 mt-0.5 shrink-0" />
      <span>{content}</span>
    </div>
  )
  if (isSelfHosted()) {
    return frame(
      <>
        {t('upgrade_note_self_hosted')}
      </>,
    )
  }
  return frame(
    <>
      {children ?? t('upgrade_note_default')}{' '}
      <Link href="/settings/billing" className="underline underline-offset-[3px] text-foreground">
        {linkLabel ?? t('upgrade')}
      </Link>
    </>,
  )
}
