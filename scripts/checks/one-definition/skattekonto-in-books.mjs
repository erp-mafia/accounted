export default {
  rule: 'skattekonto-in-books',
  says: 'A company runs its skattekonto in the books unless its legal form allows keeping it outside (an enskild firma) and company_settings.skattekonto_in_books is false.',
  home: 'src/lib/company/skattekonto-in-books.ts: readSkattekontoInBooks, skattekontoInBooksFor, skattekontoMayStayOutsideBooks',
  why: 'An enskild firma shares the owner\'s skattekonto, so the owner\'s private taxes became work to book in the firm; a door that read the stored flag alone would ignore the legal form, one that skipped it would bring the private rows back.',
  match: [
    // The stored flag compared by hand.
    /skattekonto_in_books\s*[!=]==?\s*(false|true)\b/,
    // The stored flag read straight from company_settings.
    /select\([^)]*skattekonto_in_books/,
  ],
  sanctioned: ['lib/company/skattekonto-in-books.ts'],
}
