import { cn } from '@/lib/utils'

/**
 * How many columns a list shows on a phone, and how many more from md up. A
 * cell that spans more columns than are shown makes a fixed table lay out
 * the missing ones too, and squeeze the rest.
 */
export interface ColumnSpan {
  phone: number
  more: number
}

/** A cell across the whole list, at either width. */
export function FullWidthCell({ span, className, children }: { span: ColumnSpan; className?: string; children: React.ReactNode }) {
  return (
    <>
      <td colSpan={span.phone} className={className}>
        {children}
      </td>
      <td aria-hidden="true" colSpan={span.more} className={cn(className, 'hidden md:table-cell')} />
    </>
  )
}

/** A group's heading row in a list: its name and how many lines it holds, over a hairline. */
export function GroupBand({ label, count, span }: { label: string; count: number; span: ColumnSpan }) {
  return (
    <tr>
      <FullWidthCell span={span} className="h-9 border-b-hairline px-2 pt-3 align-middle text-xs font-medium text-muted-foreground">
        <span className="whitespace-nowrap">
          {label} <span className="ml-1 font-normal tabular-nums">{count}</span>
        </span>
      </FullWidthCell>
    </tr>
  )
}
