export default {
  rule: 'accrual-unfinished-undo',
  says: 'The undo of a periodisering (the credit of its invoice, or Ångra) is unfinished while the schedule is not cancelled and its invoice is credited, a month was struck or a posted one still carries its error: the schedule is then neither completed nor cancelled, its months are not booked or re-planned, and undoing it again reverses only the months still standing.',
  home: 'src/lib/bookkeeping/accruals/unfinished-undo.ts: hasUnfinishedUndo, undoWrittenDown',
  why: 'The re-plan knew that struck months mean an undo that is not finished; "Lös upp nu" and the posting run read only that no month was waiting, and marked the schedule completed while a month the credit could not reverse stood in the books.',
  match: [
    // Asking the months for a struck one.
    /[iI]nstallments\b[^;]*\.(?:some|find|filter|every)\([^;]*\bstatus\b\s*[!=]==?\s*'cancelled'/,
    // A posted month with an error on it.
    /\bstatus\b\s*===\s*'posted'\s*&&\s*(?:!!)?[\w.?]*\blast_error\b/,
    /\blast_error\b\s*&&\s*[\w.?]*\bstatus\b\s*===\s*'posted'/,
  ],
  sanctioned: ['lib/bookkeeping/accruals/unfinished-undo.ts'],
}
