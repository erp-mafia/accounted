import { cn, formatCurrency, formatDate } from '@/lib/utils'

export interface VoucherChoice {
  journal_entry_id: string
  /** Series and number, as formatVoucher writes them. */
  label: string
  entry_date: string
  description: string | null
  /** Shown to the right, where the verifikat differ by it. */
  amount?: number
}

/** The verifikat something already booked can be linked to: one is picked. */
export function VoucherChoiceList({
  label,
  choices,
  chosenId,
  disabled,
  onChoose,
}: {
  label: string
  choices: readonly VoucherChoice[]
  chosenId: string | undefined
  disabled: boolean
  onChoose: (journalEntryId: string) => void
}) {
  return (
    <div className="max-h-64 space-y-2 overflow-y-auto p-0.5" role="radiogroup" aria-label={label}>
      {choices.map((choice) => {
        const isChosen = choice.journal_entry_id === chosenId
        return (
          <button
            key={choice.journal_entry_id}
            type="button"
            role="radio"
            aria-checked={isChosen}
            disabled={disabled}
            onClick={() => onChoose(choice.journal_entry_id)}
            className={cn(
              'flex w-full items-center justify-between gap-3 rounded-lg bg-control px-3 py-2 text-left text-sm shadow-raised transition-colors duration-150 hover:bg-secondary/60',
              isChosen && 'ring-[1.5px] ring-strong',
            )}
          >
            <span className="min-w-0">
              <span className="block font-medium">
                {choice.label} · {formatDate(choice.entry_date)}
              </span>
              <span className="block truncate text-xs text-muted-foreground">{choice.description ?? '-'}</span>
            </span>
            {choice.amount !== undefined && <span className="shrink-0 tabular-nums">{formatCurrency(choice.amount)}</span>}
          </button>
        )
      })}
    </div>
  )
}
