'use client'

import { useTranslations } from 'next-intl'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { ATTEST_COMMENT_MAX } from '@/lib/supplier-invoices/attest-policy'
import { ATTEST_REJECT_REASONS, type AttestRejection } from '@/lib/supplier-invoices/attest-reject-reason'
import { cn } from '@/lib/utils'

/** What is wrong with the invoice: one press for the reason, and a note for who registered it when there is more to say. */
export function RejectFields({ value, onChange, disabled = false }: { value: AttestRejection; onChange: (value: AttestRejection) => void; disabled?: boolean }) {
  const t = useTranslations('attest_view')
  return (
    <div className="space-y-2">
      <div role="group" aria-label={t('reject_why')} className="flex flex-wrap gap-1.5">
        {ATTEST_REJECT_REASONS.map((reason) => (
          <Button
            key={reason}
            type="button"
            variant="outline"
            disabled={disabled}
            aria-pressed={value.reason === reason}
            className={cn(value.reason === reason && 'bg-secondary text-strong')}
            onClick={() => onChange({ ...value, reason })}
          >
            {t(`reject_${reason}`)}
          </Button>
        ))}
      </div>
      <Input
        value={value.note}
        maxLength={ATTEST_COMMENT_MAX}
        disabled={disabled}
        placeholder={t('reject_note')}
        aria-label={t('reject_note')}
        onChange={(event) => onChange({ ...value, note: event.target.value })}
      />
    </div>
  )
}
