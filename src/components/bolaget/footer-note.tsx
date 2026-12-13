import { DialogConsequence } from '@/components/ui/dialog'

/** A dialog footer's left side: the sentence of a failed action, or else what the primary will do. */
export function FooterNote({ failure, children }: { failure: string | null; children?: React.ReactNode }) {
  if (failure) {
    return (
      // data-ph-mask: a refusal can name a person.
      <DialogConsequence role="alert" className="text-destructive" data-ph-mask="">
        {failure}
      </DialogConsequence>
    )
  }
  return children ? <DialogConsequence>{children}</DialogConsequence> : null
}
