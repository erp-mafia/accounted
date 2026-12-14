export default {
  rule: 'income-return-answer',
  says: "Whether a förening whose duty to file an inkomstdeklaration depends on its income files one is its own answer (company_settings.income_return_required), read by one reader and counted by one function only for such a form: false gives helårsmoms the SFL 26 kap. 33 § date and makes the INK3 row the särskild uppgift, true keeps the INK3 row through a befrielse, not answered keeps the dates as they were.",
  home: 'src/lib/tax/deadline-config.ts: answeredIncomeReturn (the read: src/lib/company/income-return-answer.ts: fetchIncomeReturnAnswers, readIncomeReturnAnswer)',
  why: 'The helårsmoms date is read by the deadline rows, the VAT filing record and the VAT close check: a hand-written reading of the answer that forgot the form would move an aktiebolag off the 33 b § table, or let one door name another date than the others.',
  match: [
    // settings.income_return_required === false, !== true: the answer counted by hand.
    /income_return_required\s*(?:===|!==|==|!=)\s*(?:true|false)\b/,
    // income_return_required ?? true: an answer assumed.
    /income_return_required\s*\?\?\s*(?:true|false)\b/,
  ],
  sanctioned: ['lib/tax/deadline-config.ts', 'lib/company/income-return-answer.ts'],
}
