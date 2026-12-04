export default {
  rule: 'recurring-end-date',
  says: 'A recurring schedule bills a run dated on or before its end_date and nothing after it; the run that passes the end pauses the schedule.',
  home: 'src/lib/invoices/recurring-run-date.ts: runDateAfterEnd',
  why: 'The schedule dialog, the save doors, the hourly run and the cash forecast each compare a run date with the end date; a copy that read the end as exclusive would bill one invoice fewer, or one more, than the dialog promised.',
  match: [
    /(next_run_date|run_?[Dd]ate|\brun\b|nextRun\w*)\s*[<>]=?\s*[A-Za-z_.?]*end_?[Dd]ate/,
    /end_?[Dd]ate\s*[<>]=?\s*[A-Za-z_.?]*(next_run_date|run_?[Dd]ate|\brun\b|nextRun\w*)/,
  ],
  sanctioned: ['lib/invoices/recurring-run-date.ts'],
}
